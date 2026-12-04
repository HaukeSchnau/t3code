"""Native devenv tasks and evaluation, with strict automatic-entry semantics."""

import collections
import fcntl
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import sys
import time
import tempfile


SETUP_TIMEOUT = 900
PROGRESS_INTERVAL = 15
PROGRESS_CPU_SHARE = 0.01


def snapshot_evaluation_cache(source, destination):
    """Copy a consistent SQLite snapshot, including committed WAL data, atomically."""
    if not source.is_file():
        return
    temporary = None
    started = time.monotonic()

    def progress(*_):
        if time.monotonic() - started > 5:
            raise TimeoutError("evaluation cache snapshot timed out")

    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as file:
            temporary = Path(file.name)
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as source_db:
            with closing(sqlite3.connect(temporary)) as destination_db:
                source_db.backup(destination_db, pages=256, progress=progress, sleep=0.01)
                destination_db.execute("PRAGMA journal_mode=DELETE")
        temporary.replace(destination)
    except (OSError, sqlite3.Error, TimeoutError) as error:
        # This is only a cache hint; native evaluation remains authoritative.
        print(f"agent-exec: evaluation cache snapshot skipped: {error}", file=sys.stderr)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def seed_evaluation_cache(root, env):
    """Seed only evaluation observations, never task success or mutable workspace state."""
    shared = env.get("AGENT_EXEC_SHARED_DEVENV_CACHE")
    database = root / ".devenv/nix-eval-cache.db"
    if not shared or database.exists():
        return None
    key = hashlib.sha256((str(root) + "\0" + os.environ["AGENT_EXEC_DEVENV"]).encode()).hexdigest()
    snapshot = Path(shared) / (key + ".sqlite")
    snapshot_evaluation_cache(snapshot, database)
    return database, snapshot


def skip_hint(root):
    return (f"To skip project setup until you fix it, create {root / '.devenv/agent-exec-baseline'}"
            + " and delete it afterwards.")


def final_error(output, count=6):
    """Nix's last `error:` paragraph, or the output's last lines, without terminal colours."""
    lines = [line.strip() for line in re.sub(r"\x1b\[[0-9;]*m", "", output).splitlines() if line.strip()]
    errors = [index for index, line in enumerate(lines) if line.startswith("error:")]
    return lines[errors[-1]:][:count] if errors else lines[-count:]


def visible_path(path):
    """Where commands find a tool-cache file: the cache is also mounted at ~/.local/state/agent-environment."""
    cache = os.environ.get("AGENT_EXEC_TOOL_CACHE")
    if cache and path.is_relative_to(cache):
        return Path("~/.local/state/agent-environment") / path.relative_to(cache)
    return path


def wait_interval(start, timeout, phase):
    elapsed = time.monotonic() - start
    if elapsed >= timeout:
        raise TimeoutError(f"{phase} timed out after {timeout:g}s")
    return min(PROGRESS_INTERVAL, timeout - elapsed)


def progress(start, timeout, phase):
    print(f"agent-exec: {phase} ({time.monotonic() - start:.0f}s elapsed; limit {timeout:g}s)",
          file=sys.stderr, flush=True)


def tree_cpu_seconds(root):
    """CPU time a process and its descendants used so far, including the children they reaped.

    devenv's task runner starts each task in a session of its own, so only the parent links
    reach pnpm.
    """
    children, ticks = {}, {}
    for entry in os.scandir("/proc"):
        if not entry.name.isdigit():
            continue
        try:
            stat = Path(entry.path, "stat").read_bytes()
        except OSError:
            continue
        # proc_pid_stat(5): after the command name come state and ppid; fields 14-17 are utime,
        # stime, cutime and cstime.
        fields = stat[stat.rindex(b")") + 2:].split()
        children.setdefault(int(fields[1]), []).append(int(entry.name))
        ticks[int(entry.name)] = sum(int(field) for field in fields[11:15])
    total, pending = 0, [root]
    while pending:
        pid = pending.pop()
        total += ticks.get(pid, 0)
        pending += children.get(pid, [])
    return total / os.sysconf("SC_CLK_TCK")


