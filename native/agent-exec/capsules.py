"""Capsules: a thread world packed between turns, to move to another host or to shelve here (#301).

agent-exec packs the world repo clone at the root, the thread's home layer and its /tmp, and
records what ran and can't move (the residue). worldfs exports and imports the checkouts. README.md
has the capsule directory's layout.
"""

import contextlib
import fcntl
import json
import os
from pathlib import Path
import shlex
import subprocess

# Python 3.14 has both in its standard library. There Path.exists() and is_dir() call a path they may
# not read missing, so look at their callers before moving to it.
from backports import zstd
from backports.zstd import tarfile

import project_files
import workspaces
import worlds

# agent-exec's own units in a thread's slice; the next launch starts them again.
OWN_UNITS = ("agent-home-", "agent-net-", "agent-pid-", "agent-exec-")
CGROUPS = Path("/sys/fs/cgroup")


def slice_cgroup(runtime, record):
    """The thread slice's cgroup, or None while the slice isn't running."""
    group = subprocess.run(["systemctl", "--user", "show", "--property=ControlGroup", "--value",
                            runtime.thread_slice(record)],
                           capture_output=True, text=True, timeout=15).stdout.strip()
    return CGROUPS / group.lstrip("/") if group else None


def bindings(units):
    """The units each of `units` is bound to (BindsTo=)."""
    if not units:
        return {}
    shown = subprocess.run(["systemctl", "--user", "show", "--property=Id,BindsTo", *units],
                           capture_output=True, text=True, timeout=15).stdout
    found = {}
    for block in shown.split("\n\n"):
        fields = dict(line.split("=", 1) for line in block.splitlines() if "=" in line)
        if fields.get("Id"):
            found[fields["Id"]] = fields.get("BindsTo", "").split()
    return found


def cgroup_pids(group):
    pids = []
    for directory, _, _ in os.walk(group):
        with contextlib.suppress(OSError):
            pids += [int(pid) for pid in (Path(directory) / "cgroup.procs").read_text().split()]
    return pids


