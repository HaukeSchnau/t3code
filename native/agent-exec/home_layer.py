"""A thread's home: the host's home as it is, with every write the thread makes in a layer of its own.

unionfs (FUSE) serves the union on the host, once per thread, and every launch binds it over the
home. Kernel overlayfs can't do this job: a user namespace may not use a lower directory with a
mount under it (worldfs's views), a host file replaced by rename stays stale in the overlay, and
each launch's mount namespace would need its own overlay over one shared upper.
"""

import contextlib
import errno
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import tempfile
import time

# One second of caching keeps host changes visible almost at once while sparing most lookups.
OPTIONS = "cow,hide_meta_files,auto_cache,attr_timeout=1,entry_timeout=1,negative_timeout=1,statfs_omit_ro"
# Left out of the union: worldfs's views mount, and every thread's agent-exec state (`hidden`).
HIDDEN = (".local/state/worldfs",)
# What agent-exec itself keeps in the layer: provider sessions and settings, caches, and the login
# files that restore the environment's PATH. They are never offered to keep on the host.
MANAGED = (".claude", ".claude.json", ".codex", ".cache", ".bash_profile", ".zprofile", ".zshrc")
# The legacy private CODEX_HOME holds these, which the host's own files replace.
LEGACY_CODEX_GENERATED = {"AGENTS.md", "config.toml", "auth.json", "skills", "plugins"}
MAX_CHANGES = 200


def upper(runtime, record):
    """The thread's layer. It is the private home of agent-exec before the union, so a thread
    keeps its provider sessions across the switch."""
    return runtime.project_state(record) / "home"


def hidden(runtime, record):
    """What the union leaves out, relative to the home: other threads' layers are in agent-exec's state."""
    host_home = Path(record["home"])
    state = runtime.STATE.resolve()
    return (*HIDDEN, *([str(state.relative_to(host_home))] if state.is_relative_to(host_home) else []))


def mount_point(runtime, record):
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    return Path(runtime_dir) / "agent-exec" / runtime.identity(record["root"]) / "home"


def unit_name(runtime, record):
    return "agent-home-" + runtime.identity(record["root"]) + ".service"


