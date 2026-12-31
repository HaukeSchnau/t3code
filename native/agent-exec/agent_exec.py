#!/usr/bin/env python3
"""Project filesystem environments and their host-side service bridge."""

import argparse
import capabilities
import capsules
import home_layer
import workspaces
import worlds
import project_files
import projects
import fcntl
import glob
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import shlex
import shutil
import socket
import socketserver
import stat
import subprocess
import sys
import tempfile
import uuid

STATE = Path(
    os.environ.get("AGENT_EXEC_STATE", str(Path.home() / ".local/state/agent-exec"))
)
SHARE = Path("/srv/agent-share")
LAUNCHER = os.environ.get("AGENT_EXEC_LAUNCHER", str(Path(__file__).resolve()))
# Each Claude Bash command first activates the project in /bin/bash, then sources Claude's shell
# snapshot, which exports the PATH Claude itself started with. Claude runs CLAUDE_ENV_FILE after
# the snapshot, so it puts back the PATH the activation chose.
CLAUDE_ENV = 'export PATH="${AGENT_EXEC_PATH:-$PATH}"\n'


def write_text(path, text):
    path = Path(path)
    with tempfile.NamedTemporaryFile(
        mode="w", dir=path.parent, delete=False
    ) as temporary:
        temporary.write(text)
        name = temporary.name
    os.replace(name, path)


def write_symlink(path, target):
    path = Path(path)
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}")
    temporary.symlink_to(target)
    os.replace(temporary, path)


def update_shell_startup(path):
    """Restore project tools after /etc/profile resets PATH in a login shell."""
    legacy = 'export PATH="/run/agent-exec-bin:$PATH"\n'
    if not path.exists() or path.read_text() == legacy:
        write_text(path, 'export PATH="/run/agent-exec-bin:${AGENT_EXEC_ENVIRONMENT_PATH:-$PATH}:$PATH"\n')

def identity(root):
    return hashlib.sha256(str(root).encode()).hexdigest()[:20]


def record_path(root):
    return STATE / "projects" / (identity(root) + ".json")


def lookup(cwd):
    path = Path(cwd).resolve()
    for candidate in (path, *path.parents):
        file = record_path(candidate)
        if file.exists():
            record = json.loads(file.read_text())
            if record["root"] != str(candidate) or record["version"] != 1:
                raise ValueError("Invalid project environment record")
            return record
    return None


def project_state(record):
    return STATE / "environments" / identity(record["root"])


def run(command, **kwargs):
    kwargs.setdefault("timeout", 180)
    return subprocess.run(command, check=True, text=True, **kwargs)


def start_union(options, upper, lower, mount):
    """Starts unionfs serving `lower` at `mount`, with writes going to `upper`.

    unionfs keeps a host file open for every file its clients hold open or mapped, such as each of
    the thousands of packs in Nix's tarball cache, and systemd starts user units with a soft limit
    of 1024 open files.
    """
    # unionfs uses ':' and '=' as branch delimiters and has no escaping for them.
    if any(char in str(path) for path in (upper, lower) for char in ":="):
        raise ValueError(f"unionfs cannot serve {lower} or {upper}: paths cannot contain ':' or '='")
    _, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))
    return subprocess.Popen(["unionfs", "-f", "-o", options, f"{upper}=RW:{lower}=RO", str(mount)])


def stop_unit(unit):
    loaded = subprocess.run(
        ["systemctl", "--user", "show", "--property=LoadState", "--value", unit],
        capture_output=True, text=True, timeout=15,
    )
    if loaded.stdout.strip() != "not-found":
        run(["systemctl", "--user", "stop", unit])


def ensure_bridge(record):
    bridge = project_state(record) / "bridge"
    bridge.mkdir(parents=True, exist_ok=True)
    unit = "agent-exec-" + identity(record["root"])
    with (bridge / "lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        version = bridge / "launcher"
        active = subprocess.run(["systemctl", "--user", "is-active", "--quiet", unit])
        if (
            active.returncode == 0
            and version.exists()
            and version.read_text() == LAUNCHER
        ):
            return
        if active.returncode == 0:
            run(["systemctl", "--user", "stop", unit])
        run(
            [
                "systemd-run",
                "--user",
                "--quiet",
                "--collect",
                "--unit",
                unit,
                "--property=Type=notify",
                "--property=TimeoutStartSec=20",
                "--property=Restart=on-failure",
                "--property=RestartSec=2",
                # Host commands it runs for a thread, such as its browser, count against the thread.
                *(["--slice=" + thread_slice(record)] if record.get("workspace") else []),
                "--setenv=PATH=" + os.environ["PATH"],
                "--setenv=AGENT_EXEC_STATE=" + str(STATE),
                *(
                    ["--setenv=T3CODE_HOME=" + os.environ["T3CODE_HOME"]]
                    if os.environ.get("T3CODE_HOME")
                    else []
                ),
                LAUNCHER,
                "bridge",
                "--root",
                record["root"],
            ]
        )
        version.write_text(LAUNCHER)


# What T3 sets for agy besides GEMINI_* and AGY_*: SSH_CONNECTION keeps its sign-in in a file.
ANTIGRAVITY_ENVIRONMENT = {"SSH_CONNECTION", "BROWSER", "GOOGLE_API_KEY", "PYTHONUNBUFFERED", "ELECTRON_RUN_AS_NODE"}
# What agy writes below antigravity-acp that T3 reads on the host: sessions, and the logs T3 names.
ANTIGRAVITY_SHARED = ["conversations", "brain", "annotations", "log/t3"]


def antigravity_profile(path):
    """T3's profile for one Antigravity instance, <T3 state>/providers/antigravity/<SHA-256 of the
    instance id> (resolveAntigravityInstanceDirectories). Anything else, such as a home directory,
    is refused."""
    profile = Path(path)
    if not (
        profile.is_absolute()
        and re.search(r"/providers/antigravity/[0-9a-f]{64}\Z", path)
        and profile.is_dir()
        and profile.resolve(strict=True) == profile
        and profile.stat().st_uid == os.getuid()
    ):
        raise ValueError(f"Not a T3 Antigravity profile: {path}")
    return profile


def native_record(path):
    if not path.is_file() or path.resolve() != path or path.stat().st_size > 1024 * 1024:
        return None
    try:
        record = json.loads(path.read_bytes())
    except (ValueError, RecursionError):
        return None
    return record if isinstance(record, dict) else None


def has_parent_message(child, parent):
    inbox = child / ".system_generated/messages"
    if not inbox.is_dir() or inbox.resolve() != inbox:
        return False
    for message in inbox.glob("*.json"):
        if message.name == "read.json":
            continue
        match native_record(message):
            case {"sender": sender, "sourceMetadata": {"tool": {
                "toolCall": {"name": "invoke_subagent" | "swarm", "id": str()}
            } as tool}} if sender == parent and tool.get("conversationId", parent) == parent:
                return True
            case {"sender": sender, "timestamp": str()} if sender == parent:
                # A bound task can be working again after a later instruction.
                return True
    return False


def detached_evidence(acp, parent, seen, depth=0):
    """Match the native records used by AntigravityChildWork, before the project can write them."""
    if depth >= 4:
        return
    brain = acp / "brain"
    generated = brain / parent / ".system_generated"

    def eligible(child):
        return (
            isinstance(child, str) and re.fullmatch(r"[a-zA-Z0-9-]{1,64}", child)
            and child not in seen and not os.path.lexists(acp / "session-projects" / child)
        )

    records = generated / "subagents"
    paths = records.glob("*.json") if records.resolve() == records else ()
    for path in paths:
        child = path.stem
        if not eligible(child):
            continue
        record = native_record(path)
        if record is None or record.get("conversationId", child) != child:
            continue
        if has_parent_message(brain / child, parent):
            seen.add(child)
            yield brain / child
            yield from detached_evidence(acp, child, seen, depth + 1)

    # A worker may appear only on the swarm roster. The watchdog needs just its transcript.
    if depth:
        return
    roster = native_record(generated / "swarm/members.json")
    if roster and isinstance(roster.get("members"), dict):
        for member in roster["members"].values():
            if not isinstance(member, dict) or member.get("role") == "coordinator":
                continue
            child = member.get("conversation_id")
            if eligible(child):
                transcript = brain / child / ".system_generated/logs/transcript.jsonl"
                if transcript.is_file() and transcript.resolve() == transcript:
                    yield transcript


def import_stamp(path, *, moved=False):
    info = path.lstat()
    children = {}
    if stat.S_ISDIR(info.st_mode):
        children = {entry.name: import_stamp(entry) for entry in path.iterdir()}
    # A rename changes only the top entry's ctime. Keep checking descendants on recovery.
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns,
            None if moved else info.st_ctime_ns, children)


