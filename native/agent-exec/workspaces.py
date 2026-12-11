"""Isolated workspaces' private networking, processes and pinned tool profiles."""

import contextlib
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time
import tomllib
import tool_environments
import devenv_environment
import uuid


def prepare_private_state(runtime, record, profile, baseline):
    state = runtime.project_state(record)
    state.mkdir(parents=True, exist_ok=True)
    profile_dir = state / "profile"
    profile_dir.mkdir(exist_ok=True)
    for name, source_file in [
        ("codex.md", Path.home() / ".codex/AGENTS.md"),
        ("claude.md", Path.home() / ".claude/CLAUDE.md"),
    ]:
        (profile_dir / name).write_text(
            source_file.read_text()
            if profile == "familiar" and source_file.exists()
            else ""
        )
    # GC roots keep pinned profiles usable across host upgrades.
    if not (state / "base-profile").is_symlink():
        (state / "base-profile").symlink_to(baseline)
    pin_profile(state, baseline)


def pin_profile(state, baseline):
    subprocess.run(
        [
            "nix-store",
            "--add-root",
            str(state / "profile-root"),
            "--indirect",
            "--realise",
            baseline,
        ],
        check=True,
        capture_output=True,
    )


def provider_config(source, destination):
    """Keep provider connection settings without exposing unrelated project registrations."""
    import tomli_w

    config = tomllib.loads(source.read_text()) if source.exists() else {}
    for key in ["projects", "history", "memories", "marketplaces", "tui", "notice"]:
        config.pop(key, None)
    with tempfile.NamedTemporaryFile(
        mode="w", dir=destination.parent, delete=False
    ) as output:
        output.write(tomli_w.dumps(config))
        temporary = Path(output.name)
    temporary.replace(destination)


def visible_root(record):
    return record.get("workspace", {}).get("visibleRoot", record["root"])


def host_path(runtime, record, path):
    """Translate namespace paths using this registration, never a sibling's state."""
    import home_layer

    path = Path(os.path.normpath(path))
    state = runtime.project_state(record)
    mappings = [
        (Path(visible_root(record)), Path(record["root"])),
        (Path("/tmp"), state / "tmp"),
    ]
    if record.get("workspace", {}).get("stableRuntimePath") and path.is_relative_to("/tmp/runtime"):
        namespace = json.loads((state / "process-namespace.json").read_text())
        mappings.insert(0, (Path("/tmp/runtime"), state / "tmp" / namespace["runtime"].removeprefix("/tmp/")))
    # Host paths are accepted for T3's provider startup and native account results.
    for root in [Path(record["root"]), state, runtime.SHARE]:
        if path.is_relative_to(root):
            return path
    for visible, actual in mappings:
        if path.is_relative_to(visible):
            return actual / path.relative_to(visible)
    home = Path(record["home"])
    if path.is_relative_to(home):
        relative = path.relative_to(home)
        if not record.get("workspace"):
            return state / "home" / relative
        return home_layer.host_path(runtime, record, relative) if relative.parts else home
    raise ValueError("Path is not part of this environment")


def network_unit(runtime, record):
    return "agent-net-" + runtime.identity(record["root"])


# A thread's listeners appear on the host at an address of its own, so threads can serve the same
# port at once: 127.64.0.1 to 127.127.255.254.
ADDRESS_SLOTS = 64 * 256 * 254


def first_slot(runtime, root):
    return int(runtime.identity(root), 16) % ADDRESS_SLOTS