def ensure(runtime, record):
    """Starts the thread's home union unless it is mounted, and returns where it is."""
    import fcntl

    mount = mount_point(runtime, record)
    state = runtime.project_state(record)
    state.mkdir(parents=True, exist_ok=True)
    with (state / "home-lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if os.path.ismount(mount):
            return mount
        runtime.stop_unit(unit_name(runtime, record))
        runtime.run([
            "systemd-run", "--user", "--quiet", "--collect", "--unit", unit_name(runtime, record),
            "--slice=" + runtime.thread_slice(record),
            "--property=Type=notify", "--property=TimeoutStartSec=30",
            runtime.stop_thread_on_failure(record),
            "--setenv=AGENT_EXEC_STATE=" + str(runtime.STATE),
            "--setenv=XDG_RUNTIME_DIR=" + str(mount.parents[2]),
            runtime.LAUNCHER, "home", "--root", record["root"],
        ])
    if not os.path.ismount(mount):
        raise ValueError("The thread's home did not mount")
    return mount


def hide(layer, relative):
    """A unionfs whiteout: the path is gone from the union, whatever the host has there."""
    (layer / ".unionfs" / (relative + "_HIDDEN~")).mkdir(parents=True, exist_ok=True)


def migrate_legacy_codex(runtime, record, layer):
    """Moves a thread's Codex sessions from the private CODEX_HOME of earlier launches into its
    layer, where Codex finds them now. A file the layer already has stays behind in the old place."""
    host_home = Path(record["home"])
    provider_home = Path(os.environ.get("CODEX_HOME", str(host_home / ".codex")))
    legacy = runtime.project_state(record) / "codex" / runtime.identity(provider_home)
    if not legacy.is_dir() or not provider_home.is_relative_to(host_home):
        return
    for name in LEGACY_CODEX_GENERATED:
        generated = legacy / name
        if generated.is_dir() and not generated.is_symlink():
            shutil.rmtree(generated)
        else:
            generated.unlink(missing_ok=True)
    merge_into(legacy, layer / provider_home.relative_to(host_home))


def merge_into(source, target):
    """Moves what `target` lacks from `source`, folder by folder; whatever both have stays in
    `source`, which goes only once it is empty."""
    target.mkdir(parents=True, exist_ok=True)
    for entry in source.iterdir():
        destination = target / entry.name
        if not os.path.lexists(destination):
            entry.rename(destination)
        elif entry.is_dir() and not entry.is_symlink() and destination.is_dir():
            merge_into(entry, destination)
    with contextlib.suppress(OSError):
        source.rmdir()


def clear_dead_mount(runtime, mount):
    """A union killed without unmounting, as by the OOM killer, leaves its FUSE mount behind, and
    every later access to it fails with ENOTCONN until it is unmounted."""
    try:
        os.lstat(mount)
    except OSError as error:
        if error.errno == errno.ENOTCONN:
            runtime.run(["fusermount3", "-u", "-z", str(mount)], timeout=15)


def serve(runtime, record):
    """Mounts the thread's home union and supervises its FUSE process; unmounts on shutdown."""
    host_home = Path(record["home"])
    layer = upper(runtime, record)
    layer.mkdir(parents=True, exist_ok=True)
    for relative in hidden(runtime, record):
        hide(layer, relative)
    migrate_legacy_codex(runtime, record, layer)
    mount = mount_point(runtime, record)
    clear_dead_mount(runtime, mount)
    mount.mkdir(parents=True, exist_ok=True)
    child = runtime.start_union(OPTIONS, layer, host_home, mount)
    stopping = False

    def stop(signum, frame):
        nonlocal stopping
        stopping = True
        child.send_signal(signum)

    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, stop)
    try:
        deadline = time.monotonic() + 10
        while not os.path.ismount(mount):
            if child.poll() is not None:
                raise RuntimeError("The home union exited before mounting")
            if time.monotonic() > deadline:
                raise TimeoutError("The home union did not mount")
            time.sleep(0.01)
        address = os.environ["NOTIFY_SOCKET"]
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notification:
            notification.connect("\0" + address[1:] if address.startswith("@") else address)
            notification.sendall(b"READY=1")
        code = child.wait()
        # libfuse can return a positive status after its signal handler stops the loop, and any
        # status when something else unmounted the union.
        if not stopping:
            raise RuntimeError(f"The home union exited with status {code}")
    finally:
        if os.path.ismount(mount):
            runtime.run(["fusermount3", "-u", str(mount)], timeout=15)
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=5)


def device_wrapper(record):
    """Where T3's device_open tells agents its device CLI is; agent-exec writes a bridge wrapper there."""
    return Path(os.environ.get("T3CODE_HOME", str(Path(record["home"]) / ".t3"))) / "userdata/device/bin/agent-device"


def managed(relative, record=None):
    """Whether agent-exec keeps this home path for the thread, so it's never offered to keep on the host."""
    if record:
        # As launch writes it, and canonical: T3CODE_HOME and the registered home may spell it differently.
        wrapper = device_wrapper(record)
        for home, path in [(Path(record["home"]), wrapper),
                           (Path(os.path.realpath(record["home"])), Path(os.path.realpath(wrapper.parent)) / wrapper.name)]:
            if path.is_relative_to(home) and relative == str(path.relative_to(home)):
                return True
    return any(relative == name or relative.startswith(name + "/") for name in MANAGED)


def deleted(layer, relative):
    """Whether the thread deleted this path or a folder above it (a unionfs whiteout)."""
    parts = Path(relative).parts
    return any((layer / ".unionfs" / (str(Path(*parts[:end])) + "_HIDDEN~")).exists()
               for end in range(1, len(parts) + 1))