def import_digest(stamp):
    return hashlib.sha256(json.dumps(stamp, sort_keys=True).encode()).hexdigest()


def antigravity_session_entries(acp, session):
    for name in ("brain", "annotations", "conversations"):
        source = acp / name
        if not source.is_dir() or source.is_symlink():
            continue
        for entry in source.iterdir():
            if entry.name == session or entry.name.startswith(session + "."):
                yield entry


def antigravity_session_snapshot(acp, session):
    """Fingerprint the selected trees without following links, including SQLite sidecars."""
    entries = {
        entry.relative_to(acp): import_stamp(entry)
        for entry in antigravity_session_entries(acp, session)
        if not entry.is_symlink() and (entry.is_dir() or entry.is_file())
    }
    for child in detached_evidence(acp, session, {session}):
        entries[child.relative_to(acp)] = import_stamp(child)
    return entries


def recover_antigravity_import(project, session, pending, source):
    """Until the server claims a session, a failed launch can leave even a complete copy stale."""
    manifest = json.loads((pending / "manifest").read_text())
    entries = manifest["entries"]
    installed = [name for name in entries if not os.path.lexists(pending / name)]
    if len(installed) == len(entries) and manifest["source"] == source:
        return True
    # A new SQLite WAL can contain project writes without changing the database file.
    for entry in antigravity_session_entries(project, session):
        if str(entry.relative_to(project)) not in installed:
            raise ValueError("Antigravity project data changed during import")
    # Undo only our own unchanged moves. Check every target before withdrawing any of them.
    for name in installed:
        if import_digest(import_stamp(project / name, moved=True)) != entries[name]:
            raise ValueError("Antigravity project data changed during import")
    for name in installed:
        (project / name).rename(pending / name)
    with tempfile.TemporaryDirectory(dir=project) as tmp:
        pending.rename(Path(tmp) / "aborted")
    return False