def process(pid):
    """(start time, pid, argv, cwd) of a live process, or None once it's gone."""
    try:
        start = int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19])
        argv = [os.fsdecode(arg) for arg in Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")[:-1]]
    except (OSError, IndexError, ValueError):
        return None
    cwd = None
    with contextlib.suppress(OSError):
        cwd = os.readlink(f"/proc/{pid}/cwd")
    return (start, pid, argv, cwd) if argv else None


def thread_of(pid):
    """The T3 thread a process runs for, which T3 names in its agents' and terminals' environment."""
    with contextlib.suppress(OSError):
        for entry in Path(f"/proc/{pid}/environ").read_bytes().split(b"\0"):
            name, _, value = entry.partition(b"=")
            if name == b"T3CODE_THREAD_ID" and value:
                return os.fsdecode(value)
    return None


def listening_ports(pid):
    """The TCP ports the process listens on, in its own network namespace."""
    sockets = set()
    with contextlib.suppress(OSError):
        for fd in os.listdir(f"/proc/{pid}/fd"):
            with contextlib.suppress(OSError):
                target = os.readlink(f"/proc/{pid}/fd/{fd}")
                if target.startswith("socket:["):
                    sockets.add(target[len("socket:["):-1])
    ports = set()
    for table in ("tcp", "tcp6"):
        with contextlib.suppress(OSError):
            for line in Path(f"/proc/{pid}/net/{table}").read_text().splitlines()[1:]:
                fields = line.split()
                if fields[3] == "0A" and fields[9] in sockets:  # 0A is LISTEN
                    ports.add(int(fields[1].rsplit(":", 1)[1], 16))
    return ports


def visible(record, path):
    """A host path under the root as the thread sees it."""
    root = record["root"]
    if path and (path == root or path.startswith(root + "/")):
        return workspaces.visible_root(record) + path[len(root):]
    return path


def residue(runtime, record):
    """What runs for the thread and can't move: the processes in its slice, and its services."""
    found = []
    group = slice_cgroup(runtime, record)
    units = sorted(child.name for child in group.iterdir() if child.is_dir()) if group and group.is_dir() else []
    units = [unit for unit in units if not unit.startswith(OWN_UNITS)
             # The provider's own scope; its tools' scopes are `<provider scope>-tool-*`.
             and not (unit.startswith("t3code-") and unit.endswith(".scope") and "-tool-" not in unit)]
    services = "agent-service-" + runtime.service_prefix(record)
    bound = bindings(units)
    for unit in units:
        # A preview's scope; its service is listed below.
        if any(name.startswith(services) for name in bound.get(unit, [])):
            continue
        running = sorted(filter(None, map(process, cgroup_pids(group / unit))))
        if not running:
            continue
        # bwrap starts each command in the thread's namespaces and waits for it.
        _, pid, argv, cwd = next((entry for entry in running if Path(entry[2][0]).name != "bwrap"), running[0])
        ports = set().union(*(listening_ports(entry[1]) for entry in running))
        thread = thread_of(pid)
        found.append({"kind": "process", "unit": unit, "command": shlex.join(argv),
                      "cwd": visible(record, cwd), "ports": sorted(ports),
                      **({"thread": thread} if thread else {})})
    for file in runtime.service_files(record):
        metadata = json.loads(file.read_text())
        command = metadata.get("command", [])
        if command[1:2] in (["workspace-service"], ["exec"]):
            command = command[command.index("--") + 1:]  # agent-exec's re-entry, then the command
        found.append({
            "kind": "service", "name": file.stem.removeprefix(runtime.service_prefix(record)),
            "command": shlex.join(command), "cwd": visible(record, metadata.get("cwd")),
            "port": runtime.service_guest_port(metadata),
            "url": f"https://{metadata['hostName']}" if metadata.get("published") else None,
        })
    return found


def pack(source, archive, leave_out=()):
    """Tars and compresses what `source` holds, without the paths in `leave_out` (relative to `source`).
    `unpack` reads older capsules' plain tars too, which have the same names."""
    names = []
    with contextlib.suppress(FileNotFoundError):  # a thread that never wrote there has no such directory
        names = sorted(os.listdir(source))
    with tarfile.open(archive, "w:zst", copybufsize=1 << 20,
                      options={zstd.CompressionParameter.checksum_flag: 1}) as tar:
        for name in names:
            tar.add(source / name, arcname=name,
                    filter=lambda info: None if info.name in leave_out else info)
    return archive.stat().st_size


def unpack(archive, target):
    target.mkdir(parents=True, exist_ok=True)
    try:
        with tarfile.open(archive) as tar:
            # Not "data": the layer holds symlinks to absolute paths, such as into the Nix store.
            tar.extractall(target, filter="tar")
            # zstd compares its checksum at the end of the file, which the last member can leave unread.
            while tar.fileobj.read(1 << 20):
                pass
    except (tarfile.TarError, zstd.ZstdError, EOFError) as error:
        raise ValueError(f"{archive}: {error}") from error


def export(runtime, record, out):
    """Stops the thread, has worldfs hold it and packs it into `out`, which T3 created. Nothing is
    deleted; `release` lets the thread run here again."""
    world, root, out = record["world"], Path(record["root"]), Path(out).absolute()
    if not world.get("registered"):
        raise ValueError("This thread world isn't registered with worldfs")
    if any(os.path.lexists(out / name) for name in ("residue.json", "world", "layer")):
        raise ValueError(f"{out} already holds a capsule")
    # Before the stop, so a daemon that can't hold leaves the thread running.
    hold(world, True)
    found = residue(runtime, record)
    out.mkdir(parents=True, exist_ok=True)
    runtime.write_text(out / "residue.json", json.dumps(found) + "\n")
    runtime.retire(record)
    (out / "world/repos").mkdir(parents=True)
    (out / "layer").mkdir()
    sizes = {}
    # A notes push from T3 runs outside the thread's processes, so the stop misses it.
    with worlds.notes_lock(runtime, root):
        worlds.call({"method": "export", "thread": world["thread"], "dir": str(out / "world/repos")})
        checkouts, views = worlds.repo_dirs(world)
        sizes["root"] = pack(root, out / "world/root.tar", checkouts | views)
    sizes["repos"] = sum(file.stat().st_size for file in (out / "world/repos").rglob("*") if file.is_file())
    state = runtime.project_state(record)
    sizes["home"] = pack(state / "home", out / "layer/home.tar", {".cache"})
    sizes["tmp"] = pack(state / "tmp", out / "layer/tmp.tar", {"runtime"})
    runtime.write_text(out / "world/registration.json", json.dumps(record) + "\n")
    return {"residue": found, "bytes": sizes}


def stop(runtime, record):
    """Stops everything the thread world runs, as `retire` does, keeping its files, and returns what
    ran. T3's forced release restart runs it alone, so worldfs can follow its release."""
    found = residue(runtime, record)
    runtime.retire(record)
    return found


def hold_world(runtime, record):
    """Has worldfs hold the thread before T3 stops anything, so a daemon that can't hold refuses
    while the thread's session and terminals still run."""
    hold(record["world"], True)
    return {"root": record["root"], "held": True}


def release(runtime, record):
    hold(record["world"], False)
    return {"root": record["root"], "held": False}


def hold(world, held):
    """Has worldfs freeze or release the thread's checkouts. A daemon from before capsules knows no
    hold, so it never held the thread; it upgrades itself once none of its threads runs."""
    try:
        worlds.call({"method": "hold", "thread": world["thread"], "held": held})
    except worlds.Refused as error:
        if error.code != "invalid" or str(error) != 'unknown method "hold"':
            raise
        if held:
            raise ValueError("worldfs on this host can't hold a thread yet: it upgrades to a release "
                             "that can once none of its threads runs") from error


def import_world(runtime, root, source, project_id=None):
    """Registers the capsule's thread world at the root it left, with this host's values, and has
    worldfs import its checkouts. A failure undoes all of it."""
    root, source = Path(root).expanduser().resolve(), Path(source).absolute()
    exported = json.loads((source / "world/registration.json").read_text())
    if (exported.get("root") != str(root) or not isinstance(exported.get("world"), dict)
            or not isinstance(exported.get("workspace"), dict)):
        raise ValueError(f"The capsule holds no thread world for {root}")
    if runtime.lookup(root):
        raise ValueError("The directory is already inside a separate environment")
    if root.exists() and any(root.iterdir()):
        raise ValueError("A capsule unpacks into a new or empty directory")
    baseline = os.environ.get("AGENT_EXEC_BASE_PROFILE")
    if not baseline or not Path(baseline).is_dir():
        raise ValueError("This launcher does not include the Nix baseline profile")
    # A layer a thread world torn down here kept for its resume; the capsule's is newer.
    if project_files.forget_private_state(runtime, root) == "registered":
        raise ValueError("The directory was registered meanwhile")
    record = {
        **exported,
        "home": str(Path.home()),
        "projectId": project_id or exported.get("projectId"),
        "workspace": {**exported["workspace"], "baseProfile": baseline},
        "world": {**exported["world"], "registered": False},
    }
    # The address is probed again against this host's threads.
    record.pop("network", None)
    locks = runtime.STATE / "provision-locks"
    locks.mkdir(parents=True, exist_ok=True)
    try:
        with (locks / runtime.identity(root)).open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            root.mkdir(parents=True, exist_ok=True)
            workspaces.prepare_private_state(runtime, record, record["workspace"]["profile"], baseline)
            state = runtime.project_state(record)
            unpack(source / "layer/home.tar", state / "home")
            unpack(source / "layer/tmp.tar", state / "tmp")
            unpack(source / "world/root.tar", root)
            if (root / ".git").is_dir():
                worlds.set_author(root)
            runtime.record_path(root).parent.mkdir(parents=True, exist_ok=True)
            runtime.write_text(runtime.record_path(root), json.dumps(record) + "\n")
            workspaces.network_address(runtime, record)
            worlds.register(runtime, record)
            worlds.call({"method": "import", "thread": record["world"]["thread"],
                         "dir": str(source / "world/repos")})
    except BaseException as error:
        failed = undo(runtime, record)
        if failed and isinstance(error, Exception):
            raise ValueError(f"{error}. Undoing the import failed too: {failed}") from error
        raise
    return record


def undo(runtime, record):
    """Removes what an import made; returns why a step failed, if one did."""
    failed = []
    for step in (lambda: runtime.retire(record),
                 lambda: worlds.teardown(runtime, record, moved=True),
                 lambda: project_files.forget_private_state(runtime, record["root"])):
        try:
            step()
        except Exception as error:
            failed.append(str(error))
    return "; ".join(failed)