def run_native(command, root, env, timeout, phase):
    """Keep JSON and setup output private; a stopped step's exception carries the output as `setup_output`.

    The step stops once its processes have used less than PROGRESS_CPU_SHARE of a CPU
    over the last `timeout` seconds, so an install on a busy host keeps going while a
    hung download or lock still ends.
    """
    start = time.monotonic()
    # (time, CPU seconds) checks, from the newest one at least `timeout` old onwards.
    checks = collections.deque([(start, 0.0)])
    child = subprocess.Popen(command, cwd=root, env=env, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        while True:
            try:
                stdout, stderr = child.communicate(timeout=min(PROGRESS_INTERVAL, timeout))
                return subprocess.CompletedProcess(command, child.returncode, stdout, stderr)
            except subprocess.TimeoutExpired:
                now = time.monotonic()
                # A child reaped between reading its parent and itself is missing from one scan; the
                # next finds its time in the parent's. Never let that dip count as lost progress.
                checks.append((now, max(tree_cpu_seconds(child.pid), checks[-1][1])))
                while checks[1][0] <= now - timeout:
                    checks.popleft()
                then, used = checks[0]
                if now - then >= timeout and checks[-1][1] - used < (now - then) * PROGRESS_CPU_SHARE:
                    raise TimeoutError(f"{phase} made no progress for {timeout:g}s")
                print(f"agent-exec: {phase} ({now - start:.0f}s elapsed)", file=sys.stderr, flush=True)
    except BaseException as error:
        # The native task runner can have package-manager children holding pipes.
        # Cancel the whole setup group before releasing the workspace entry lock.
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            _, stderr = child.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            _, stderr = child.communicate()
        error.setup_output = stderr
        raise


def acquire_entry_lock(lock, timeout):
    """Serialize setup without hiding a competing entry or waiting indefinitely."""
    start = time.monotonic()
    next_progress = start + PROGRESS_INTERVAL
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            interval = wait_interval(start, timeout, "waiting for another workspace setup")
            if time.monotonic() >= next_progress:
                progress(start, timeout, "waiting for another workspace setup")
                next_progress = time.monotonic() + PROGRESS_INTERVAL
            time.sleep(min(0.1, interval))


def definition(root, cwd, backend="auto"):
    """The nearest definition wins; devenv takes precedence beside a release flake."""
    if backend not in {"auto", "devenv", "flake", "baseline"}:
        raise ValueError("Environment must be auto, devenv, flake, or baseline")
    if backend == "baseline":
        return root, "baseline"
    candidates = (cwd, *cwd.parents) if cwd.is_relative_to(root) else (root,)
    for candidate in candidates:
        for kind, filename in [("devenv", "devenv.nix"), ("flake", "flake.nix")]:
            if backend in {"auto", kind} and (candidate / filename).is_file():
                return candidate, kind
        if candidate == root:
            break
    if backend != "auto":
        raise ValueError(f"No {backend} environment found between {cwd} and {root}")
    return root, "baseline"


def evaluate(root, cache, env):
    """Run setup once, then read the native environment after any task-generated inputs."""
    timeout = int(env.get("AGENT_EXEC_SETUP_TIMEOUT", SETUP_TIMEOUT))
    if timeout <= 0:
        raise ValueError("--setup-timeout must be a positive number of seconds")
    # Native devenv owns lock creation/reconciliation from declared inputs.
    # Freezing it here prevents new projects from reaching their first shell.
    command = [
        os.environ["AGENT_EXEC_BWRAP"], "--die-with-parent", "--unshare-pid", "--bind", "/", "/",
        "--dev-bind", "/dev", "/dev", "--proc", "/proc",
        "--",
        os.environ["AGENT_EXEC_DEVENV"], "--no-tui", "--no-reload",
    ]
    activation_env = {**env, "AGENT_EXEC_ACTIVATING": str(root)}
    log = cache / "error"

    def native(phase, *arguments):
        result = run_native([*command, *arguments], root, activation_env, timeout, phase)
        if result.returncode:
            failure = ValueError(f"devenv {' '.join(arguments)} failed with status {result.returncode}")
            failure.setup_output = result.stderr
            raise failure
        return json.loads(result.stdout)

    cache.mkdir(parents=True, exist_ok=True)
    lock_file = root / "devenv.lock"
    lock_before = lock_file.read_bytes() if lock_file.is_file() else None
    with (cache / "devenv-entry.lock").open("w") as lock:
        try:
            acquire_entry_lock(lock, timeout)
        except TimeoutError as error:
            # The log belongs to the setup that holds the lock.
            raise ValueError(f"{error}; retry with --setup-timeout SECONDS for a larger budget\n"
                             + skip_hint(root)) from error
        try:
            evaluation_cache = seed_evaluation_cache(root, env)
            # `devenv shell` deliberately ignores failed entry tasks in 2.3.1.
            # The public task command provides a strict exit status and exports.
            outputs = native("running devenv setup tasks", "tasks", "run", "devenv:enterShell", "--mode", "all")
            environment = native("evaluating devenv tools", "print-dev-env", "--json")
            retain_profile(root, cache, env)
            if evaluation_cache:
                snapshot_evaluation_cache(*evaluation_cache)
        except (ValueError, TimeoutError, subprocess.TimeoutExpired) as error:
            # The whole output of a failed evaluation is tens of kilobytes of trace, more than
            # an agent's tool shows, so the command prints Nix's final error and the log's path.
            output = getattr(error, "setup_output", "")
            message = "\n".join([
                str(error) + ("; retry with --setup-timeout SECONDS for a larger budget"
                              if isinstance(error, TimeoutError) else ""),
                *("  " + line for line in final_error(output)),
                *([f"Full log: {visible_path(log)}"] if output else []),
                skip_hint(root),
            ])
            log.write_text(message + "\n\n" + output)
            raise ValueError(message) from error
        log.unlink(missing_ok=True)
    lock_after = lock_file.read_bytes() if lock_file.is_file() else None
    if lock_after != lock_before:
        print("agent-exec: devenv.lock " + ("created" if lock_before is None else "updated")
              + " from devenv.yaml inputs; review and commit it", file=sys.stderr, flush=True)
    exports = {}
    for name in sorted(outputs):
        output = outputs[name]
        if not isinstance(output, dict) or not isinstance(output.get("devenv"), dict):
            continue
        metadata = output["devenv"]
        exports.update({name: value for name, value in metadata.get("env", {}).items()
                        if isinstance(value, str)})
        for message in metadata.get("messages", []):
            if isinstance(message, str):
                print(message, file=sys.stderr)
    return environment, exports


def retain_profile(root, cache, env):
    """Register a root at a path the host daemon can resolve outside the namespace."""
    shell = (root / ".devenv/gc/shell").resolve(strict=True)
    profile = cache / "devenv-profile"
    if profile.is_symlink() and profile.resolve() == shell:
        return
    subprocess.run(
        ["nix-store", "--realise", str(shell), "--add-root", str(profile), "--indirect"],
        env=env, check=True, stdout=subprocess.DEVNULL, timeout=30,
    )