def import_antigravity_session(acp, project, session):
    """Resume a pre-partition session without exposing the rest of the instance to agy."""
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", session):
        raise ValueError("Invalid Antigravity session id")
    owner = acp / "session-projects" / session
    database = Path("conversations") / (session + ".db")
    pending = project / (".import-" + session)
    with (project / ".import.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if owner.exists():
            if owner.read_text() != project.parent.name:
                raise ValueError("Antigravity session belongs to another project")
            if pending.exists():
                shutil.rmtree(pending)
            return
        if not pending.exists():
            if os.path.lexists(project / database) or not (acp / database).is_file():
                return
            if any(antigravity_session_entries(project, session)):
                raise ValueError("Antigravity import would replace existing project data")
        before = antigravity_session_snapshot(acp, session)
        if database not in before:
            if pending.exists():
                raise ValueError("Antigravity source disappeared during import")
            return
        source_digest = import_digest({str(path): stamp for path, stamp in before.items()})
        if pending.exists() and recover_antigravity_import(project, session, pending, source_digest):
            return
        with tempfile.TemporaryDirectory(dir=project) as tmp:
            staged = Path(tmp) / "session"
            for relative in before:
                source, target = acp / relative, staged / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                if source.is_dir():
                    shutil.copytree(source, target, symlinks=True)
                else:
                    shutil.copy2(source, target, follow_symlinks=False)
            manifest = {
                str(entry.relative_to(staged)): import_digest(import_stamp(entry, moved=True))
                for entry in sorted(staged.glob("*/*"))
            }
            if before != antigravity_session_snapshot(acp, session):
                raise ValueError("Antigravity session changed during import. Retry after it stops.")
            (staged / "manifest").write_text(json.dumps({"source": source_digest, "entries": manifest}))
            staged.rename(pending)
            for relative in manifest:
                if os.path.lexists(project / relative):
                    raise ValueError("Antigravity import would replace existing project data")
                (pending / relative).rename(project / relative)
            if before != antigravity_session_snapshot(acp, session):
                raise ValueError("Antigravity session changed during import. Retry after it stops.")


def bind_antigravity(args, profile, fds, project_id, *, helper=False, resume=None):
    """agy's own state lives on a tmpfs for this launch. The host's configuration is read-only, its
    sign-in a copy, and only the files T3 reads are shared, so nothing the environment writes is
    run or followed by T3 or a host-side agy."""
    acp = profile / "antigravity-acp"
    args += ["--perms", "0700", "--tmpfs", str(profile)]
    for entry in sorted(profile.iterdir()):
        if entry.is_symlink():
            # T3 links the user's own Gemini files, which the environment's home shows.
            args += ["--symlink", os.readlink(entry), str(entry)]
        elif entry.name != acp.name:
            bind(args, entry, entry)
    args += ["--perms", "0700", "--dir", str(acp)]
    bind(args, acp / "settings.json")
    if not helper:
        project = acp / "projects" / project_id / "antigravity-acp"
        for name in ANTIGRAVITY_SHARED:
            source = project / name
            source.mkdir(mode=0o700, parents=True, exist_ok=True)
            if source.resolve(strict=True) != source:
                raise ValueError("Invalid Antigravity project directory")
            bind(args, source, acp / name, writable=True)
        if resume:
            import_antigravity_session(acp, project, resume)
    # agy can keep two accounts. Match its session selection in antigravityUsageLimits.ts.
    legacy = acp / "antigravity-oauth-token"
    unified = acp / "antigravity-oauth-token-unified"
    marker = acp / "antigravity-oauth-token-unified-session"
    enabled = os.environ.get("AGY_UNIFIED_LOGIN", "").strip().lower() in ("", "1", "true", "on")
    sign_in = (unified, marker) if enabled and marker.exists() else (legacy,)
    for path in sign_in:
        try:
            # agy replaces these files by renaming over them, which a bind mount would refuse.
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        except FileNotFoundError:
            return
        fds.append(fd)
        args += ["--perms", "0600", "--file", str(fd), str(path)]


def bind(args, source, target=None, writable=False):
    source = Path(source)
    if source.exists():
        args.extend(
            [
                "--bind" if writable else "--ro-bind",
                str(source.resolve()),
                str(target or source),
            ]
        )


def bind_ssh_configs(args, state, host_home):
    """Keep OpenSSH's strict ownership checks valid for Nix-owned includes."""
    directory = state / "ssh-configs"
    directory.mkdir(exist_ok=True)
    pending = [
        (host_home / ".ssh/config", host_home / ".ssh"),
        (Path("/etc/ssh/ssh_config"), Path("/etc/ssh")),
    ]
    seen = set()
    while pending:
        source, base = pending.pop()
        source = source.resolve()
        if source in seen or not source.is_file():
            continue
        seen.add(source)
        # ~/.ssh is read-only inside the environment, so a multiplexing socket
        # there cannot bind. Disable it instead of failing every SSH connection.
        content = re.sub(r'^(\s*ControlPath(?:\s+|=)\s*)"?~/\.ssh/[^\s"]+"?[ \t]*$', r"\1none",
                         source.read_text(), flags=re.IGNORECASE | re.MULTILINE)
        owned = directory / identity(source)
        write_text(owned, content)
        bind(args, owned, source)
        for line in content.splitlines():
            include = re.match(r"^\s*Include(?:\s+|=)(.*)$", line, re.IGNORECASE)
            if include:
                for pattern in shlex.split(include[1], comments=True):
                    path = Path(pattern).expanduser()
                    if not path.is_absolute():
                        path = base / path
                    pending.extend(
                        (Path(match), base) for match in glob.glob(str(path))
                    )


def thread_slice(record):
    """The systemd slice under T3's agents slice that holds everything one thread runs: its
    provider, each command, its dev servers and its namespaces. T3 names the same slice from its
    thread id, whose world thread key is `t3-` and 20 hex digits of the id's SHA-256."""
    thread = (record.get("world") or {}).get("thread") or (record.get("workspace") or {}).get("id") or record["root"]
    key = re.fullmatch(r"t3-([0-9a-f]{20})", thread)
    # A dash would nest the slice one level deeper.
    return "app-t3code-agents-t" + (key[1] if key else hashlib.sha256(thread.encode()).hexdigest()[:20]) + ".slice"


def stop_thread_on_failure(record):
    """systemd-run's property for the helpers that hold a thread's network, process namespace and
    home union. A process keeps the namespaces and mounts it entered, so once a helper fails, as by
    the OOM killer, the thread's provider and commands keep failing on a dead network (as DNS
    errors) or home (ENOTCONN) until they exit. Stopping the slice ends them, and the next launch
    starts the thread whole. A requested stop, such as `retire` or a home remount, succeeds and
    leaves the slice running."""
    stop = f"{shutil.which('systemctl')} --user stop --no-block {thread_slice(record)}"
    # systemd expands `$$` to `$` before /bin/sh reads the script.
    return f"--property=ExecStopPost=/bin/sh -c '[ \"$$SERVICE_RESULT\" = success ] || exec {stop}'"


def in_slice(slice_name):
    """Whether this process already runs in `slice_name`, such as a provider T3 scoped there."""
    try:
        return f"/{slice_name}/" in Path("/proc/self/cgroup").read_text()
    except OSError:
        return False


def argument_fd(arguments):
    """An inheritable memfd holding arguments for bwrap's --args, which keeps them out of /proc/*/cmdline."""
    fd = os.memfd_create("agent-exec-arguments", 0)
    data = b"".join(os.fsencode(argument) + b"\0" for argument in arguments)
    while data:
        data = data[os.write(fd, data):]
    os.lseek(fd, 0, os.SEEK_SET)
    return fd


def world_instructions(world):
    return (
        f"{world['path']} shows every repository of the {world['name']} world. Read and search any of them in place, "
        "without cloning. A repository checks out for this thread when you cd into it or write to it; the checkout "
        "and its changes are this thread's alone. Work that no remote has keeps this thread's world from being "
        "deleted, so push what should outlive the thread. "
    )


def environment_instructions(record):
    """How a thread environment differs from the host, for its agents' instructions."""
    return (
        "You see this machine as it is, with three differences. Files you write in your home stay in this "
        "thread's own layer: other threads and the host don't see them until the user keeps them on the host. "
        "/tmp is this thread's own. Servers you start listen in this thread's own network; from the host, port P "
        f"is at {workspaces.network_address(sys.modules[__name__], record)}:P, so tell the user that address, not "
        "localhost. "
    )


def user_paths(host_home):
    """The host user's own PATH, after the environment's tools."""
    candidates = [
        host_home / ".local/bin",
        host_home / ".nix-profile/bin",
        Path("/etc/profiles/per-user") / host_home.name / "bin",
        Path("/nix/var/nix/profiles/default/bin"),
        Path("/run/current-system/sw/bin"),
    ]
    return [str(path) for path in candidates if path.is_dir()]


def resolver_config(host_resolver=Path("/etc/resolv.conf")):
    """pasta answers DNS at 10.0.2.3 with the host's resolver, which may sit on the host's loopback."""
    kept = []
    if host_resolver.exists():
        kept = [line for line in host_resolver.read_text().splitlines()
                if line.split()[:1] in (["search"], ["domain"], ["options"])]
    return "nameserver 10.0.2.3\n" + "".join(line + "\n" for line in kept)


def hosts_file(host_hosts=Path("/etc/hosts")):
    """The host's hosts file, with localhost on IPv4 only: Node and Vite bind `localhost` to the first
    address it resolves to, and the thread's forwarded ports reach IPv4 loopback."""
    lines = host_hosts.read_text().splitlines() if host_hosts.exists() else ["127.0.0.1 localhost"]
    kept = []
    for line in lines:
        fields = line.split("#", 1)[0].split()
        if fields and ":" in fields[0] and "localhost" in fields[1:]:
            names = [name for name in fields[1:] if name != "localhost"]
            if not names:
                continue
            line = " ".join([fields[0], *names])
        kept.append(line)
    return "\n".join(kept) + "\n"


# The host's launcher that lets a command signal only what it starts, its switch to turn that off
# (schnau/fleet, services/t3/own-processes), and the only copy an environment sees.
OWN_PROCESSES = Path("/run/current-system/sw/bin/own-processes")
OWN_PROCESSES_OFF = Path("/run/own-processes.off")


def launch(record, cwd, command, *, project=None, antigravity=None, agy_helper=False, agy_resume=None,
           own_processes=False):
    runtime = sys.modules[__name__]
    project_files.ensure(runtime, record)
    project_files.isolate_devenv_cwd(runtime, record, cwd)
    state = project_state(record)
    host_home = Path(record["home"])
    workspace = record.get("workspace")
    # A thread environment's home is the host's, with the thread's writes in this layer. A separate
    # project's home is this directory alone.
    private_home = home_layer.upper(runtime, record) if workspace else state / "home"
    private_home.mkdir(parents=True, exist_ok=True)
    ensure_bridge(record)
    project_environment = projects.activation(runtime, record, cwd)
    visible_root = workspaces.visible_root(record)
    minimal = workspace and workspace["profile"] == "minimal"
    network = workspaces.ensure_network(runtime, record) if workspace else []
    runtime_directory = "/tmp/runtime"
    namespace_fds = []
    # Every --setenv goes to bwrap through argument_fd: a command line is world-readable.
    environment = []
    world = record.get("world")
    if workspace:
        namespace = workspaces.ensure_process_namespace(runtime, record)
        runtime_directory = namespace["runtime"]
        if world:
            world_binds, world_socket = worlds.register(runtime, record, namespace)
        namespace_fds = [os.open(f"/proc/{namespace['pid']}/ns/user", os.O_RDONLY)]
    args = [
        "bwrap",
        *(["--clearenv", "--userns", str(namespace_fds[0])] if workspace else ["--unshare-pid"]),
        "--unshare-uts",
        "--unshare-ipc",
        "--die-with-parent",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--dir",
        "/tmp/runtime",
    ]
    if workspace:
        for key, value in os.environ.items():
            if key in {
                "TERM",
                "LANG",
                "LC_ALL",
                "USER",
                "LOGNAME",
                "SSH_AUTH_SOCK",
                "SSL_CERT_FILE",
                "NIX_SSL_CERT_FILE",
                "PORT",
                "HOST",
                "AGENT_SERVICE_URL",
                "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS",
                "AGENT_EXEC_REAL_BASH",
                "AGENT_EXEC_ENVIRONMENT",
                "AGENT_EXEC_SETUP_TIMEOUT",
            } or key.startswith(("T3CODE_", "T3_", "CODEX_", "OPENAI_", "ANTHROPIC_", "CLAUDE_CODE_")):
                environment += ["--setenv", key, value]
            elif antigravity and (key in ANTIGRAVITY_ENVIRONMENT or key.startswith(("GEMINI_", "AGY_"))):
                environment += ["--setenv", key, value]
            elif project and (key.startswith("PROJECT_") or key == "NOTIFY_SOCKET"):
                environment += ["--setenv", key, value]
    # The OS, its configuration and the Nix store are the host's. A thread environment keeps its
    # own /bin/sh, which activates the project's tools.
    for path in [
        "/nix",
        "/etc",
        "/run/current-system",
        "/run/wrappers",
        "/bin",
        "/usr/bin",
        "/lib",
        "/lib64",
    ]:
        if workspace and path in ("/run/wrappers", "/bin"):
            continue
        bind(args, path)
    bind(args, "/nix/var/nix/daemon-socket", writable=True)
    if workspace:
        bind(args, home_layer.ensure(runtime, record), host_home, writable=True)
        if minimal:
            for name in [".agents/skills", ".codex/skills", ".codex/plugins"]:
                home_layer.hide(private_home, name)
    else:
        bind(args, private_home, host_home, writable=True)
    if workspace:
        tools = state / "tools"
        tools.mkdir(exist_ok=True)
        bind(args, tools, writable=True)
        bind(args, tools, host_home / ".local/state/agent-environment", writable=True)
        # A world's threads share one pnpm store, so their checkouts clone from the same files.
        tool_project = ("world:" + world["name"]) if world else record.get("projectId") or workspace["sourceRoot"]
        shared_tools = STATE / "tool-environments" / identity(tool_project)
        shared_tools.mkdir(parents=True, exist_ok=True)
        bind(args, shared_tools, writable=True)
        environment += ["--setenv", "AGENT_EXEC_SHARED_TOOL_CACHE", str(shared_tools)]
        if workspace.get("stableRuntimePath"):
            environment += ["--setenv", "AGENT_EXEC_SHARED_DEVENV_CACHE", str(shared_tools / "devenv-eval")]
        if workspace.get("sharedPackageStore"):
            # Share downloaded packages within one project, never node_modules.
            # Older workspaces retain their original store location.
            package_store = shared_tools / "pnpm-store"
            package_store.mkdir(exist_ok=True)
            for prefix in ["pnpm_config_", "npm_config_"]:
                environment += ["--setenv", prefix + "store_dir", str(package_store)]
                # Avoid hardlinks: dependency edits must not mutate shared content.
                environment += ["--setenv", prefix + "package_import_method", "clone-or-copy"]
            # Without it, each new thread downloads every package's registry metadata for pnpm's
            # supply-chain check before its first command gets tools.
            metadata = shared_tools / "pnpm-cache"
            metadata.mkdir(exist_ok=True)
            bind(args, metadata, host_home / ".cache/pnpm", writable=True)
    for name in ["tmp/runtime", "attachments"]:
        (state / name).mkdir(parents=True, exist_ok=True)
    bind(args, state / "tmp", "/tmp", writable=True)
    bind(args, state / "tmp", writable=True)
    if workspace and workspace.get("stableRuntimePath"):
        # Keep generation-specific sockets private without baking a random path
        # into devenv's shell derivation. Existing workspaces retain their paths.
        bind(args, state / "tmp" / runtime_directory.removeprefix("/tmp/"),
             "/tmp/runtime", writable=True)
        runtime_directory = "/tmp/runtime"
    if workspace:
        # The user's service manager, so a command can start in a scope of its own and agents can
        # see their units. Its runtime directory stays this thread's. systemd-run reaches the manager
        # only through systemd/private, which a reexec of the manager (every NixOS switch) replaces,
        # so bind its directory: a bind of the socket file would keep the dead socket.
        host_runtime = Path(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}")
        bind(args, host_runtime / "systemd", runtime_directory + "/systemd")
        bind(args, host_runtime / "bus", runtime_directory + "/bus", writable=True)
    bind(
        args,
        state / "attachments",
        host_home / ".local/state/agent-bitwarden/attachments",
        writable=True,
    )
    if world:
        args += worlds.bind_arguments(world_binds, world.get("mounts", []))
        if world.get("repo"):
            # T3 runs git on the host in this repo with the host's keys, so the thread may not
            # change its hooks, config or filters.
            args += ["--ro-bind", str(Path(record["root"]) / ".git"), str(Path(world["path"]) / ".git")]
    elif workspace:
        bind(args, record["root"], visible_root, writable=True)
    else:
        bind(args, record["root"], writable=True)
    bind(args, SHARE, writable=True)
    bind(args, state / "bridge", "/run/agent-exec", writable=True)
    projects.mounts(runtime, record, args)
    if project:
        bind(args, project["checkout"], "/tmp/project-devenv", writable=True)
        bind(args, Path(project["paths"]["cache"]) / "devenv", "/tmp/project-devenv/.devenv", writable=True)
        bind(args, Path(project["paths"]["runtime"]) / "devenv", "/tmp/devenv-runtime", writable=True)
        notify = os.environ.get("NOTIFY_SOCKET")
        if notify and not notify.startswith("@"):
            bind(args, notify, writable=True)
        environment += ["--setenv", "PROJECT_WORKSPACE_ENTERED", "1"]
    # Claude's managed apiKeyHelper reads it on hosts that use the fleet's key pool.
    bind(args, "/run/secrets/pool-client-key")
    if not workspace:
        bind(args, host_home / ".cache/ms-playwright")
        bind(args, host_home / ".nix-profile")
        bind(args, host_home / ".local/state/nix/profiles")
        # Preserve global instructions and installed capabilities, but not session history or memories.
        for name in [
            ".agents/skills",
            ".codex/skills",
            ".codex/plugins",
            ".codex/AGENTS.md",
            ".claude/skills",
            ".claude/plugins",
            ".config/git",
            ".ssh",
            ".gitconfig",
        ]:
            bind(args, host_home / name)
        # jj stores writable per-repository trust/config metadata next to user
        # settings. Keep that state private, while sharing familiar user settings.
        jj_home = host_home / ".config/jj"
        (private_home / ".config/jj").mkdir(parents=True, exist_ok=True)
        if jj_home.is_dir():
            for entry in jj_home.iterdir():
                if entry.name not in {"repos", "workspaces"}:
                    bind(args, entry)
    provider_home = Path(os.environ.get("CODEX_HOME", str(host_home / ".codex")))
    if workspace and provider_home.is_relative_to(host_home):
        # The thread's Codex state lives in its home layer, over the host's.
        codex_instructions = private_home / provider_home.relative_to(host_home) / "AGENTS.md"
        codex_instructions.parent.mkdir(parents=True, exist_ok=True)
    else:
        private_codex = state / "codex" / identity(provider_home)
        private_codex.mkdir(parents=True, exist_ok=True)
        bind(args, private_codex, provider_home, writable=True)
        for name in ["config.toml", "skills", "plugins"]:
            if workspace and name == "config.toml":
                workspaces.provider_config(provider_home / name, private_codex / name)
                continue
            if minimal and name in ["skills", "plugins"]:
                continue
            bind(args, provider_home / name)
        codex_instructions = private_codex / "AGENTS.md"
    instructions = provider_home / "AGENTS.md"
    if minimal:
        original = (state / "profile/codex.md").read_text() if (state / "profile/codex.md").exists() else ""
    else:
        original = instructions.read_text() if instructions.exists() else ""
    write_text(
        codex_instructions,
        original + "\n\n# Thread environment\n"
        + (world_instructions(world) if world else "")
        + (environment_instructions(record) if workspace else
           "You are in a separate filesystem environment for a fresh project. Other repositories are not mounted. ")
        + "Network and the tools selected for this environment are available. Use agent-service for project previews; "
        'it runs services in this same environment. For infrastructure or tooling problems, start a T3 thread in the infra project '
        "with the problem and evidence, then watch that thread so its answer wakes you. "
        "Account commands (gog, himalaya, bw-personal, bw-work, slackcli, gh, gt, tea) run through the host bridge with native authentication and standard input/output. Use project paths or /tmp for file exchange. "
        "agent-browser is a fresh project browser. For existing account logins or passkeys, use agent-browser-personal or agent-browser-buildlinx explicitly; bitwarden-browser-ui-personal and bitwarden-browser-ui-work control their Bitwarden passkey popups. "
        "play-console-browser drives the persistent Google Play Console browser signed in to the Urbs developer account; use it for console-only steps such as creating apps. "
        "asc (App Store Connect) and gplay (Google Play Console) run through the bridge with the Urbs UG store credentials; the app-stores skill covers them. "
        "Project tools come from the nearest devenv.nix, or flake.nix when there is none; every command activates it for the directory the command starts in, so start commands there instead of changing into it within one. To add project tools, write devenv.nix and commit the devenv.lock it creates; do not hard-code /nix/store paths. The first activation can take a few minutes.\n"
        "Published URLs require the Tailnet route; use agent-service verify NAME to check a preview from the host.\n",
    )
    claude_instructions = host_home / ".claude/CLAUDE.md"
    if minimal and (state / "profile/claude.md").exists():
        claude_instructions = state / "profile/claude.md"
    private_claude = private_home / ".claude"
    private_claude.mkdir(exist_ok=True)
    write_text(
        private_claude / "CLAUDE.md",
        (claude_instructions.read_text() if claude_instructions.exists() else "")
        + "\n\n# Thread environment\n"
        + (world_instructions(world) + "\n" if world else "")
        + (environment_instructions(record) + "\n" if workspace else "Other project directories are not mounted.\n")
        + "Use agent-service for project previews. For infrastructure or tooling problems, start a T3 thread in the infra project with the problem and evidence, then watch that thread so its answer wakes you. "
        + "Use agent-service verify NAME to check a published preview from the host.\n"
        + "Project tools come from the nearest devenv.nix, or flake.nix when there is none; every command activates it for the directory the command starts in, so start commands there instead of changing into it within one. To add project tools, write devenv.nix and commit the devenv.lock it creates; do not hard-code /nix/store paths. The first activation can take a few minutes.\n"
        + "Account tools use native host authentication through the bridge. Use project paths or /tmp for file exchange. agent-browser starts a project browser; agent-browser-personal and agent-browser-buildlinx explicitly use existing account contexts, with bitwarden-browser-ui-personal and bitwarden-browser-ui-work for their passkey popups. play-console-browser drives the persistent Google Play Console browser signed in to the Urbs developer account. asc (App Store Connect) and gplay (Google Play Console) use the Urbs UG store credentials; the app-stores skill covers them.\n",
    )
    # Codex 0.153.4 FileAuthStorage saves in place. Share the native auth inode,
    # not a copied refresh token. Account login/logout belongs to outside help.
    bind(args, provider_home / "auth.json", writable=True)
    # Claude may atomically replace credentials. Keep its config directory shared,
    # masking runtime entries with private storage so native refresh remains native.
    claude_home = host_home / ".claude"
    if claude_home.exists():
        bind(args, claude_home, writable=True)
        shared = {
            ".credentials.json",
            "settings.json",
            "settings.local.json",
            "skills",
            "plugins",
            "CLAUDE.md",
        }
        if minimal:
            shared -= {"skills", "plugins"}
        runtime_dirs = {
            "projects",
            "debug",
            "session-env",
            "tasks",
            "todos",
            "cache",
            "telemetry",
            "shell-snapshots",
            "plans",
        }
        names = (
            {entry.name for entry in claude_home.iterdir()}
            | runtime_dirs
            | {"history.jsonl"}
        )
        for name in sorted(names - shared):
            private = private_claude / name
            if not private.exists():
                if name in runtime_dirs or (claude_home / name).is_dir():
                    private.mkdir(parents=True, exist_ok=True)
                else:
                    private.touch(mode=0o600)
            destination = claude_home / name
            bind(
                args,
                private,
                destination.resolve() if destination.is_symlink() else destination,
                writable=True,
            )
        # Home Manager installs this as a Nix-store symlink. Mount over its
        # resolved destination inside the namespace, not over the host symlink.
        bind(args, private_claude / "CLAUDE.md", (claude_home / "CLAUDE.md").resolve())
    passed_fds = []
    if antigravity:
        if not workspace:
            executable = Path(command[0])
            if executable.is_relative_to(host_home) and executable.is_file():
                bind(args, executable)
            for name in [
                "AGENTS.md",
                "GEMINI.md",
                "config/mcp_config.json",
                "config/skills.json",
                "config/rules",
                "config/skills",
                "antigravity-cli/skills",
            ]:
                bind(args, host_home / ".gemini" / name)
        bind_antigravity(args, antigravity, passed_fds, identity(record["root"]),
                         helper=agy_helper, resume=agy_resume)
    if not workspace:
        # Non-credential account preferences and settings can remain private.
        for source, destination in [
            (host_home / ".claude.json", private_home / ".claude.json"),
            (host_home / ".claude/settings.json", private_home / ".claude/settings.json"),
        ]:
            if source.exists() and (
                not destination.exists()
                or source.stat().st_mtime > destination.stat().st_mtime
            ):
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, destination)
                destination.chmod(0o600)
    if minimal:
        jj_config = private_home / ".config/jj/config.toml"
        if not jj_config.exists():
            jj_config.parent.mkdir(parents=True, exist_ok=True)
            values = {
                key: run(
                    ["jj", "config", "get", "user." + key], capture_output=True
                ).stdout.strip()
                for key in ["name", "email"]
            }
            write_text(
                jj_config,
                "[user]\n"
                + "\n".join(
                    key + " = " + json.dumps(value) for key, value in values.items()
                )
                + "\n",
            )
    t3_home = Path(os.environ.get("T3CODE_HOME", str(host_home / ".t3")))
    if not workspace:
        bind(args, t3_home / "userdata/attachments")

    bin_dir = state / "bin"
    bin_dir.mkdir(exist_ok=True)
    for name, method in [
        ("agent-service", "service"),
        *((name, "capability " + name) for name in capabilities.COMMANDS),
    ]:
        script = bin_dir / name
        script.write_text(
            "#!" + os.environ["AGENT_EXEC_REAL_BASH"] + "\nexec "
            + shlex.quote(LAUNCHER)
            + (" " if method.startswith("capability ") else " request ")
            + method
            + ' "$@"\n'
        )
        script.chmod(0o755)
    bind(args, bin_dir, "/run/agent-exec-bin")
    # T3's device_open advertises its host CLI path verbatim. Serve the
    # capability wrapper there; the host side validates --config itself.
    # A file in the private home reaches already-running sandboxes too, whose
    # mount namespace predates this launch; a bind only reaches new ones.
    device = home_layer.device_wrapper(record)
    if device.is_relative_to(host_home):
        target = private_home / device.relative_to(host_home)
        target.parent.mkdir(parents=True, exist_ok=True)
        write_text(target, (bin_dir / "agent-device").read_text())
        target.chmod(0o755)
    else:
        bind(args, bin_dir / "agent-device", device)
    if workspace:
        # These commands run inside the environment without the host's PATH.
        # residential-egress is no bridge capability: on the host, the command
        # it wraps would run there too.
        # Relink on every launch because garbage collection deletes older store paths.
        for name in ["codex", "claude", "jj-pull", "jj-push", "residential-egress"]:
            binary = shutil.which(name)
            if binary:
                write_symlink(bin_dir / name, Path(binary).resolve())
        # Retained workspaces keep their old baseline profile; use the CLI
        # matching this launcher's adapter for explicit devenv commands too.
        devenv = bin_dir / "devenv"
        devenv.write_text(
            "#!" + os.environ["AGENT_EXEC_REAL_BASH"] + "\nexec "
            + shlex.quote(os.environ["AGENT_EXEC_DEVENV"]) + ' "$@"\n'
        )
        devenv.chmod(0o755)
        # Nix comes from this launcher's baseline too: before 10 Dec, a baseline's nix refused
        # repos that its own jj gave relative worktrees (extensions.relativeworktrees).
        for binary in (Path(os.environ["AGENT_EXEC_BASE_PROFILE"]) / "bin").glob("nix*"):
            write_symlink(bin_dir / binary.name, binary)
        for name in ["bash", "sh"]:
            # Environments started before this launcher see this script through their live
            # /run/agent-exec-bin, and an older launcher rewrites it in place after a rollback.
            script = bin_dir / name
            script.write_text(
                "#!"
                + os.environ["AGENT_EXEC_REAL_BASH"]
                + "\nexec "
                + shlex.quote(LAUNCHER)
                + " activate -- "
                + name
                + ' "$@"\n'
            )
            script.chmod(0o755)
            # This environment runs the compiled wrapper from the store instead, which nothing
            # rewrites: tools that follow a `#!/bin/sh` line, such as Vite+'s file tracking,
            # require the interpreter to be a binary.
            for target in ["/bin/" + name, "/run/agent-exec-bin/" + name]:
                bind(args, Path(os.environ["AGENT_EXEC_SHELLS"]) / name, target)
        write_text(state / "claude-env.sh", CLAUDE_ENV)
        bind(args, state / "claude-env.sh", "/run/agent-exec/claude-env.sh")
        environment += ["--setenv", "CLAUDE_ENV_FILE", "/run/agent-exec/claude-env.sh"]
        write_text(state / "resolv.conf", resolver_config())
        bind(args, state / "resolv.conf", Path("/etc/resolv.conf").resolve())
        write_text(state / "hosts", hosts_file())
        bind(args, state / "hosts", Path("/etc/hosts").resolve())
    for name in [".bash_profile", ".zprofile", ".zshrc"]:
        startup = private_home / name
        update_shell_startup(startup)
    # Local Git keeps normal settings and signing keys. Its pinned GitHub helper
    # must go through the account bridge instead of a credential-less host binary.
    config_count = int(os.environ.get("GIT_CONFIG_COUNT", "0"))
    for key, value in [
        ("credential.https://github.com.helper", ""),
        ("credential.https://github.com.helper", "!gh auth git-credential"),
        ("credential.https://gist.github.com.helper", ""),
        ("credential.https://gist.github.com.helper", "!gh auth git-credential"),
    ]:
        environment += [
            "--setenv",
            f"GIT_CONFIG_KEY_{config_count}",
            key,
            "--setenv",
            f"GIT_CONFIG_VALUE_{config_count}",
            value,
        ]
        config_count += 1
    environment += ["--setenv", "GIT_CONFIG_COUNT", str(config_count)]
    ssh_socket = os.environ.get("SSH_AUTH_SOCK")
    bind_ssh_configs(args, state, host_home)
    if ssh_socket and Path(ssh_socket).exists():
        bind(args, ssh_socket, writable=True)
    path = "/run/agent-exec-bin:" + os.environ["PATH"]
    if workspace:
        host_path = [*user_paths(host_home), *os.environ["PATH"].split(":")]
        path = ":".join(dict.fromkeys(["/run/agent-exec-bin", workspace["baseProfile"] + "/bin", *host_path]))
        if project_environment:
            context_bin = str(Path(project["executable"]).parent) if project else project_environment["PROJECT_CONTEXT_BIN"]
            path = context_bin + ":" + path
            for key, value in project_environment.items():
                environment += ["--setenv", key, value]
        if project:
            for key, value in {
                "PROJECT_RUNTIME_FILE": project["paths"]["runtime"] + "/runtime.json",
                "PROJECT_SECRETS_DIR": project["paths"]["runtime"] + "/workspace-secrets",
            }.items():
                environment += ["--setenv", key, value]
        environment += [
            "--setenv",
            "AGENT_EXEC_BASE_PATH",
            path,
            "--setenv",
            "AGENT_EXEC_TOOL_CACHE",
            str(state / "tools"),
            "--setenv",
            "AGENT_EXEC_REAL_BASH",
            os.environ["AGENT_EXEC_REAL_BASH"],
        ]
        relative = Path(cwd).resolve().relative_to(record["root"])
        cwd = str(Path(visible_root) / relative)
        command = list(command)
        if Path(command[0]).is_absolute() and Path(command[0]).exists():
            command[0] = str(Path(command[0]).resolve())
        command = [
            visible_root + arg[len(record["root"]) :]
            if arg == record["root"] or arg.startswith(record["root"] + "/")
            else arg
            for arg in command
        ]
        # An environment without a workspace has a PID namespace of its own.
        if own_processes and OWN_PROCESSES.exists() and not OWN_PROCESSES_OFF.exists():
            command = [str(OWN_PROCESSES), *command]
        if not project:
            command = [LAUNCHER, "activate", "--", *command]
        if world:
            command = [LAUNCHER, "world-sync", "--", *command]
            environment += ["--setenv", "AGENT_EXEC_WORLD_SOCKET", world_socket]
    environment += [
        "--setenv",
        "AGENT_EXEC_WORKSPACE_LAYOUT",
        workspace.get("layout", "") if workspace else "",
        "--setenv",
        "HOME",
        str(host_home),
        "--setenv",
        "CODEX_HOME",
        str(provider_home),
        "--setenv",
        "PATH",
        path,
        "--setenv",
        "AGENT_EXEC_ROOT",
        visible_root,
        "--setenv",
        "AGENT_EXEC_HOST_ROOT",
        record["root"],
        "--setenv",
        "TMPDIR",
        "/tmp" if workspace and workspace.get("stableRuntimePath") else str(state / "tmp"),
        "--setenv",
        "AGENT_EXEC_INSIDE",
        "1",
        "--setenv",
        "XDG_RUNTIME_DIR",
        runtime_directory,
    ]
    environment_fd = argument_fd(environment)
    args += [
        "--args",
        str(environment_fd),
        "--unsetenv",
        "DBUS_SESSION_BUS_ADDRESS",
        "--chdir",
        str(cwd) if workspace else str(Path(cwd).resolve()),
        "--",
        *command,
    ]
    args = [*network, *args]
    if project and os.environ.get("PROJECT_EXECUTION_ACTION") == "manager":
        # Project's service already belongs to the workspace slice. Its native
        # readiness notification must come from that service's own cgroup.
        return workspaces.run_scope(args, None, [*namespace_fds, environment_fd, *passed_fds])
    if workspace and in_slice(thread_slice(record)):
        # T3 started this launch in a scope of the thread's slice already, such as its provider's.
        for fd in [*namespace_fds, environment_fd, *passed_fds]:
            os.set_inheritable(fd, True)
        os.execvp(args[0], args)
    if workspace:
        scope = "agent-command-" + uuid.uuid4().hex + ".scope"
        args = [
            "systemd-run",
            "--user",
            "--scope",
            "--quiet",
            "--expand-environment=no",
            "--unit=" + scope,
            "--property=TimeoutStopSec=10",
            "--slice=" + thread_slice(record),
            *(
                ["--property=BindsTo=" + os.environ["AGENT_SERVICE_UNIT"],
                 "--property=After=" + os.environ["AGENT_SERVICE_UNIT"]]
                if os.environ.get("AGENT_SERVICE_UNIT") else []
            ),
            *args,
        ]
        return workspaces.run_scope(args, scope, [*namespace_fds, environment_fd, *passed_fds])
    for fd in [environment_fd, *passed_fds]:
        os.set_inheritable(fd, True)
    os.execvp(args[0], args)