def host_path(runtime, record, relative):
    """Where a path of the thread's home is on the host: its layer's copy, or the host's file unless
    the thread deleted it."""
    layer = upper(runtime, record)
    own = layer / relative
    return own if os.path.lexists(own) or deleted(layer, relative) else Path(record["home"]) / relative


def changes(runtime, record):
    """The thread's own home files: added, changed (the host has the path too) or deleted."""
    layer = upper(runtime, record)
    host_home = Path(record["home"])
    found = []
    whiteouts = layer / ".unionfs"
    for directory, children, files in os.walk(layer):
        relative = Path(directory).relative_to(layer)
        if relative == Path("."):
            children[:] = [name for name in children if name != ".unionfs"]
        children[:] = sorted(name for name in children if not managed(str(relative / name), record))
        for name in sorted(files) + [name for name in children if (Path(directory) / name).is_symlink()]:
            path = str(relative / name)
            if managed(path, record):
                continue
            kind = "changed" if os.path.lexists(host_home / path) else "added"
            found.append({"path": path, "kind": kind})
    for directory, children, files in os.walk(whiteouts):
        for name in children + files:
            if name.endswith("_HIDDEN~"):
                path = str((Path(directory) / name).relative_to(whiteouts))[: -len("_HIDDEN~")]
                if path not in hidden(runtime, record) and not managed(path, record):
                    found.append({"path": path, "kind": "deleted"})
    found.sort(key=lambda change: change["path"])
    return {"changes": found[:MAX_CHANGES], "omitted": max(0, len(found) - MAX_CHANGES)}


def keep_on_host(runtime, record, relative):
    """Copies the thread's version of one home file into the host's home, then drops it from the
    layer, so the thread reads the host's (now the same) file again."""
    import fcntl

    relative = os.path.normpath(relative or ".")
    try:
        lock = (runtime.project_state(record) / "home-keep-lock").open("w")
    except FileNotFoundError:
        raise ValueError(f"The thread has no file of its own at ~/{relative} to keep") from None
    # forget-state takes the same lock, so the layer stays until the file is on the host.
    with lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return keep_locked(runtime, record, relative)


def keep_locked(runtime, record, relative):
    layer = upper(runtime, record)
    source = layer / relative
    if (relative == "." or Path(relative).is_absolute() or relative.split("/")[0] == ".."
            or managed(relative, record)
            or any((layer / parent).is_symlink() for parent in Path(relative).parents)
            or not os.path.lexists(source) or (source.is_dir() and not source.is_symlink())):
        raise ValueError(f"The thread has no file of its own at ~/{relative} to keep")
    # A host folder that is a symlink must not carry the file elsewhere, such as into ~/.codex, so
    # the destination is resolved and checked before anything is created.
    host_home = Path(os.path.realpath(record["home"]))
    existing = Path(record["home"]) / relative
    while not existing.parent.exists():
        existing = existing.parent
    target = Path(os.path.realpath(existing.parent)) / (Path(record["home"]) / relative).relative_to(existing.parent)
    if not target.is_relative_to(host_home) or managed(str(target.relative_to(host_home)), record):
        raise ValueError(f"~/{relative} leads outside the thread's home or into its provider state on the host")
    target.parent.mkdir(parents=True, exist_ok=True)
    return copy_to_host(layer, source, relative, target)


def copy_to_host(layer, source, relative, target):
    copied = os.lstat(source)
    descriptor, temporary = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.")
    os.close(descriptor)
    try:
        if source.is_symlink():
            os.unlink(temporary)
            os.symlink(os.readlink(source), temporary)
        else:
            shutil.copy2(source, temporary)
        os.replace(temporary, target)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)
        raise
    # An agent that wrote the file again meanwhile keeps its newer version in the layer, and a file
    # below a folder the thread deleted keeps its copy, since the deletion hides the host's.
    now = os.lstat(source)
    unchanged = (now.st_ino, now.st_mtime_ns, now.st_size) == (copied.st_ino, copied.st_mtime_ns, copied.st_size)
    if unchanged and not deleted(layer, str(Path(relative).parent)):
        source.unlink()
    return {"path": relative, "kept": True}