def network_address(runtime, record):
    """The thread's host address, chosen once and kept in its registration."""
    import fcntl

    if record.get("network", {}).get("address"):
        return record["network"]["address"]
    projects_dir = runtime.STATE / "projects"
    locks = runtime.STATE / "provision-locks"
    locks.mkdir(parents=True, exist_ok=True)
    with (locks / "network-addresses").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        file = runtime.record_path(record["root"])
        stored = json.loads(file.read_text()) if file.exists() else record
        if not stored.get("network", {}).get("address"):
            used = set()
            for other in projects_dir.glob("*.json") if projects_dir.is_dir() else []:
                used.add(json.loads(other.read_text()).get("network", {}).get("address"))
            start = first_slot(runtime, record["root"])
            for offset in range(ADDRESS_SLOTS):
                slot = (start + offset) % ADDRESS_SLOTS
                address = f"127.{64 + slot // (256 * 254)}.{slot // 254 % 256}.{slot % 254 + 1}"
                if address not in used:
                    break
            stored["network"] = {"address": address}
            if file.exists():
                runtime.write_text(file, json.dumps(stored) + "\n")
        record["network"] = stored["network"]
    return record["network"]["address"]


def ensure_network(runtime, record):
    unit = network_unit(runtime, record)
    state = runtime.project_state(record)
    import fcntl

    with (state / "network-lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        active = subprocess.run(["systemctl", "--user", "is-active", "--quiet", unit])
        if active.returncode == 0 and not (state / "pasta.sock").exists():
            # A network from before pasta: its slice goes with it, previews and terminals included,
            # so every process of the thread lands in the same namespace from here on.
            runtime.stop_unit("agent-env-" + runtime.identity(record["root"]) + ".slice")
            runtime.stop_unit(unit)
            active = subprocess.run(["systemctl", "--user", "is-active", "--quiet", unit])
        if active.returncode:
            network_address(runtime, record)
            runtime.run(
                [
                    "systemd-run",
                    "--user",
                    "--quiet",
                    "--collect",
                    "--unit",
                    unit,
                    "--slice=" + runtime.thread_slice(record),
                    "--property=Type=notify",
                    "--property=TimeoutStartSec=30",
                    "--property=MemoryMax=256M",
                    "--property=TasksMax=32",
                    runtime.stop_thread_on_failure(record),
                    "--setenv=AGENT_EXEC_STATE=" + str(runtime.STATE),
                    runtime.LAUNCHER,
                    "network",
                    "--root",
                    record["root"],
                ]
            )
    pid = int((state / "network-pid").read_text())
    return [
        "nsenter",
        f"--user=/proc/{pid}/ns/user",
        f"--net=/proc/{pid}/ns/net",
        "--preserve-credentials",
    ]


def pasta_arguments(address, control, pid_file, target):
    """pasta forwards every port the thread listens on to `address` on the host, maps 10.0.2.2 to the
    host's loopback, where T3 listens, and answers DNS at 10.0.2.3 with the host's resolver."""
    return [
        "pasta", "--config-net", "--quiet",
        "-t", f"{address}/auto", "-u", "none", "-T", "none", "-U", "none",
        # A connection to the thread's address reaches its loopback, where dev servers listen.
        "--host-lo-to-ns-lo",
        "--map-host-loopback", "10.0.2.2", "--dns-forward", "10.0.2.3",
        "-c", str(control), "-P", str(pid_file), str(target),
    ]


def nat_rules(address):
    """pasta delivers a forwarded connection to the thread's own address; a server bound to
    127.0.0.1 alone gets it through this rule."""
    return ("table ip agent_exec {\n  chain output {\n    type nat hook output priority -100;\n"
            f"    ip daddr {address} dnat to 127.0.0.1;\n  }}\n}}\n")


def network(runtime, record):
    state = runtime.project_state(record)
    control, pid_file = state / "pasta.sock", state / "pasta.pid"
    for file in (control, pid_file):
        file.unlink(missing_ok=True)
    holder = subprocess.Popen(
        ["unshare", "--user", "--map-current-user", "--net", "sleep", "infinity"]
    )
    pasta = None
    try:
        # unshare execs sleep, so this PID remains the namespace owner. Wait for
        # the namespace transition, not merely for successful process creation.
        host_ns = os.readlink("/proc/self/ns/net")
        deadline = time.monotonic() + 10
        while os.readlink(f"/proc/{holder.pid}/ns/net") == host_ns:
            if holder.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("Network namespace did not start")
            time.sleep(0.01)
        address = network_address(runtime, record)
        # pasta forks into the background once the namespace's network is up.
        runtime.run(pasta_arguments(address, control, pid_file, holder.pid), timeout=30)
        pasta = int(pid_file.read_text())
        runtime.run(
            ["nsenter", f"--user=/proc/{holder.pid}/ns/user", f"--net=/proc/{holder.pid}/ns/net",
             "--preserve-credentials", "--keep-caps", "nft", "-f", "-"],
            input=nat_rules(address), timeout=30,
        )
        runtime.write_text(state / "network-pid", str(holder.pid))
        # Send from the service's main process; a helper child is not accepted
        # by Type=notify's default NotifyAccess=main policy.
        address_env = os.environ["NOTIFY_SOCKET"]
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notification:
            notification.connect(
                "\0" + address_env[1:] if address_env.startswith("@") else address_env
            )
            notification.sendall(b"READY=1")
        # pasta exits with the namespace's holder, and the network with either. A requested stop
        # kills this process by SIGTERM first, so getting past the wait is always a failure.
        watched = os.pidfd_open(pasta)
        try:
            select.select([watched], [], [])
        finally:
            os.close(watched)
        raise RuntimeError("pasta exited, and with it the thread's network")
    finally:
        if pasta is not None:
            with contextlib.suppress(ProcessLookupError):
                os.kill(pasta, signal.SIGTERM)
        if holder.poll() is None:
            holder.terminate()
            holder.wait(timeout=5)
        for file in (control, pid_file, state / "network-pid"):
            file.unlink(missing_ok=True)


def run_scope(command, unit, pass_fds):
    """Reap command descendants on exit, even though workspace PIDs are shared."""
    child = None
    interrupted = None

    def stop(signum, frame):
        nonlocal interrupted
        interrupted = signum
        if child and child.poll() is None:
            child.send_signal(signum)

    previous = {signum: signal.signal(signum, stop)
                for signum in [signal.SIGTERM, signal.SIGINT]}
    try:
        child = subprocess.Popen(command, pass_fds=pass_fds)
        if interrupted:
            child.send_signal(interrupted)
        code = child.wait()
        return 128 - code if code < 0 else code
    finally:
        if unit is not None:
            subprocess.run(["systemctl", "--user", "stop", unit],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        for fd in pass_fds:
            os.close(fd)
        for signum, handler in previous.items():
            signal.signal(signum, handler)


def ensure_process_namespace(runtime, record):
    """Every launch of a thread joins one user namespace, by which worldfs knows the thread."""
    state = runtime.project_state(record)
    unit = "agent-pid-" + runtime.identity(record["root"])
    import fcntl

    with (state / "process-lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        active = subprocess.run(["systemctl", "--user", "is-active", "--quiet", unit])
        if active.returncode:
            runtime.run([
                "systemd-run", "--user", "--quiet", "--collect", "--unit", unit,
                "--slice=" + runtime.thread_slice(record),
                "--property=Type=notify", "--property=TimeoutStartSec=20",
                "--property=BindsTo=" + network_unit(runtime, record) + ".service",
                "--property=After=" + network_unit(runtime, record) + ".service",
                runtime.stop_thread_on_failure(record),
                "--setenv=AGENT_EXEC_STATE=" + str(runtime.STATE),
                runtime.LAUNCHER, "process-namespace", "--root", record["root"],
            ])
    return json.loads((state / "process-namespace.json").read_text())


def process_namespace(runtime, record):
    state = runtime.project_state(record)
    entered = ensure_network(runtime, record)
    network_userns = os.readlink(entered[1].removeprefix("--user="))
    holder = subprocess.Popen([*entered, "unshare", "--user", "--map-current-user", "sleep", "infinity"])
    stopping = False

    def stop(signum, frame):
        nonlocal stopping
        stopping = True
        if holder.poll() is None:
            holder.send_signal(signum)

    for signum in [signal.SIGTERM, signal.SIGINT]:
        signal.signal(signum, stop)
    runtime_directory = "/tmp/runtime/" + uuid.uuid4().hex[:12]
    directory = state / "tmp" / runtime_directory.removeprefix("/tmp/")
    try:
        # The holder's own user namespace exists once unshare has run.
        own_userns = os.readlink("/proc/self/ns/user")
        deadline = time.monotonic() + 10
        while True:
            try:
                ready = os.readlink(f"/proc/{holder.pid}/ns/user") not in (own_userns, network_userns)
            except FileNotFoundError:
                ready = False
            if ready:
                break
            if holder.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("The thread's user namespace did not start")
            time.sleep(0.01)
        directory.mkdir(parents=True, mode=0o700, exist_ok=True)
        runtime.write_text(state / "process-namespace.json", json.dumps({
            "pid": holder.pid, "runtime": runtime_directory,
        }))
        address = os.environ["NOTIFY_SOCKET"]
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notification:
            notification.connect("\0" + address[1:] if address.startswith("@") else address)
            notification.sendall(b"READY=1")
        holder.wait()
        if not stopping:
            raise RuntimeError("The holder of the thread's user namespace exited")
    finally:
        if holder.poll() is None:
            holder.terminate()
            holder.wait(timeout=5)
        (state / "process-namespace.json").unlink(missing_ok=True)
        shutil.rmtree(directory, ignore_errors=True)


def forward(runtime, record, operation, rule):
    """Adds (-A) or deletes (-D) a forwarding rule in the thread's running pasta."""
    runtime.run(["pesto", operation, "-t", rule, str(runtime.project_state(record) / "pasta.sock")],
                capture_output=True, timeout=15)


def service(runtime, record, cwd, port, command):
    ensure_network(runtime, record)
    # agent-service reaches its services on the host's loopback at the port it chose.
    rule = f"127.0.0.1/{int(os.environ['PORT'])}:{port}"
    forward(runtime, record, "-A", rule)
    child = None

    def stop(signum, frame):
        if child:
            child.send_signal(signum)

    for signum in [signal.SIGTERM, signal.SIGINT]:
        signal.signal(signum, stop)
    try:
        child = subprocess.Popen(
            [runtime.LAUNCHER, "exec", "--cwd", cwd, "--", *command],
            env={**os.environ, "PORT": str(port), "HOST": "0.0.0.0"},
        )
        return child.wait()
    finally:
        forward(runtime, record, "-D", rule)


def caller_command():
    """The name of the program that started this shell."""
    try:
        # The kernel cuts the name at 15 bytes, which can split a UTF-8 character.
        return Path(f"/proc/{os.getppid()}/comm").read_text(errors="replace").strip()
    except OSError:
        return None


def keeps_caller_environment(environment, cwd, caller=None):
    """Shells that run with the environment their caller set up instead of activating one."""
    # Native task commands and package-manager hooks may invoke /bin/sh.
    # They already have the environment supplied by devenv's task runner.
    if environment.get("AGENT_EXEC_ACTIVATING") or environment.get("DEVENV_TASK_OUTPUT_FILE"):
        return True
    # ssh runs its config's `Match exec`, ProxyCommand and LocalCommand through $SHELL, this
    # shell, with the environment of ssh's caller. Activating there evaluated the project once
    # per Match line of every connection git or jj opened.
    if caller == "ssh":
        return True
    # A command that runs after its setup failed doesn't repeat that setup for every shell it starts.
    if environment.get("AGENT_EXEC_SETUP_FAILED"):
        return True
    # A tool that clears the environment, such as Vite+ for a cached task,
    # keeps PATH but drops the launcher's variables.
    if "AGENT_EXEC_ROOT" not in environment:
        return True
    # A project's tool that runs a shell outside the workspace, such as an
    # install in a /tmp copy, needs the project's tools, not the root's.
    return ("AGENT_EXEC_ENVIRONMENT_PATH" in environment
            and not cwd.is_relative_to(environment["AGENT_EXEC_ROOT"]))


def activate(command):
    """Runs inside the namespace; environment evaluation sees the same paths as tools."""
    cwd = Path.cwd()
    if keeps_caller_environment(os.environ, cwd, caller_command()):
        if command[0] in ["bash", "sh", "/bin/bash", "/bin/sh"]:
            command[0] = os.environ["AGENT_EXEC_REAL_BASH"]
        env = dict(os.environ)
        if "AGENT_EXEC_PATH" in env:
            env["AGENT_EXEC_PATH"] = env.get("PATH", "")
        os.execvpe(command[0], command, env)
        return
    root = Path(os.environ["AGENT_EXEC_ROOT"])
    cache = Path(os.environ["AGENT_EXEC_TOOL_CACHE"])
    selected_root, backend = devenv_environment.definition(
        root, cwd, os.environ.get("AGENT_EXEC_ENVIRONMENT", "auto")
    )
    if selected_root != root:
        cache = cache / "nested" / hashlib.sha256(str(selected_root.relative_to(root)).encode()).hexdigest()[:20]
    root = selected_root
    if (root / ".devenv/agent-exec-baseline").is_file():
        print("agent-exec: baseline repair mode; delete "
              + str(root / ".devenv/agent-exec-baseline") + " to restore project setup", file=sys.stderr)
        backend = "baseline"
    cache.mkdir(parents=True, exist_ok=True)
    base_path = os.environ["AGENT_EXEC_BASE_PATH"]
    env = dict(os.environ)
    # Activation's own tools, such as git, jj and nix, run with this environment. A shell one of
    # them starts is the environment's /bin/sh, which would activate again and run the same tool
    # again, without bound: on 09.12. about 6,300 activations filled dev-hauke's memory.
    env["AGENT_EXEC_ACTIVATING"] = str(root)
    # Nested shells re-enter with their parent's environment. Remove values
    # owned by its previous definition before evaluating the current one.
    for name in env.pop("AGENT_EXEC_PROJECT_VARIABLES", "").split(":"):
        if name and environment_variable(name):
            env.pop(name, None)
    caller_path = os.environ.get("PATH", "")
    previous_environment_path = env.get("AGENT_EXEC_ENVIRONMENT_PATH")
    env["PATH"] = base_path
    fingerprint = hashlib.sha256(b"git-aware-flake-v1")
    # Imported Nix files affect the environment too. Do not scan dependencies,
    # provider state, or symlinks to unrelated filesystem trees.
    hook = ""
    task_exports = {}
    if backend == "devenv":
        if env.get("AGENT_EXEC_WORKSPACE_LAYOUT") == "directory":
            subprocess.run(
                [os.environ["AGENT_EXEC_LAUNCHER"], "request", "environment-root", str(root)],
                env=env, check=True, timeout=30,
            )
        try:
            current_environment, task_exports = devenv_environment.evaluate(root, cache, env)
        except ValueError as error:
            # An agent's shell keeps starting in the directory it last changed into, so stopping
            # here would leave it unable to run anything, even a `cd` out or a fix.
            print(f"agent-exec: {error}\nagent-exec: this command runs with baseline tools only.",
                  file=sys.stderr, flush=True)
            backend = "baseline"
            env["AGENT_EXEC_SETUP_FAILED"] = str(root)
    if backend == "devenv":
        for name, value in current_environment.get("variables", {}).items():
            if value.get("type") == "exported" and environment_variable(name):
                env[name] = value["value"]
        env["PATH"] = "/run/agent-exec-bin:" + env.get("PATH", "") + ":" + base_path
        hook = current_environment.get("variables", {}).get("shellHook", {}).get("value", "")
        env["AGENT_EXEC_PROJECT_VARIABLES"] = ":".join(sorted(
            name for name in set(current_environment.get("variables", {})) | set(task_exports)
            if environment_variable(name)
        ))
    elif backend == "flake":
        tool_environments.snapshot_untracked_files(root, cache, env)
        shared = os.environ.get("AGENT_EXEC_SHARED_TOOL_CACHE")
        shared_key = tool_environments.tracked_fingerprint(root, env) if shared else None
        for directory, children, files in (() if shared_key else os.walk(root)):
            children[:] = sorted(
                n
                for n in children
                if n
                not in {
                    ".git",
                    ".jj",
                    ".direnv",
                    ".devenv",
                    "node_modules",
                    ".pnpm-store",
                    ".t3",
                    "dist",
                    ".next",
                }
                and not n.startswith(".agent-environment")
            )
            for name in sorted(files):
                file = Path(directory) / name
                if (
                    name.endswith(".nix") or file == root / "flake.lock"
                ) and not file.is_symlink():
                    fingerprint.update(str(file.relative_to(root)).encode())
                    fingerprint.update(file.read_bytes())
        key = shared_key or fingerprint.hexdigest()
        generation = Path(shared) / shared_key if shared and shared_key else None
        if generation:
            generation.mkdir(parents=True, exist_ok=True)
        previous = cache / "current.json"
        current = json.loads(previous.read_text()) if previous.exists() else {}
        failure = cache / "failure.json"
        cached_error = recent_failure(cache, key) if current.get("fingerprint") != key else None
        if cached_error is not None:
            print(environment_failure(root, cache, cached_error), file=sys.stderr)
        elif current.get("fingerprint") != key:
            import fcntl

            with ((generation or cache) / "lock").open("w") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                current = json.loads(previous.read_text()) if previous.exists() else {}
                shared_result = generation / "environment.json" if generation else None
                if shared_result and shared_result.exists():
                    current = {"fingerprint": key, "environment": json.loads(shared_result.read_text())}
                    temporary = cache / "next.json"
                    temporary.write_text(json.dumps(current))
                    temporary.replace(previous)
                    (cache / "error").unlink(missing_ok=True)
                    failure.unlink(missing_ok=True)
                if current.get("fingerprint") != key:
                    result = subprocess.run(
                        [
                            "nix",
                            "print-dev-env",
                            "--json",
                            "--no-write-lock-file",
                            "--profile",
                            str((generation or cache) / "profile"),
                            # Let Nix filter Git checkouts to tracked files;
                            # path: includes metadata such as fsmonitor sockets.
                            str(root) + "#default",
                        ],
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=300,
                    )
                    if result.returncode == 0:
                        current = {
                            "fingerprint": key,
                            "environment": json.loads(result.stdout),
                        }
                        inputs_unchanged = not generation or tool_environments.tracked_fingerprint(root, env) == key
                        if not inputs_unchanged:
                            current["fingerprint"] = "changed-during-evaluation"
                        if shared_result and inputs_unchanged:
                            temporary = generation / "next.json"
                            temporary.write_text(json.dumps(current["environment"]))
                            temporary.replace(shared_result)
                            tool_environments.prune_generations(generation.parent)
                        temporary = cache / "next.json"
                        temporary.write_text(json.dumps(current))
                        temporary.replace(previous)
                        (cache / "error").unlink(missing_ok=True)
                        failure.unlink(missing_ok=True)
                    else:
                        (cache / "error").write_text(result.stderr)
                        failure.write_text(json.dumps({"fingerprint": key, "at": time.time()}))
                        print(environment_failure(root, cache, result.stderr), file=sys.stderr)
        for name, value in current.get("environment", {}).get("variables", {}).items():
            if (
                value.get("type") == "exported"
                and environment_variable(name)
            ):
                env[name] = value["value"]
        env["PATH"] = "/run/agent-exec-bin:" + env.get("PATH", "") + ":" + base_path
        hook = (
            current.get("environment", {})
            .get("variables", {})
            .get("shellHook", {})
            .get("value", "")
        )
    # Nested package-manager shells add local executables to PATH. Retain those
    # additions while replacing the previous Nix tool paths on environment refresh.
    environment_path = env["PATH"]
    additions = []
    if previous_environment_path is not None:
        previous_entries = set(previous_environment_path.split(os.pathsep))
        additions = [entry for entry in caller_path.split(os.pathsep) if entry not in previous_entries]
        if backend != "devenv":
            env["PATH"] = os.pathsep.join([*additions, environment_path])
    env["AGENT_EXEC_ENVIRONMENT_PATH"] = environment_path
    # The PATH the shell starts with, which CLAUDE_ENV (agent_exec.py) restores after Claude's
    # shell snapshot. A shell hook sets it again once it has changed the PATH.
    env["AGENT_EXEC_PATH"] = env["PATH"]
    env["SHELL"] = "/bin/bash"
    if command[0] in ["bash", "sh", "/bin/bash", "/bin/sh"]:
        command[0] = os.environ["AGENT_EXEC_REAL_BASH"]
    if backend == "devenv":
        # Hooks run at the environment root and write to diagnostics. Task
        # exports take precedence, matching native shell entry, then restore cwd.
        exports = "\n".join(
            "export " + name + "=" + shlex.quote(value)
            for name, value in task_exports.items() if environment_variable(name)
        )
        hook = (
            "cd " + shlex.quote(str(root)) + "\n{\n" + hook + "\n} >&2\n"
            + exports + "\ncd " + shlex.quote(str(cwd))
            + '\nexport PATH="/run/agent-exec-bin:$PATH":' + shlex.quote(base_path)
            + '\nexport AGENT_EXEC_ENVIRONMENT_PATH="$PATH"'
            + ("\nexport PATH=" + shlex.quote(os.pathsep.join(additions)) + ':"$PATH"' if additions else "")
        )
    if hook:
        # Shells the hook starts, such as a package manager's lifecycle scripts,
        # keep its environment instead of activating again and rerunning the hook.
        command = [
            os.environ["AGENT_EXEC_REAL_BASH"],
            "--noprofile",
            "--norc",
            "-c",
            hook + '\nunset AGENT_EXEC_ACTIVATING\nexport AGENT_EXEC_PATH="$PATH"\nexec "$@"',
            "agent-environment",
            *command,
        ]
    else:
        # The command's own shells activate for the directory they start in.
        del env["AGENT_EXEC_ACTIVATING"]
    os.execvpe(command[0], command, env)


FAILURE_RETRY_SECONDS = 60


def recent_failure(cache, key):
    """Return the saved error while a failed key waits to retry; changed inputs retry at once.

    The wait still lets transient failures, such as network errors, recover on their own.
    """
    try:
        failure = json.loads((cache / "failure.json").read_text())
        error = (cache / "error").read_text()
    except (OSError, ValueError):
        return None
    if failure.get("fingerprint") != key or time.time() - failure.get("at", 0) >= FAILURE_RETRY_SECONDS:
        return None
    return error


def environment_failure(root, cache, stderr):
    """Summarize a failed evaluation with Nix's final error and the full log's visible path."""
    summary = devenv_environment.final_error(stderr)
    if "is not tracked by Git" in stderr and tool_environments.colocated_jj_repository(root):
        summary.append("In this jj repository, run `jj st` instead to track new files; it reports why a snapshot fails.")
    return "\n".join([
        "agent-exec: project environment could not be rebuilt; using previous tools.",
        *("  " + line for line in summary),
        f"Full log: {devenv_environment.visible_path(cache / 'error')}."
        f" Retrying after {FAILURE_RETRY_SECONDS} s or when project files change.",
    ])


def environment_variable(name):
    """Keep namespace paths and launcher controls outside project activation."""
    return (
        name not in {"HOME", "PWD", "OLDPWD", "TMPDIR", "TEMP", "TMP", "TEMPDIR", "BASH_ENV", "SHELL"}
        and not name.startswith("AGENT_EXEC_")
        and name.isascii() and name.replace("_", "a").isalnum() and not name[0].isdigit()
    )