def service_command(record, argv):
    if len(argv) < 2:
        raise ValueError(
            "Use agent-service <run|stop|status|logs|inspect|verify|publish|unpublish|url|wait> <name>"
        )
    operation, name, *rest = argv
    if operation not in {
        "run",
        "stop",
        "restart",
        "status",
        "logs",
        "inspect",
        "verify",
        "publish",
        "unpublish",
        "url",
        "wait",
        "latest-url",
    }:
        raise ValueError(
            "This operation needs outside help; start a T3 thread in the infra project and watch it"
        )
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,48}", name):
        raise ValueError("Use a short project-local service name")
    name = service_prefix(record) + name
    if "--follow" in rest:
        raise ValueError("Use finite log reads through the project bridge")
    if operation == "run":
        split = rest.index("--")
        options, command = rest[:split], rest[split + 1 :]
        if not command:
            raise ValueError("Missing service command")
        cwd = record["root"]
        if "--cwd" in options:
            index = options.index("--cwd")
            cwd = (
                str(
                    workspaces.host_path(
                        sys.modules[__name__], record, options[index + 1]
                    ).resolve()
                )
                if record.get("workspace")
                else str(Path(options[index + 1]).resolve())
            )
            if not Path(cwd).is_relative_to(record["root"]):
                raise ValueError("Service cwd must be inside this project")
            options[index + 1] = cwd
        else:
            options += ["--cwd", cwd]
        rest = [*options, "--", LAUNCHER, "exec", "--cwd", cwd, "--", *command]
        if record.get("workspace"):
            if "--port" not in options:
                options += ["--port", "auto"]
            port_index = options.index("--port") + 1
            guest_port = (
                3000 if options[port_index] == "auto" else int(options[port_index])
            )
            if not 1 <= guest_port <= 65535:
                raise ValueError("Invalid service port")
            options[port_index] = "auto"
            rest = [
                *options,
                "--",
                LAUNCHER,
                "workspace-service",
                "--cwd",
                cwd,
                "--port",
                str(guest_port),
                "--",
                *command,
            ]
    return ["agent-service", operation, name, *rest]


