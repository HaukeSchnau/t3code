import errno
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import agent_exec as runtime
import home_layer
import workspaces


class ThreadEnvironmentTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.home = self.base / "home"
        self.home.mkdir()
        self.record = {"version": 1, "root": str(self.base / "thread"), "home": str(self.home),
                       "workspace": {"id": "t3-0123456789abcdef0123"}, "world": {"thread": "t3-0123456789abcdef0123"}}
        for context in [patch.object(runtime, "STATE", self.base / "state"),
                        patch.dict(os.environ, {"T3CODE_HOME": str(self.home / ".t3")})]:
            context.start()
            self.addCleanup(context.stop)
        self.layer = home_layer.upper(runtime, self.record)
        self.layer.mkdir(parents=True)

    def test_the_layer_lists_the_threads_own_files_and_keeps_them_on_the_host(self):
        (self.home / ".npmrc").write_text("host")
        (self.home / "notes.md").write_text("host notes")
        (self.layer / ".npmrc").write_text("thread")
        (self.layer / "Code/new").mkdir(parents=True)
        (self.layer / "Code/new/README.md").write_text("thread's file")
        # Provider state and caches are agent-exec's, never offered.
        (self.layer / ".claude/projects").mkdir(parents=True)
        (self.layer / ".claude/projects/session.jsonl").write_text("{}")
        (self.layer / ".cache/pip").mkdir(parents=True)
        home_layer.hide(self.layer, ".local/state/worldfs")
        home_layer.hide(self.layer, "notes.md")
        # T3's device CLI path holds agent-exec's bridge wrapper.
        wrapper = self.layer / ".t3/userdata/device/bin/agent-device"
        wrapper.parent.mkdir(parents=True)
        wrapper.write_text("#!/bin/sh\n")
        self.assertEqual(home_layer.changes(runtime, self.record), {"changes": [
            {"path": ".npmrc", "kind": "changed"},
            {"path": "Code/new/README.md", "kind": "added"},
            {"path": "notes.md", "kind": "deleted"},
        ], "omitted": 0})
        home_layer.keep_on_host(runtime, self.record, ".npmrc")
        home_layer.keep_on_host(runtime, self.record, "./Code/new/README.md")
        self.assertEqual((self.home / ".npmrc").read_text(), "thread")
        self.assertEqual((self.home / "Code/new/README.md").read_text(), "thread's file")
        # The thread reads the host's file again, which is now its own.
        self.assertFalse((self.layer / ".npmrc").exists())
        self.assertFalse((self.layer / "Code/new/README.md").exists())
        # Only one listed file at a time: never the layer, a folder, or provider state.
        for refused in ["", ".", "Code", "../outside", "/etc/passwd", ".claude/projects/session.jsonl",
                        "./.claude/projects/session.jsonl", "missing", "notes.md"]:
            with self.assertRaises(ValueError):
                home_layer.keep_on_host(runtime, self.record, refused)
        self.assertTrue((self.layer / ".claude/projects/session.jsonl").exists())
        self.assertEqual(sorted(path.name for path in self.home.iterdir()), [".npmrc", "Code", "notes.md"])

    def test_keep_stays_in_the_home_and_out_of_provider_state(self):
        runtime.project_state(self.record).mkdir(parents=True, exist_ok=True)
        (self.home / ".codex").mkdir()
        (self.home / "settings").symlink_to(".codex")
        (self.layer / "settings").mkdir()
        (self.layer / "settings/config.toml").write_text("thread")
        (self.layer / "settings/new").mkdir()
        (self.layer / "settings/new/config.toml").write_text("thread")
        for path in ["settings/config.toml", "settings/new/config.toml"]:
            with self.assertRaisesRegex(ValueError, "provider state"):
                home_layer.keep_on_host(runtime, self.record, path)
        self.assertEqual(list((self.home / ".codex").iterdir()), [])
        # A file below a folder the thread deleted and made again stays in the layer: the deletion
        # hides the host's copy from the thread.
        home_layer.hide(self.layer, "build")
        (self.layer / "build").mkdir()
        (self.layer / "build/out.txt").write_text("thread")
        home_layer.keep_on_host(runtime, self.record, "build/out.txt")
        self.assertEqual((self.home / "build/out.txt").read_text(), "thread")
        self.assertTrue((self.layer / "build/out.txt").exists())

    def test_keep_works_where_the_home_is_a_symlink(self):
        linked = self.base / "linked-home"
        linked.symlink_to(self.home)
        record = {**self.record, "home": str(linked)}
        (self.layer / "notes.txt").write_text("thread")
        home_layer.keep_on_host(runtime, record, "notes.txt")
        self.assertEqual((self.home / "notes.txt").read_text(), "thread")
        # T3's device CLI stays T3's, however the two homes are spelled.
        wrapper = self.layer / ".t3/userdata/device/bin/agent-device"
        wrapper.parent.mkdir(parents=True)
        wrapper.write_text("#!/bin/sh\n")
        with self.assertRaises(ValueError):
            home_layer.keep_on_host(runtime, record, ".t3/userdata/device/bin/agent-device")
        self.assertFalse((self.home / ".t3/userdata/device/bin/agent-device").exists())

    def test_t3s_device_cli_is_never_listed_where_t3s_home_is_a_symlink(self):
        (self.home / "t3-state").mkdir()
        (self.home / ".t3").symlink_to("t3-state")
        wrapper = self.layer / ".t3/userdata/device/bin/agent-device"
        wrapper.parent.mkdir(parents=True)
        wrapper.write_text("#!/bin/sh\n")
        self.assertEqual(home_layer.changes(runtime, self.record)["changes"], [])

    def test_a_torn_down_thread_worlds_layer_stays_listed_and_keepable(self):
        (self.layer / "notes.txt").write_text("thread")
        environment = {**os.environ, "AGENT_EXEC_STATE": str(self.base / "state"), "HOME": str(self.home)}
        run = lambda *args: subprocess.run([sys.executable, "-B", "agent_exec.py", *args], env=environment,
                                           cwd=Path(__file__).parent, capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(run("home-changes", self.record["root"]).stdout)["changes"],
                         [{"path": "notes.txt", "kind": "added"}])
        run("home-keep", self.record["root"], "notes.txt")
        self.assertEqual((self.home / "notes.txt").read_text(), "thread")

    def test_a_deleted_home_file_stays_deleted_for_t3s_reads(self):
        (self.home / ".config").mkdir()
        (self.home / ".config/gone").write_text("host")
        (self.home / ".config/kept").write_text("host")
        home_layer.hide(self.layer, ".config/gone")
        self.assertEqual(home_layer.host_path(runtime, self.record, ".config/gone"), self.layer / ".config/gone")
        self.assertEqual(home_layer.host_path(runtime, self.record, ".config/kept"), self.home / ".config/kept")

    def test_codex_sessions_from_the_private_codex_home_move_into_the_layer(self):
        legacy = runtime.project_state(self.record) / "codex" / runtime.identity(self.home / ".codex")
        (legacy / "sessions/2026/11").mkdir(parents=True)
        (legacy / "sessions/2026/11/rollout.jsonl").write_text("session")
        (legacy / "AGENTS.md").write_text("generated")
        (legacy / "config.toml").write_text("filtered copy")
        with patch.dict(os.environ, {"CODEX_HOME": str(self.home / ".codex")}):
            home_layer.migrate_legacy_codex(runtime, self.record, self.layer)
        self.assertEqual((self.layer / ".codex/sessions/2026/11/rollout.jsonl").read_text(), "session")
        # The host's own instructions and config show through instead.
        self.assertFalse((self.layer / ".codex/AGENTS.md").exists())
        self.assertFalse((self.layer / ".codex/config.toml").exists())
        self.assertFalse(legacy.exists())

    def test_codex_sessions_the_layer_already_has_stay_in_the_old_place(self):
        legacy = runtime.project_state(self.record) / "codex" / runtime.identity(self.home / ".codex")
        (legacy / "sessions/2026/11").mkdir(parents=True)
        (legacy / "sessions/2026/11/old.jsonl").write_text("old session")
        (legacy / "sessions/2026/11/both.jsonl").write_text("legacy copy")
        (self.layer / ".codex/sessions/2026/11").mkdir(parents=True)
        (self.layer / ".codex/sessions/2026/11/both.jsonl").write_text("layer copy")
        with patch.dict(os.environ, {"CODEX_HOME": str(self.home / ".codex")}):
            home_layer.migrate_legacy_codex(runtime, self.record, self.layer)
        self.assertEqual((self.layer / ".codex/sessions/2026/11/old.jsonl").read_text(), "old session")
        self.assertEqual((self.layer / ".codex/sessions/2026/11/both.jsonl").read_text(), "layer copy")
        self.assertEqual((legacy / "sessions/2026/11/both.jsonl").read_text(), "legacy copy")

    def test_a_union_killed_without_unmounting_is_unmounted_before_the_next_mount(self):
        mount = self.base / "mount"
        mount.mkdir()
        lstat = os.lstat

        def dead(path, *args, **kwargs):
            if Path(path) == mount:
                raise OSError(errno.ENOTCONN, "Transport endpoint is not connected", str(path))
            return lstat(path, *args, **kwargs)

        with patch.object(runtime, "run") as run, patch("os.lstat", side_effect=dead):
            home_layer.clear_dead_mount(runtime, mount)
        run.assert_called_once_with(["fusermount3", "-u", "-z", str(mount)], timeout=15)
        with patch.object(runtime, "run") as run:
            home_layer.clear_dead_mount(runtime, mount)
            home_layer.clear_dead_mount(runtime, self.base / "missing")
        run.assert_not_called()

    def test_a_failed_namespace_helper_stops_its_thread_and_a_requested_stop_does_not(self):
        calls = self.base / "calls"
        systemctl = self.base / "systemctl"
        systemctl.write_text(f'#!/bin/sh\necho "$@" >> {calls}\n')
        systemctl.chmod(0o755)
        with patch.object(runtime.shutil, "which", return_value=str(systemctl)):
            prop = runtime.stop_thread_on_failure(self.record)
        command = shlex.split(prop.removeprefix("--property=ExecStopPost="))
        # What systemd runs: `$$` in a unit's command line is a literal `$`.
        command = [part.replace("$$", "$") for part in command]
        for result in ["success", "oom-kill", "signal", "exit-code"]:
            subprocess.run(command, env={"SERVICE_RESULT": result}, check=True)
        stop = "--user stop --no-block app-t3code-agents-t0123456789abcdef0123.slice\n"
        self.assertEqual(calls.read_text(), stop * 3)

    def test_localhost_resolves_to_ipv4_only_and_dns_goes_through_pasta(self):
        hosts = self.base / "hosts"
        hosts.write_text("127.0.0.1 localhost\n::1 localhost\n::1 ip6-localhost localhost\n127.0.0.2 srv-1\n")
        self.assertEqual(runtime.hosts_file(hosts), "127.0.0.1 localhost\n::1 ip6-localhost\n127.0.0.2 srv-1\n")
        resolver = self.base / "resolv.conf"
        resolver.write_text("search tail.ts.net\nnameserver 100.100.100.100\noptions edns0\n")
        self.assertEqual(runtime.resolver_config(resolver), "nameserver 10.0.2.3\nsearch tail.ts.net\noptions edns0\n")

    def test_the_thread_slice_is_named_as_t3_names_it(self):
        self.assertEqual(runtime.thread_slice(self.record), "app-t3code-agents-t0123456789abcdef0123.slice")
        other = {"root": "/x", "workspace": {"id": "not-a-t3-key"}}
        self.assertRegex(runtime.thread_slice(other), r"^app-t3code-agents-t[0-9a-f]{20}\.slice$")

    def test_each_thread_keeps_a_host_address_of_its_own(self):
        records = []
        for name in ["first", "second"]:
            record = {"version": 1, "root": str(self.base / name), "home": str(self.home)}
            runtime.record_path(record["root"]).parent.mkdir(parents=True, exist_ok=True)
            runtime.write_text(runtime.record_path(record["root"]), json.dumps(record) + "\n")
            records.append(record)
        # Both hash to the same slot, so the second takes the next one.
        with patch.object(workspaces, "first_slot", return_value=0):
            first = workspaces.network_address(runtime, records[0])
            second = workspaces.network_address(runtime, records[1])
        self.assertEqual((first, second), ("127.64.0.1", "127.64.0.2"))
        self.assertEqual(json.loads(runtime.record_path(records[1]["root"]).read_text())["network"],
                         {"address": "127.64.0.2"})
        # Kept: a later call reads it back, whichever slot comes first then.
        self.assertEqual(workspaces.network_address(runtime, {"root": records[1]["root"]}), "127.64.0.2")


if __name__ == "__main__":
    unittest.main()
