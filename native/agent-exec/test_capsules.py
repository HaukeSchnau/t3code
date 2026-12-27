import contextlib
import io
import json
import shutil
import os
from pathlib import Path
import shlex
import subprocess
import sys
import unittest
from unittest.mock import patch

from backports.zstd import tarfile

import agent_exec as runtime
import capsules
import home_layer
import workspaces
import worlds
from test_worlds import WorldTestCase, git

LISTENER = """import socket, time
listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen()
print(listener.getsockname()[1], flush=True)
time.sleep(60)
"""


class CapsuleTests(WorldTestCase):
    def setUp(self):
        super().setUp()
        self.stopped, self.unpublished = [], []
        self.cgroup, self.bound = None, {}
        real_run = runtime.run

        def run(command, **kwargs):
            if command[0] == "agent-service":
                self.unpublished.append(command[2:])
                # As agent-service does: a child writes to agent-exec's stdout unless told otherwise.
                print(f"Removed publish for {command[2]}.", file=kwargs.get("stdout") or sys.stdout)
                return None
            return real_run(command, **kwargs)

        for context in [
            patch.object(runtime, "stop_unit", side_effect=self.stopped.append),
            patch.object(runtime, "run", side_effect=run),
            patch.object(capsules, "slice_cgroup", side_effect=lambda runtime, record: self.cgroup),
            patch.object(capsules, "bindings", side_effect=lambda units: self.bound),
        ]:
            context.start()
            self.addCleanup(context.stop)
        umask = os.umask(0o077)
        os.umask(umask)
        self.addCleanup(os.umask, umask)
        # The processes these tests start run for no T3 thread, whatever ran the tests.
        os.environ.pop("T3CODE_THREAD_ID", None)

        def export(request):
            (Path(request["dir"]) / "index.json").write_text('{"repos": []}\n')
            return {"repos": []}

        self.daemon.results["export"] = export

    def agent_exec(self, *args):
        with patch.object(sys, "argv", ["agent-exec", *args]), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(runtime.main(), 0)
        return json.loads(output.getvalue())

    def spawn(self, args, **options):
        child = subprocess.Popen(args, **options)
        for pipe in (child.stdin, child.stdout):
            if pipe:
                self.addCleanup(pipe.close)
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        return child

    def unit(self, name, *pids, nested=False):
        group = self.cgroup / name / ("payload" if nested else "")
        group.mkdir(parents=True)
        (group / "cgroup.procs").write_text("".join(f"{pid}\n" for pid in pids))

    def test_a_thread_world_moves_out_in_a_capsule_and_back_in_at_the_same_root(self):
        remote, _ = self.world_repo()
        record = self.create(repo=str(remote), layout=[])
        root, state = Path(record["root"]), runtime.project_state(record)
        address = workspaces.network_address(runtime, record)
        # The world repo clone: a note, a commit origin lacks, a file the repo ignores, and the
        # directories of a repo the thread checked out and of one it only viewed.
        (root / "agent-notes/draft.md").write_text("not committed\n")
        (root / "agent-notes/done.md").write_text("committed here\n")
        git(root, "add", "agent-notes/done.md")
        git(root, "commit", "-qm", "unpushed")
        unpushed = git(root, "rev-parse", "HEAD")
        worlds.git(root, "config", "user.name", "T3 on elsewhere")
        (root / "scratch.txt").write_text("loose\n")
        (root / "Repos/x/a").mkdir(parents=True)
        (root / "Repos/x/a/main.go").write_text("worldfs exports this\n")
        (root / "Repos/x/b").mkdir(parents=True)
        (root / "Repos/x/b/.git").write_text("gitdir: /run/worldfs/admin/example.com/x/b\n")
        self.daemon.results["status"] = {"repos": [
            {"repo": "example.com/x/a", "dir": str(self.home / "World/Repos/x/a"), "state": "checked-out"},
            {"repo": "example.com/x/b", "dir": str(self.home / "World/Repos/x/b"), "state": "view"},
        ]}
        # The layer: a home file, a deletion, a Claude session, a cache, and /tmp.
        layer = home_layer.upper(runtime, record)
        layer.mkdir(parents=True)
        (layer / "notes.txt").write_text("written in the thread's home\n")
        home_layer.hide(layer, ".npmrc")
        session = layer / ".claude/projects/-home-agent-World/6f0c.jsonl"
        session.parent.mkdir(parents=True)
        session.write_text('{"type":"user"}\n')
        (layer / ".cache/pip").mkdir(parents=True)
        (layer / ".cache/pip/wheel").write_text("rebuildable")
        (state / "tmp/runtime/0a1b").mkdir(parents=True)
        (state / "tmp/build.log").write_text("in the thread's /tmp\n")

        # What runs: a command bwrap waits for, listening on a port; a tool's background command;
        # a preview's scope, which its service stands for; the provider and agent-exec's own.
        # bash, renamed: it answers once the exec happened, then waits in a builtin.
        waiter = self.spawn(["bash", "-c", "exec -a bwrap bash -c 'echo started; read'"],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.assertEqual(waiter.stdout.readline(), "started\n")
        listener = self.spawn([sys.executable, "-c", LISTENER], cwd=root / "Repos/x/a",
                              stdout=subprocess.PIPE, text=True)
        port = int(listener.stdout.readline())
        tool = self.spawn(["sleep", "60"], cwd=self.base)
        self.cgroup = self.base / "cgroup"
        self.unit("agent-command-1.scope", waiter.pid, listener.pid)
        self.unit("t3code-s-claude-0123abcd-tool-77-r1.scope", tool.pid, nested=True)
        self.unit("agent-command-2.scope", os.getpid())
        self.unit("t3code-s-claude-0123abcd.scope", os.getpid())
        self.unit("agent-pid-0123.service", os.getpid())
        prefix = runtime.service_prefix(record)
        self.bound = {"agent-command-2.scope": [f"agent-service-{prefix}preview.service"]}
        services = self.home / ".local/state/agent-service/services"
        services.mkdir(parents=True)
        (services / f"{prefix}preview.json").write_text(json.dumps({
            "command": [runtime.LAUNCHER, "workspace-service", "--cwd", str(root / "Repos/x/a"),
                        "--port", "5173", "--", "pnpm", "dev", "--", "--host"],
            "cwd": str(root / "Repos/x/a"), "port": 41000, "published": True,
            "hostName": "preview.example.dev",
        }))

        capsule = self.base / "capsule"
        capsule.mkdir()
        exported = self.agent_exec("capsule-export", str(root), "--out", str(capsule))
        self.assertEqual(exported["residue"], [
            {"kind": "process", "unit": "agent-command-1.scope",
             "command": shlex.join([sys.executable, "-c", LISTENER]),
             "cwd": str(self.home / "World/Repos/x/a"), "ports": [port]},
            {"kind": "process", "unit": "t3code-s-claude-0123abcd-tool-77-r1.scope",
             "command": "sleep 60", "cwd": os.path.realpath(self.base), "ports": []},
            {"kind": "service", "name": "preview", "command": "pnpm dev -- --host",
             "cwd": str(self.home / "World/Repos/x/a"), "port": 5173,
             "url": "https://preview.example.dev"},
        ])
        self.assertEqual(json.loads((capsule / "residue.json").read_text()), exported["residue"])
        # Stopped as retire stops it, then held and exported by worldfs.
        self.assertEqual(self.unpublished, [[f"{prefix}preview"]])
        self.assertIn(runtime.thread_slice(record), self.stopped)
        self.assertEqual([request for request in self.daemon.requests if request["method"] in ("hold", "export")], [
            {"method": "hold", "thread": "t3-a", "held": True},
            {"method": "export", "thread": "t3-a", "dir": str(capsule / "world/repos")},
        ])
        self.assertEqual(exported["bytes"]["repos"], len('{"repos": []}\n'))
        self.assertEqual(exported["bytes"]["root"], (capsule / "world/root.tar").stat().st_size)

        def names(archive):
            with tarfile.open(capsule / archive) as tar:
                return set(tar.getnames())

        packed = names("world/root.tar")
        self.assertTrue({".git/HEAD", "agent-notes/draft.md", "scratch.txt", "Repos/x"} <= packed)
        self.assertFalse({"Repos/x/a", "Repos/x/b"} & packed)
        self.assertTrue({"notes.txt", ".unionfs/.npmrc_HIDDEN~"} <= names("layer/home.tar"))
        self.assertNotIn(".cache", names("layer/home.tar"))
        self.assertEqual(names("layer/tmp.tar"), {"build.log"})
        self.assertEqual(json.loads((capsule / "world/registration.json").read_text()), runtime.lookup(root))
        # Nothing was deleted; a second export never writes over a capsule.
        self.assertTrue((root / "Repos/x/a/main.go").exists())
        self.assertTrue((layer / ".cache/pip/wheel").exists())
        with self.assertRaisesRegex(ValueError, "already holds a capsule"):
            capsules.export(runtime, runtime.lookup(root), capsule)

        # The abort path lets the thread run here again.
        self.assertEqual(self.agent_exec("capsule-release", str(root)), {"root": str(root), "held": False})
        self.assertEqual(self.daemon.requests[-1], {"method": "hold", "thread": "t3-a", "held": False})

        # A plain teardown keeps a world holding notes; once the capsule is safe, all of it goes.
        with self.assertRaisesRegex(worlds.Refused, "holds notes"):
            self.agent_exec("retire", str(root), "--remove-checkout")
        with self.assertRaisesRegex(ValueError, "use it with --remove-checkout"):
            self.agent_exec("retire", str(root), "--moved")
        self.assertEqual(self.agent_exec("retire", str(root), "--remove-checkout", "--moved"),
                         {"root": str(root), "retained": False})
        self.assertEqual(self.daemon.requests[-1], {"method": "teardown", "thread": "t3-a", "moved": True})
        self.assertFalse(root.exists())
        self.assertIsNone(runtime.lookup(root))
        self.assertFalse(state.exists())

        # Meanwhile another thread took the address, and a stale layer sits at the root.
        neighbor = self.create("neighbor", thread="t3-n")
        neighbor["network"] = {"address": address}
        runtime.write_text(runtime.record_path(neighbor["root"]), json.dumps(neighbor) + "\n")
        (layer / "stale.txt").parent.mkdir(parents=True)
        (layer / "stale.txt").write_text("from an earlier world here")

        imported = self.agent_exec("capsule-import", str(root), "--from", str(capsule),
                                   "--project-id", "project:here")
        self.assertEqual(imported, runtime.lookup(root))
        self.assertEqual(self.daemon.requests[-2]["method"], "register")
        self.assertEqual(self.daemon.requests[-1],
                         {"method": "import", "thread": "t3-a", "dir": str(capsule / "world/repos")})
        self.assertTrue(imported["world"]["registered"])
        self.assertEqual(imported["projectId"], "project:here")
        self.assertEqual(imported["home"], str(self.home))
        self.assertEqual(imported["workspace"]["baseProfile"], os.environ["AGENT_EXEC_BASE_PROFILE"])
        self.assertNotIn(imported["network"]["address"], (address, None))
        self.assertEqual({key: imported[key] for key in ("root", "world", "workspace")},
                         {key: record[key] for key in ("root", "world", "workspace")})
        self.assertTrue((state / "base-profile").is_symlink())

        self.assertEqual((layer / "notes.txt").read_text(), "written in the thread's home\n")
        self.assertTrue(home_layer.deleted(layer, ".npmrc"))
        self.assertEqual(session.read_text(), '{"type":"user"}\n')
        self.assertFalse((layer / ".cache").exists())
        self.assertFalse((layer / "stale.txt").exists())
        self.assertEqual(sorted(os.listdir(state / "tmp")), ["build.log"])
        self.assertEqual((root / "scratch.txt").read_text(), "loose\n")
        self.assertEqual((root / "agent-notes/draft.md").read_text(), "not committed\n")
        self.assertEqual(git(root, "rev-parse", "HEAD"), unpushed)
        self.assertEqual(worlds.notes_state(root), {"dirty": 1, "ahead": 1})
        self.assertEqual(worlds.git(root, "config", "user.name").stdout.strip(), f"T3 on {os.uname().nodename}")
        # worldfs puts the checkout back; its view gets a new admin link.
        self.assertFalse((root / "Repos/x/a").exists())
        self.assertFalse((root / "Repos/x/b").exists())

    def test_a_capsule_is_compressed_and_an_older_plain_one_still_unpacks(self):
        source, plain, packed = (self.base / name for name in ("layer", "plain.tar", "home.tar"))
        source.mkdir()
        text = '{"type":"user"}\n' * 100_000
        (source / "session.jsonl").write_text(text)
        with tarfile.open(plain, "w") as tar:
            tar.add(source / "session.jsonl", arcname="session.jsonl")
        self.assertEqual(capsules.pack(source, packed), packed.stat().st_size)
        self.assertLess(packed.stat().st_size * 10, plain.stat().st_size)
        for archive in (plain, packed):
            target = self.base / f"from-{archive.stem}"
            capsules.unpack(archive, target)
            self.assertEqual((target / "session.jsonl").read_text(), text)

    def test_a_damaged_capsule_fails_instead_of_unpacking_something_else(self):
        source, packed = self.base / "layer", self.base / "home.tar"
        source.mkdir()
        # Random contents don't compress, so the archive holds them as they are.
        for index in range(40):
            (source / f"{index}.png").write_bytes(os.urandom(1 << 17))
        capsules.pack(source, packed)
        whole = packed.read_bytes()
        flipped = bytearray(whole)
        flipped[whole.index((source / "7.png").read_bytes()[1000:1064])] ^= 1
        for name, damaged in (("cut", whole[:-20]), ("flipped", bytes(flipped))):
            packed.write_bytes(damaged)
            with self.subTest(name), self.assertRaisesRegex(ValueError, "home.tar"):
                capsules.unpack(packed, self.base / name)

    def test_a_layer_that_cannot_be_read_is_an_error_and_a_missing_one_is_empty(self):
        layer = self.base / "state/home"
        capsules.pack(layer, self.base / "none.tar")
        capsules.unpack(self.base / "none.tar", self.base / "none")
        self.assertEqual(os.listdir(self.base / "none"), [])

        layer.mkdir(parents=True)
        layer.parent.chmod(0)
        self.addCleanup(layer.parent.chmod, 0o700)
        with self.assertRaises(PermissionError):
            capsules.pack(layer, self.base / "home.tar")

    def test_a_forced_release_restart_stops_a_thread_world_and_says_what_ran(self):
        record = self.create()
        root = Path(record["root"])
        # A dev server the parent thread left running, and a command no T3 thread started.
        server = self.spawn(["sleep", "60"], cwd=root, env={**os.environ, "T3CODE_THREAD_ID": "thread-parent"})
        unnamed = self.spawn(["sleep", "61"], cwd=root)
        self.cgroup = self.base / "cgroup"
        self.unit("agent-command-1.scope", server.pid)
        self.unit("agent-command-2.scope", unnamed.pid)

        visible = workspaces.visible_root(record)
        self.assertEqual(self.agent_exec("world-stop", str(root)), {"residue": [
            {"kind": "process", "unit": "agent-command-1.scope", "command": "sleep 60",
             "cwd": visible, "ports": [], "thread": "thread-parent"},
            {"kind": "process", "unit": "agent-command-2.scope", "command": "sleep 61",
             "cwd": visible, "ports": []},
        ]})
        # Stopped as retire stops it. worldfs holds and exports nothing, and the world stays.
        self.assertIn(runtime.thread_slice(record), self.stopped)
        self.assertFalse({"hold", "export", "teardown"} & set(self.daemon.methods()))
        self.assertEqual(runtime.lookup(root), record)

    def test_a_worldfs_that_cannot_hold_yet_refuses_before_the_thread_stops(self):
        record = self.create()
        root = Path(record["root"])
        # A daemon from before capsules: it upgrades itself only once none of its threads runs.
        self.daemon.refusals["hold"] = ("invalid", 'unknown method "hold"')
        # T3 asks first, before it stops the thread's provider session and terminals.
        with patch.object(sys, "argv", ["agent-exec", "capsule-hold", str(root)]), \
                self.assertRaisesRegex(ValueError, "worldfs on this host can't hold a thread yet"):
            runtime.main()
        capsule = self.base / "capsule"
        with self.assertRaisesRegex(ValueError, "worldfs on this host can't hold a thread yet"):
            capsules.export(runtime, record, capsule)
        self.assertEqual(self.stopped, [])
        self.assertFalse(capsule.exists())
        # It never held the thread, so the abort's release has nothing to lift.
        self.assertEqual(self.agent_exec("capsule-release", str(root)), {"root": str(root), "held": False})
        # Any other refusal is a real one.
        self.daemon.refusals["hold"] = ("invalid", 'unknown method "hold" (from a newer client)')
        with self.assertRaises(worlds.Refused):
            self.agent_exec("capsule-release", str(root))
        del self.daemon.refusals["hold"]
        self.assertEqual(self.agent_exec("capsule-hold", str(root)), {"root": str(root), "held": True})
        self.assertEqual(self.daemon.requests[-1], {"method": "hold", "thread": "t3-a", "held": True})

    def test_a_failed_import_undoes_all_of_it(self):
        record = self.create()
        root, state = Path(record["root"]), runtime.project_state(record)
        (root / "agent-notes").mkdir()
        (root / "agent-notes/kept.md").write_text("only in the capsule\n")
        capsule = self.base / "capsule"
        capsules.export(runtime, record, capsule)
        self.agent_exec("retire", str(root), "--remove-checkout", "--moved")

        (self.base / "busy").mkdir()
        (self.base / "busy/file").write_text("x")
        with self.assertRaisesRegex(ValueError, "no thread world for"):
            capsules.import_world(runtime, self.base / "busy", capsule)
        (root / "file").parent.mkdir()
        (root / "file").write_text("x")
        with self.assertRaisesRegex(ValueError, "new or empty"):
            capsules.import_world(runtime, root, capsule)
        (root / "file").unlink()

        self.daemon.refusals["import"] = ("branch-clash", "example.com/x/a: feat/x is at another commit here")
        requests = len(self.daemon.requests)
        with patch.object(sys, "argv", ["agent-exec", "capsule-import", str(root), "--from", str(capsule)]), \
                self.assertRaisesRegex(worlds.Refused, "feat/x is at another commit here"):
            runtime.main()
        self.assertEqual(self.daemon.methods()[requests:], ["register", "import", "teardown"])
        self.assertTrue(self.daemon.requests[-1]["moved"])
        self.assertFalse(root.exists())
        self.assertIsNone(runtime.lookup(root))
        self.assertFalse(state.exists())

        del self.daemon.refusals["import"]
        # A host that never registered a thread world has no projects directory yet.
        shutil.rmtree(runtime.STATE / "projects")
        capsules.import_world(runtime, root, capsule)
        self.assertEqual((root / "agent-notes/kept.md").read_text(), "only in the capsule\n")
        with self.assertRaisesRegex(ValueError, "already inside"):
            capsules.import_world(runtime, root, capsule)


if __name__ == "__main__":
    unittest.main()