def service_prefix(record):
    return "px-" + identity(record["root"])[:10] + "-"


def service_files(record):
    """The agent-service metadata of the environment's services."""
    directory = Path(record["home"]) / ".local/state/agent-service/services"
    return sorted(directory.glob(service_prefix(record) + "*.json"))


def service_metadata(record, name):
    file = Path(record["home"]) / ".local/state/agent-service/services" / (name + ".json")
    return json.loads(file.read_text()) if file.exists() else {}


def service_guest_port(metadata):
    command = metadata.get("command", [])
    if len(command) > 1 and command[1] == "workspace-service":
        return int(command[command.index("--port") + 1])
    return metadata.get("port")


def service_output(record, argv, metadata, output):
    """Present the service using the caller's filesystem and network namespace."""
    if not record.get("workspace") or argv[0] in {"logs", "url", "latest-url"}:
        return output
    output = output.replace(record["root"], workspaces.visible_root(record))
    host_port, guest_port = metadata.get("port"), service_guest_port(metadata)
    if host_port is not None and guest_port is not None:
        output = output.replace(f"127.0.0.1:{host_port}", f"127.0.0.1:{guest_port}")
        output = re.sub(rf"(port(?: listening)?:?\s+){host_port}\b", rf"\g<1>{guest_port}", output)
    if argv[0] in {"run", "inspect", "verify"}:
        output += "Use the port above inside this workspace. Published URLs are Tailnet-only; agent-service verify checks them from the host.\n"
    return output


def host_request(record, request):
    method, argv = request["method"], request["args"]
    if not isinstance(argv, list) or not all(isinstance(arg, str) for arg in argv):
        raise ValueError("Arguments must be strings")
    if method == "environment-root":
        if len(argv) != 1:
            raise ValueError("Expected one workspace environment root")
        relative = Path(argv[0]).relative_to(workspaces.visible_root(record))
        directory = (Path(record["root"]) / relative).resolve()
        if not directory.is_relative_to(Path(record["root"])):
            raise ValueError("Environment root must stay inside the workspace")
        project_files.isolate_devenv_cwd(sys.modules[__name__], record, directory)
        return {"code": 0, "stdout": "", "stderr": ""}
    env = dict(os.environ)
    if method == "service" and argv in ([], ["--help"], ["-h"], ["help"]):
        return {
            "code": 0,
            "stdout": (
                "Project-local services\n\n"
                "  agent-service list\n"
                "  agent-service run NAME --port PORT --publish --ttl 4h -- COMMAND...\n"
                "  agent-service <status|logs|inspect|verify|url|latest-url|wait> NAME\n"
                "  agent-service <stop|restart|publish|unpublish> NAME\n\n"
                "Names are scoped to this project. run also accepts --cwd DIR and --wait-http PATH.\n"
                "In independent workspaces, PORT is the internal port; listen on 0.0.0.0.\n"
                "Published URLs are Tailnet-only. Use verify NAME for a host-side service check.\n"
                "Use finite log reads; --follow is unavailable through this bridge.\n"
            ),
            "stderr": "",
        }
    if method == "service" and argv == ["list"]:
        services = []
        for file in service_files(record):
            metadata = json.loads(file.read_text())
            services.append(
                {
                    "name": file.stem.removeprefix(service_prefix(record)),
                    **{
                        key: metadata.get(key)
                        for key in ["published", "hostName"]
                    },
                    "port": service_guest_port(metadata),
                }
            )
        return {
            "code": 0,
            "stdout": json.dumps({"services": services}) + "\n",
            "stderr": "",
        }
    if method != "service":
        raise ValueError("Unknown bridge method")
    command = service_command(record, argv)
    result = subprocess.run(
        command,
        cwd=record["root"],
        env=env,
        text=True,
        capture_output=True,
        timeout=180,
    )
    output = result.stdout
    for operation in ["logs", "publish", "inspect", "verify", "stop"]:
        output = output.replace(f"agent-service {operation} {command[2]}", f"agent-service {operation} {argv[1]}")
    output = service_output(record, argv, service_metadata(record, command[2]), output)
    return {"code": result.returncode, "stdout": output, "stderr": result.stderr}


def bridge(record):
    state = project_state(record)
    capability_server = capabilities.start_server(
        sys.modules[__name__],
        state / "bridge/capabilities",
        record,
        state,
        SHARE,
    )

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            try:
                request = json.loads(self.rfile.readline(1024 * 1024))
                response = host_request(record, request)
            except Exception as error:
                response = {"code": 1, "stdout": "", "stderr": str(error) + "\n"}
            self.wfile.write(json.dumps(response).encode() + b"\n")

    path = project_state(record) / "bridge" / "socket"
    path.unlink(missing_ok=True)
    with socketserver.ThreadingUnixStreamServer(str(path), Handler) as server:
        path.chmod(0o600)
        if os.environ.get("NOTIFY_SOCKET"):
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notify:
                address = os.environ["NOTIFY_SOCKET"]
                notify.connect(
                    "\0" + address[1:] if address.startswith("@") else address
                )
                notify.sendall(b"READY=1")
        try:
            server.serve_forever()
        finally:
            capability_server.shutdown()
            capability_server.server_close()


def retire(record):
    """Stops everything the environment runs, and keeps its files, state and registration."""
    projects.retire(sys.modules[__name__], record)
    for file in service_files(record):
        # Its stdout would land in this command's JSON answer.
        run(["agent-service", "unpublish", file.stem], stdout=sys.stderr)
        stop_unit("agent-service-" + file.stem + ".service")
    stop_unit("agent-exec-" + identity(record["root"]))
    if record.get("workspace"):
        stop_unit(thread_slice(record))
        # Where launches before the thread slice ran.
        stop_unit("agent-env-" + identity(record["root"]) + ".slice")


def world_record(root):
    record = lookup(root)
    if not record or not record.get("world") or record["root"] != str(Path(root).resolve()):
        raise ValueError("No thread world registered here")
    return record


def request(method, argv):
    with socket.socket(socket.AF_UNIX) as client:
        client.connect("/run/agent-exec/socket")
        client.sendall(
            json.dumps(
                {
                    "method": method,
                    "args": argv,
                }
            ).encode()
            + b"\n"
        )
        response = json.loads(client.makefile().readline())
    sys.stdout.write(response["stdout"])
    sys.stderr.write(response["stderr"])
    return response["code"]


def main():
    os.umask(0o077)
    if len(sys.argv) > 2 and sys.argv[1] == "activate":
        command = sys.argv[2:]
        return workspaces.activate(command[1:] if command[:1] == ["--"] else command)
    if len(sys.argv) > 2 and sys.argv[1] == "world-sync":
        command = sys.argv[2:]
        return worlds.sync_and_exec(command[1:] if command[:1] == ["--"] else command)
    if len(sys.argv) > 2 and sys.argv[1] == "capability":
        return capabilities.call(sys.argv[2], sys.argv[3:])
    if len(sys.argv) > 2 and sys.argv[1] == "request":
        return request(sys.argv[2], sys.argv[3:])
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--own-processes", action="store_true",
                        help="exec: let the command signal only what it starts, where the host has own-processes")
    sub = parser.add_subparsers(dest="operation", required=True)
    world = sub.add_parser("world", help="Create a thread world served by the worldfs daemon")
    world.add_argument("root")
    world.add_argument("--thread", required=True, help="T3's thread key; the worldfs thread id")
    world.add_argument("--world", required=True)
    world.add_argument("--path", required=True, help="Where the thread sees the world")
    world.add_argument("--layout", help='worldfs layout, a JSON array of {"prefix", "dir"}')
    world.add_argument("--profile", choices=["minimal", "familiar"], default="familiar")
    world.add_argument("--project-id", help="Owning T3 project")
    world.add_argument("--repo", help="The world repo to clone as the thread world's root; its world.json gives the layout")
    world.add_argument("--mount", action="append", default=[], help="A host path every launch reads at the same path, read-only")
    notes = sub.add_parser("world-notes", help="Commit, merge and push a thread world's notes")
    notes.add_argument("root")
    capsule_export = sub.add_parser("capsule-export", help="Stop a thread world and pack it into a capsule, to move or shelve it")
    capsule_export.add_argument("root")
    capsule_export.add_argument("--out", required=True, help="The capsule directory")
    world_stop = sub.add_parser("world-stop", help="Stop everything a thread world runs, keep its files, and print what ran")
    world_stop.add_argument("root")
    capsule_hold = sub.add_parser("capsule-hold", help="Have worldfs hold a thread world before T3 stops it for a capsule")
    capsule_hold.add_argument("root")
    capsule_release = sub.add_parser("capsule-release", help="Let a thread world whose capsule went nowhere run here again")
    capsule_release.add_argument("root")
    capsule_import = sub.add_parser("capsule-import", help="Unpack a capsule into a thread world at the root it left")
    capsule_import.add_argument("root")
    capsule_import.add_argument("--from", dest="source", required=True, help="The capsule directory")
    capsule_import.add_argument("--project-id", help="This host's T3 project for the world; default: the capsule's")
    network = sub.add_parser("network")
    network.add_argument("--root", required=True)
    home = sub.add_parser("home", help="Serve a thread's home: the host's, with the thread's writes in its own layer")
    home.add_argument("--root", required=True)
    home_changes = sub.add_parser("home-changes", help="List the files a thread wrote, changed or deleted in its home")
    home_changes.add_argument("root")
    home_keep = sub.add_parser("home-keep", help="Copy a thread's own home file or folder to the host's home")
    home_keep.add_argument("root")
    home_keep.add_argument("path", help="Relative to the home")
    environment = sub.add_parser("environment", help="Inspect the workspace execution environment without starting it")
    environment.add_argument("--cwd", required=True)
    project_bind = sub.add_parser("bind-project")
    project_bind.add_argument("--cwd", required=True)
    project_bind.add_argument("--file", required=True)
    project_unbind = sub.add_parser("unbind-project")
    project_unbind.add_argument("--cwd", required=True)
    project_unbind.add_argument("--instance", required=True)
    project_run = sub.add_parser("project-run")
    project_run.add_argument("--cwd", required=True)
    project_run.add_argument("--file", required=True)
    project_run.add_argument("command", nargs=argparse.REMAINDER)
    process_namespace = sub.add_parser("process-namespace")
    process_namespace.add_argument("--root", required=True)
    filesystem = sub.add_parser("filesystem", help="Supervise a registered directory workspace mount")
    filesystem.add_argument("--id", required=True)
    service = sub.add_parser("workspace-service")
    service.add_argument("--cwd", required=True)
    service.add_argument("--port", required=True, type=int)
    service.add_argument("command", nargs=argparse.REMAINDER)
    resolve = sub.add_parser(
        "resolve-path", help="Resolve a namespace file for the host UI"
    )
    resolve.add_argument("--root", required=True)
    resolve.add_argument("path")
    stop = sub.add_parser(
        "retire",
        help="Stop an environment while retaining all repository and private files",
    )
    stop.add_argument("root")
    stop.add_argument("--remove-checkout", action="store_true",
                      help="Also remove the checkout and private state; used after T3's workspace deletion checks")
    stop.add_argument("--moved", action="store_true",
                      help="With --remove-checkout: a capsule carried the thread world away, so its work, "
                           "notes, loose files and home layer go too")
    forget = sub.add_parser(
        "forget-state",
        help="Remove the private state of roots that have no registration, such as a thread world whose threads were deleted",
    )
    forget.add_argument("roots", nargs="+", metavar="root")
    for name in ["auto", "exec"]:
        command = sub.add_parser(name)
        command.add_argument("--cwd", required=True)
        command.add_argument("--environment", choices=["auto", "devenv", "flake", "baseline"],
                             help="Select a tool backend; baseline skips project setup for repairs")
        command.add_argument("--setup-timeout", type=int,
                             help="Seconds over which a devenv setup step must average 1%% of a CPU, "
                                  "and a lock wait may last (default: 900)")
        command.add_argument("--antigravity-profile",
                             help="T3's Antigravity profile for this launch of agy, set up in the environment")
        command.add_argument("--antigravity-project", help="Require the project selected before launch")
        command.add_argument("--antigravity-helper", action="store_true", help="Discard helper sessions on exit")
        command.add_argument("--antigravity-resume", help="Native session T3 is resuming")
        command.add_argument("command", nargs=argparse.REMAINDER)
    server = sub.add_parser("bridge")
    server.add_argument("--root", required=True)
    inspect = sub.add_parser("inspect")
    inspect.add_argument("root")
    args = parser.parse_args()
    runtime = sys.modules[__name__]
    if args.operation == "world":
        print(json.dumps(worlds.create(
            runtime, args.root, thread=args.thread, world=args.world, path=args.path,
            layout=worlds.parse_layout(args.layout), profile=args.profile, project_id=args.project_id,
            repo=args.repo, mounts=args.mount,
        )))
    elif args.operation == "world-notes":
        print(json.dumps(worlds.push_notes(runtime, world_record(args.root))))
    elif args.operation == "capsule-export":
        print(json.dumps(capsules.export(runtime, world_record(args.root), args.out)))
    elif args.operation == "world-stop":
        print(json.dumps({"residue": capsules.stop(runtime, world_record(args.root))}))
    elif args.operation == "capsule-hold":
        print(json.dumps(capsules.hold_world(runtime, world_record(args.root))))
    elif args.operation == "capsule-release":
        print(json.dumps(capsules.release(runtime, world_record(args.root))))
    elif args.operation == "capsule-import":
        print(json.dumps(capsules.import_world(runtime, args.root, args.source, args.project_id)))
    elif args.operation == "forget-state":
        # One root's failure leaves the others to go; stdout has every outcome either way.
        outcomes, failed = {}, False
        for root in args.roots:
            try:
                outcomes[root] = project_files.forget_private_state(runtime, root)
            except (ValueError, OSError, subprocess.SubprocessError) as error:
                outcomes[root], failed = "failed", True
                print(f"agent-exec: {root}: {error}", file=sys.stderr)
        print(json.dumps(outcomes))
        return 1 if failed else 0
    elif args.operation == "filesystem":
        if not re.fullmatch(r"[0-9a-f]{20}", args.id):
            raise ValueError("Invalid workspace filesystem id")
        record = json.loads((STATE / "projects" / (args.id + ".json")).read_text())
        if identity(record["root"]) != args.id:
            raise ValueError("Invalid workspace filesystem registration")
        project_files.serve(runtime, record)
    elif args.operation == "environment":
        print(json.dumps(projects.environment(runtime, args.cwd)))
    elif args.operation in ["bind-project", "unbind-project", "project-run"]:
        record = lookup(args.cwd)
        if not record or not record.get("workspace"):
            raise ValueError("Project execution requires a registered workspace")
        if args.operation == "bind-project":
            projects.bind(runtime, record, args.file)
        elif args.operation == "unbind-project":
            projects.unbind(runtime, record, args.instance)
        else:
            command = args.command[1:] if args.command[:1] == ["--"] else args.command
            return projects.run(runtime, record, args.file, command)
    elif args.operation in ["home", "home-changes", "home-keep"]:
        root = str(Path(args.root).resolve())
        record = lookup(root)
        if args.operation != "home" and (not record or record["root"] != root):
            # A torn-down thread world keeps its layer for a thread that resumes.
            record = {"root": root, "home": str(Path.home())}
        elif not record or not record.get("workspace") or record["root"] != root:
            raise ValueError("No thread environment registered here")
        if args.operation == "home":
            home_layer.serve(runtime, record)
        elif args.operation == "home-changes":
            print(json.dumps(home_layer.changes(runtime, record)))
        else:
            print(json.dumps(home_layer.keep_on_host(runtime, record, args.path)))
    elif args.operation in ["network", "process-namespace", "resolve-path", "retire", "workspace-service"]:
        record = lookup(
            args.cwd if args.operation == "workspace-service" else args.root
        )
        if not record:
            raise ValueError("No separate environment registered here")
        if args.operation == "network":
            workspaces.network(runtime, record)
        elif args.operation == "process-namespace":
            workspaces.process_namespace(runtime, record)
        elif args.operation == "workspace-service":
            command = args.command[1:] if args.command[:1] == ["--"] else args.command
            return workspaces.service(runtime, record, args.cwd, args.port, command)
        elif args.operation == "resolve-path":
            print(workspaces.host_path(runtime, record, args.path))
        else:
            if args.remove_checkout and Path(args.root).resolve() != Path(record["root"]):
                raise ValueError("Remove the workspace root, not a directory inside it")
            if args.moved and not (args.remove_checkout and record.get("world")):
                raise ValueError("--moved removes a thread world a capsule carried away; use it with --remove-checkout")
            retire(record)
            if args.remove_checkout and record.get("world"):
                worlds.teardown(runtime, record, moved=args.moved)
                if args.moved:
                    project_files.forget_private_state(runtime, record["root"])
            elif args.remove_checkout:
                project_files.remove_checkout(runtime, record)
            print(json.dumps({"root": record["root"], "retained": not args.remove_checkout}))
    elif args.operation in ["inspect", "bridge"]:
        record = lookup(args.root)
        if not record:
            raise ValueError("No separate environment registered here")
        if args.operation == "inspect":
            print(json.dumps(record))
        else:
            bridge(record)
    else:
        if args.environment:
            os.environ["AGENT_EXEC_ENVIRONMENT"] = args.environment
        if args.setup_timeout is not None:
            if args.setup_timeout <= 0:
                parser.error("--setup-timeout must be a positive number of seconds")
            os.environ["AGENT_EXEC_SETUP_TIMEOUT"] = str(args.setup_timeout)
        command = args.command[1:] if args.command[:1] == ["--"] else args.command
        if not command:
            raise ValueError("Missing command")
        record = lookup(args.cwd)
        if record and not os.environ.get("AGENT_EXEC_INSIDE"):
            antigravity = args.antigravity_profile and antigravity_profile(args.antigravity_profile)
            if args.antigravity_project and args.antigravity_project != identity(record["root"]):
                raise ValueError("Antigravity project changed before launch")
            return launch(record, args.cwd, command, antigravity=antigravity,
                          agy_helper=args.antigravity_helper, agy_resume=args.antigravity_resume,
                          own_processes=args.own_processes)
        elif args.operation == "exec" and not record:
            raise ValueError("No separate environment registered here")
        else:
            os.execvpe(command[0], command, os.environ)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(f"agent-exec: {error}", file=sys.stderr)
        sys.exit(1)
