import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import agent_exec as runtime


class ProjectEnvironmentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        shells = self.base / "shells"
        shells.mkdir()
        for name in ["bash", "sh"]:
            (shells / name).touch()
        self.baseline = self.base / "launcher-baseline"
        (self.baseline / "bin").mkdir(parents=True)
        for name in ["nix", "nix-build", "jj"]:
            (self.baseline / "bin" / name).touch()
        environment = patch.dict(runtime.os.environ, {"AGENT_EXEC_REAL_BASH": "/bin/bash",
                                                      "AGENT_EXEC_SHELLS": str(shells),
                                                      "AGENT_EXEC_BASE_PROFILE": str(self.baseline)})
        environment.start()
        self.addCleanup(environment.stop)
        self.state = patch.object(runtime, "STATE", self.base / "state")
        self.state.start()
        self.addCleanup(self.state.stop)
        share = patch.object(runtime, "SHARE", self.base / "share")
        share.start()
        self.addCleanup(share.stop)
        self.bridge = patch.object(runtime, "ensure_bridge")
        self.bridge.start()
        self.addCleanup(self.bridge.stop)

    def register(self, root, project_id=None):
        """A separate project's registration, as earlier versions wrote it."""
        root.mkdir(parents=True, exist_ok=True)
        record = {"version": 1, "root": str(root), "home": str(Path.home()), "projectId": project_id}
        runtime.project_state(record).mkdir(parents=True, exist_ok=True)
        runtime.record_path(root).parent.mkdir(parents=True, exist_ok=True)
        runtime.write_text(runtime.record_path(root), json.dumps(record) + "\n")
        return record

    def test_managed_login_startup_restores_project_tools_and_preserves_custom_files(self):
        startup = self.base / ".bash_profile"
        startup.write_text('export PATH="/run/agent-exec-bin:$PATH"\n')
        runtime.update_shell_startup(startup)
        tools = self.base / "tools"
        tools.mkdir()
        executable = tools / "project-tool"
        executable.write_text("#!/bin/sh\necho project-tool\n")
        executable.chmod(0o755)
        result = subprocess.run(["bash", "--noprofile", "--norc", "-c",
                                 'PATH=/usr/bin:/bin; source "$1"; command -v project-tool', "test", str(startup)],
                                env={**runtime.os.environ, "AGENT_EXEC_ENVIRONMENT_PATH": str(tools)},
                                capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), str(executable))
        startup.write_text("# user-managed startup\n")
        runtime.update_shell_startup(startup)
        self.assertEqual(startup.read_text(), "# user-managed startup\n")

    def test_the_hosts_share_is_bound_as_it_is_where_the_host_has_one(self):
        record = self.register(self.base / "project")
        with patch.object(runtime.os, "execvp") as execute:
            runtime.launch(record, record["root"], ["true"])
        self.assertNotIn(str(self.base / "share"), execute.call_args.args[1])
        (self.base / "share").mkdir()
        with patch.object(runtime.os, "execvp") as execute:
            runtime.launch(record, record["root"], ["true"])
        args = execute.call_args.args[1]
        share = args.index(str(self.base / "share"))
        self.assertEqual(args[share - 1:share + 2], ["--bind", str(self.base / "share"), str(self.base / "share")])
        self.assertNotIn("AGENT_SHARE_URL", args)

    def test_t3_device_cli_path_runs_the_capability_wrapper(self):
        record = self.register(self.base / "project")
        t3_home = Path(record["home"]) / ".t3"
        # Earlier releases left a read-only mount point placeholder here.
        target = (runtime.project_state(record) / "home/.t3"
                  / "userdata/device/bin/agent-device")
        target.parent.mkdir(parents=True)
        target.touch(0o444)
        with patch.dict(runtime.os.environ, {"T3CODE_HOME": str(t3_home)}), \
                patch.object(runtime.os, "execvp"):
            runtime.launch(record, record["root"], ["true"])
        self.assertIn("capability agent-device", target.read_text())
        self.assertTrue(runtime.os.access(target, runtime.os.X_OK))

    def test_user_settings_mount_read_only_without_host_repository_state(self):
        record = self.register(self.base / "project")
        home = self.base / "home"
        record["home"] = str(home)
        settings = home / ".config/jj"
        settings.mkdir(parents=True)
        (settings / "config.toml").write_text('[user]\nname = "Test"\n')
        (settings / "repos").mkdir()
        (settings / "workspaces").mkdir()
        (home / ".config/git").mkdir()
        with patch.object(runtime.os, "execvp") as execute:
            runtime.launch(record, record["root"], ["true"])
        args = execute.call_args.args[1]
        self.assertEqual(args[args.index(str(home / ".config/git")) - 1], "--ro-bind")
        self.assertIn(str(settings / "config.toml"), args)
        self.assertNotIn(str(settings), args)
        self.assertNotIn(str(settings / "repos"), args)
        self.assertNotIn(str(settings / "workspaces"), args)
        self.assertTrue((runtime.project_state(record) / "home/.config/jj").is_dir())

    def test_registration_follows_descendants_not_siblings(self):
        root = self.base / "project"
        record = self.register(root, "p1")
        (root / "src").mkdir()
        self.assertEqual(runtime.lookup(root / "src"), record)
        self.assertIsNone(runtime.lookup(self.base / "project-other"))

    def test_service_process_reenters_environment_and_names_are_project_scoped(self):
        record = self.register(self.base / "project")
        command = runtime.service_command(
            record, ["run", "preview", "--port", "auto", "--", "node", "app.js"]
        )
        self.assertTrue(command[2].startswith("px-"))
        self.assertEqual(
            command[-7:],
            [runtime.LAUNCHER, "exec", "--cwd", record["root"], "--", "node", "app.js"],
        )
        self.assertEqual(
            runtime.service_command(record, ["stop", "preview"])[2], command[2]
        )
        outside = self.base / "outside"
        outside.mkdir()
        (Path(record["root"]) / "escape").symlink_to(outside)
        with self.assertRaises(ValueError):
            runtime.service_command(
                record,
                [
                    "run",
                    "preview",
                    "--cwd",
                    str(Path(record["root"]) / "escape"),
                    "--",
                    "pwd",
                ],
            )

    def test_service_output_uses_guest_paths_and_ports(self):
        record = self.register(self.base / "project")
        record["workspace"] = {"visibleRoot": "/home/agent/project"}
        metadata = {"port": 19016, "command": ["agent-exec", "workspace-service", "--cwd", record["root"], "--port", "3000", "--", "node", "server.mjs"]}
        output = runtime.service_output(record, ["inspect", "preview"], metadata,
            f"  port:      19016\n  cwd:       {record['root']}\n  url: https://preview.example\n")
        self.assertIn("port:      3000", output)
        self.assertIn("cwd:       /home/agent/project", output)
        self.assertIn("https://preview.example", output)
        self.assertNotIn("19016", output)
        self.assertNotIn(record["root"], output)
        self.assertIn("agent-service verify", output)
        self.assertEqual(runtime.service_output(record, ["logs", "preview"], metadata, "raw process output"), "raw process output")

    def test_credentials_keep_native_storage_and_claude_history_is_masked(self):
        record = self.register(self.base / "project")
        home = self.base / "home"
        record["home"] = str(home)
        codex = home / ".codex"
        claude = home / ".claude"
        codex.mkdir(parents=True)
        claude.mkdir()
        (codex / "auth.json").write_text("test-credential")
        (claude / ".credentials.json").write_text("test-credential")
        (claude / "projects").mkdir()
        with (
            patch.dict(runtime.os.environ, {"CODEX_HOME": str(codex)}),
            patch.object(runtime.os, "execvp") as execute,
        ):
            runtime.launch(record, record["root"], ["true"])
        args = execute.call_args.args[1]
        index = args.index(str(codex / "auth.json"))
        self.assertEqual(args[index - 1], "--bind")
        private = runtime.project_state(record)
        self.assertFalse(
            (private / "codex" / runtime.identity(codex) / "auth.json").exists()
        )
        self.assertIn(str(private / "home/.claude/projects"), args)
        self.assertEqual((claude / ".credentials.json").read_text(), "test-credential")

    def test_workspace_secrets_stay_out_of_the_command_line(self):
        record = self.register(self.base / "project")
        record["home"] = str(self.base / "home")
        record["workspace"] = {
            "profile": "familiar",
            "baseProfile": str(self.base / "baseline"),
            "sourceRoot": str(self.base / "source"),
            "visibleRoot": str(self.base / "home/project"),
        }
        launched = {}

        def run_scope(args, unit, fds):
            environment_fd = int(args[args.index("--args") + 1])
            self.assertIn(environment_fd, fds)
            launched["args"] = args
            launched["environment"] = os.read(environment_fd, 1 << 20).decode().split("\0")
            return 0

        secret = "sk-ant-test-secret"
        with (
            patch.dict(runtime.os.environ, {
                "ANTHROPIC_AUTH_TOKEN": secret,
                "AGENT_EXEC_DEVENV": "/bin/true",
            }),
            patch.object(runtime.workspaces, "ensure_network", return_value=[]),
            patch.object(runtime.workspaces, "ensure_process_namespace",
                         return_value={"pid": os.getpid(), "runtime": "/tmp/runtime"}),
            patch.object(runtime.workspaces, "provider_config"),
            patch.object(runtime.workspaces, "run_scope", side_effect=run_scope),
            patch.object(runtime.home_layer, "ensure", return_value=self.base / "home-view"),
        ):
            runtime.launch(record, record["root"], ["true"])
        self.assertNotIn(secret, " ".join(launched["args"]))
        environment = launched["environment"]
        token = environment.index("ANTHROPIC_AUTH_TOKEN")
        self.assertEqual(environment[token - 1 : token + 2], ["--setenv", "ANTHROPIC_AUTH_TOKEN", secret])
        # bwrap applies --clearenv before the descriptor's --setenv arguments.
        self.assertLess(launched["args"].index("--clearenv"), launched["args"].index("--args"))

    def antigravity_profile(self):
        profile = self.base / "home/.t3/userdata/providers/antigravity" / ("a" * 64)
        acp = profile / "antigravity-acp"
        (acp / "conversations").mkdir(parents=True)
        (acp / "bin").mkdir()
        (acp / "settings.json").write_text("{}")
        (acp / "antigravity-oauth-token").write_text("token")
        (profile / "config").mkdir()
        (profile / "AGENTS.md").symlink_to(self.base / "home/.gemini/AGENTS.md")
        (self.base / "home/.gemini").mkdir()
        (self.base / "home/.gemini/AGENTS.md").write_text("rules")
        return profile

    def test_only_an_antigravity_launch_gets_its_profile(self):
        record = self.register(self.base / "project")
        record["home"] = str(self.base / "home")
        profile = self.antigravity_profile()
        with (
            patch.dict(runtime.os.environ, {"GEMINI_HOME": str(profile)}),
            patch.object(runtime.os, "execvp") as execute,
        ):
            runtime.launch(record, record["root"], ["true"])
        self.assertNotIn(str(profile), execute.call_args.args[1])
        self.assertNotIn(str(self.base / "home/.gemini/AGENTS.md"), execute.call_args.args[1])

    def test_antigravity_shares_only_what_t3_reads_and_keeps_host_configuration_read_only(self):
        record = self.register(self.base / "project")
        home = self.base / "home"
        record["home"] = str(home)
        profile = runtime.antigravity_profile(str(self.antigravity_profile()))
        acp = profile / "antigravity-acp"
        executable = home / ".local/bin/agy"
        executable.parent.mkdir(parents=True)
        executable.touch(mode=0o755)
        gemini = home / ".gemini"
        rules = gemini / "config/rules"
        skills = gemini / "config/skills"
        cli_skills = gemini / "antigravity-cli/skills"
        for directory in (rules, skills, cli_skills):
            directory.mkdir(parents=True)
        (gemini / "GEMINI.md").touch()
        (gemini / "config/mcp_config.json").write_text("{}")
        with (
            patch.object(runtime.os, "execvp") as execute,
            patch.object(runtime.os, "set_inheritable") as inherit,
        ):
            runtime.launch(record, record["root"], [str(executable)], antigravity=profile)
        args = execute.call_args.args[1]
        args = args[:args.index("--chdir")]

        def mount(target):
            index = len(args) - 1 - args[::-1].index(str(target))
            return args[index - 2 : index + 1]

        for target in (executable, rules, skills, cli_skills, gemini / "GEMINI.md", gemini / "config/mcp_config.json"):
            self.assertEqual(mount(target), ["--ro-bind", str(target), str(target)])
        tmpfs = args.index("--tmpfs", args.index(str(home)))
        # Over the private home, which hides the rest of the host's.
        self.assertEqual(args[tmpfs - 2 : tmpfs + 2], ["--perms", "0700", "--tmpfs", str(profile)])
        self.assertEqual(mount(profile / "config"), ["--ro-bind", str(profile / "config"), str(profile / "config")])
        self.assertEqual(mount(profile / "AGENTS.md"), ["--symlink", str(home / ".gemini/AGENTS.md"), str(profile / "AGENTS.md")])
        self.assertEqual(mount(acp / "settings.json"), ["--ro-bind", str(acp / "settings.json"), str(acp / "settings.json")])
        project = acp / "projects" / runtime.identity(record["root"]) / "antigravity-acp"
        for name in runtime.ANTIGRAVITY_SHARED:
            self.assertEqual(mount(acp / name), ["--bind", str(project / name), str(acp / name)])
        self.assertTrue((project / "log/t3").is_dir())
        # agy's own runtime state, such as the helper it runs from bin, stays on the tmpfs.
        self.assertNotIn(str(acp / "bin"), args)
        token = args.index(str(acp / "antigravity-oauth-token"))
        self.assertEqual(args[token - 4 : token - 1], ["--perms", "0600", "--file"])
        fd = int(args[token - 1])
        self.assertEqual(os.read(fd, 100), b"token")
        self.assertIn((fd, True), [call.args for call in inherit.call_args_list])

    def test_antigravity_projects_persist_separately_and_helpers_share_no_sessions(self):
        profile = self.antigravity_profile()
        acp = profile / "antigravity-acp"
        (acp / "conversations").mkdir(exist_ok=True)
        (acp / "conversations/old.db").write_text("resume")
        (acp / "conversations/other.db").write_text("unrelated")
        for key in ["a" * 20, "b" * 20, None]:
            args, fds = [], []
            runtime.bind_antigravity(args, profile, fds, key, helper=key is None,
                                     resume="old" if key == "a" * 20 else None)
            for fd in fds:
                os.close(fd)
            if key is None:
                self.assertNotIn("--bind", args)
                continue
            folder = acp / "projects" / key / "antigravity-acp/conversations"
            self.assertIn(str(folder), args)
            self.assertEqual((folder / "old.db").exists(), key == "a" * 20)
            self.assertFalse((folder / "other.db").exists())

    def test_antigravity_retries_incomplete_imports_without_replacing_project_data(self):
        acp = self.antigravity_profile() / "antigravity-acp"
        project = acp / "projects" / ("a" * 20) / "antigravity-acp"
        for name in runtime.ANTIGRAVITY_SHARED:
            (project / name).mkdir(parents=True)
        (acp / "brain/old").mkdir(parents=True)
        (acp / "brain/old/history").write_text("complete")
        (acp / "conversations/old.db").write_text("database")

        def interrupt(source, target, **kwargs):
            if source.is_dir():
                target.mkdir()
                target /= "history"
            target.write_text("partial")
            raise OSError("disk full")

        for operation, name in [("copytree", "brain/old"), ("copy2", "conversations/old.db")]:
            with patch.object(shutil, operation, interrupt), self.assertRaisesRegex(OSError, "disk full"):
                runtime.import_antigravity_session(acp, project, "old")
            self.assertFalse((project / name).exists())
        self.assertFalse((project / "brain/old").exists())
        (acp / "brain/old/history").write_text("new history")
        (acp / "conversations/old.db").write_text("new database")
        runtime.import_antigravity_session(acp, project, "old")
        self.assertEqual((project / "brain/old/history").read_text(), "new history")
        (project / "brain/old/history").write_text("newer")
        runtime.import_antigravity_session(acp, project, "old")
        self.assertEqual((project / "brain/old/history").read_text(), "newer")
        self.assertEqual((acp / "brain/old/history").read_text(), "new history")
        self.assertEqual((project / "conversations/old.db").read_text(), "new database")

    def test_antigravity_retries_an_interrupted_import_from_the_current_source(self):
        acp = self.antigravity_profile() / "antigravity-acp"
        project = acp / "projects" / ("a" * 20) / "antigravity-acp"
        for name in runtime.ANTIGRAVITY_SHARED:
            (project / name).mkdir(parents=True)
        (acp / "brain/old").mkdir(parents=True)
        history = acp / "brain/old/history"
        database = acp / "conversations/old.db"
        history.write_text("first history")
        database.write_text("first database")
        copy = shutil.copy2

        def change_source(*args, **kwargs):
            result = copy(*args, **kwargs)
            history.write_text("second history")
            database.write_text("second database")
            return result

        with patch.object(shutil, "copy2", change_source), self.assertRaisesRegex(ValueError, "changed"):
            runtime.import_antigravity_session(acp, project, "old")
        self.assertFalse((project / "brain/old").exists())
        self.assertFalse((project / "conversations/old.db").exists())

        rename = Path.rename

        def interrupt(source, target):
            if target == project / "conversations/old.db":
                raise OSError("interrupted")
            return rename(source, target)

        with patch.object(Path, "rename", interrupt), self.assertRaisesRegex(OSError, "interrupted"):
            runtime.import_antigravity_session(acp, project, "old")
        self.assertEqual((project / "brain/old/history").read_text(), "second history")
        history.write_text("third history")
        database.write_text("third database")
        (acp / "conversations/old.db-wal").write_text("new reply")
        runtime.import_antigravity_session(acp, project, "old")
        self.assertEqual((project / "brain/old/history").read_text(), "third history")
        self.assertEqual((project / "conversations/old.db").read_text(), "third database")
        self.assertEqual((project / "conversations/old.db-wal").read_text(), "new reply")

    def test_antigravity_rechecks_an_installed_session_until_the_server_claims_it(self):
        acp = self.antigravity_profile() / "antigravity-acp"
        project = acp / "projects" / ("a" * 20) / "antigravity-acp"
        for name in runtime.ANTIGRAVITY_SHARED:
            (project / name).mkdir(parents=True)
        source = acp / "conversations/old.db"
        installed = project / "conversations/old.db"
        source.write_text("first")
        runtime.import_antigravity_session(acp, project, "old")
        source.write_text("later")
        runtime.import_antigravity_session(acp, project, "old")
        self.assertEqual(installed.read_text(), "later")
        wal = project / "conversations/old.db-wal"
        wal.write_text("project write")
        source.write_text("concurrent work")
        with self.assertRaises(ValueError):
            runtime.import_antigravity_session(acp, project, "old")
        self.assertEqual(installed.read_text(), "later")
        self.assertEqual(wal.read_text(), "project write")
        wal.unlink()
        installed.write_text("project work")
        with self.assertRaises(ValueError):
            runtime.import_antigravity_session(acp, project, "old")
        self.assertEqual(installed.read_text(), "project work")
        (acp / "session-projects").mkdir()
        (acp / "session-projects/old").write_text(project.parent.name)
        runtime.import_antigravity_session(acp, project, "old")
        self.assertEqual(installed.read_text(), "project work")

    def test_antigravity_keeps_roster_progress_and_later_instructions_without_a_launch(self):
        acp = self.antigravity_profile() / "antigravity-acp"
        (acp / "conversations/old.db").touch()
        brain = acp / "brain"
        parent = brain / "old/.system_generated"
        (parent / "swarm").mkdir(parents=True)
        (parent / "subagents").mkdir()
        (parent / "swarm/members.json").write_text(json.dumps({"members": {
            "active": {"conversation_id": "rostered", "wake_mode": "working"},
            "other": {"conversation_id": "assigned"},
            "leader": {"conversation_id": "leader", "role": "coordinator"},
            "bad": {"conversation_id": "../unrelated"},
        }}))
        transcript = Path(".system_generated/logs/transcript.jsonl")
        for worker in ("rostered", "leader", "assigned", "unrelated"):
            (brain / worker / transcript).parent.mkdir(parents=True)
            (brain / worker / transcript).write_text('{"step_index":7}')
            (brain / worker / "private").write_text("unrelated")
        (acp / "session-projects").mkdir()
        (acp / "session-projects/assigned").write_text("b" * 20)
        (parent / "subagents/bound.json").write_text('{"conversationId":"bound"}')
        instruction = Path("bound/.system_generated/messages/next.json")
        (brain / instruction).parent.mkdir(parents=True)
        (brain / instruction).write_text('{"sender":"old","timestamp":"2026-12-01T10:01:00Z"}')
        key = "a" * 20
        fds = []
        runtime.bind_antigravity([], acp.parent, fds, key, resume="old")
        for fd in fds:
            self.addCleanup(os.close, fd)
        saved = acp / "projects" / key / "antigravity-acp/brain"
        self.assertEqual(sorted(entry.name for entry in saved.iterdir()), ["bound", "old", "rostered"])
        self.assertEqual((saved / "rostered" / transcript).read_text(), '{"step_index":7}')
        self.assertFalse((saved / "rostered/private").exists())
        self.assertEqual((saved / instruction).read_text(), (brain / instruction).read_text())

    def test_antigravity_imports_only_detached_inboxes_with_a_matching_launch(self):
        acp = self.antigravity_profile() / "antigravity-acp"
        (acp / "conversations/old.db").touch()
        records = acp / "brain/old/.system_generated/subagents"
        records.mkdir(parents=True)
        for child in ("worker", "unrelated", "assigned", "linked"):
            (records / (child + ".json")).write_text(json.dumps({"conversationId": child}))
            inbox = acp / "brain" / child / ".system_generated/messages"
            inbox.mkdir(parents=True)
            (inbox / "launch.json").write_text(json.dumps({
                "sender": "other" if child == "unrelated" else "old",
                "sourceMetadata": {"tool": {"toolCall": {"id": "call", "name": "invoke_subagent"}}},
            }))
        (acp / "session-projects").mkdir()
        (acp / "session-projects/assigned").write_text("b" * 20)
        (records / "linked.json").unlink()
        (records / "linked.json").symlink_to(records / "worker.json")
        key = "a" * 20
        fds = []
        runtime.bind_antigravity([], acp.parent, fds, key, resume="old")
        for fd in fds:
            self.addCleanup(os.close, fd)
        brain = acp / "projects" / key / "antigravity-acp/brain"
        self.assertEqual(sorted(entry.name for entry in brain.iterdir()), ["old", "worker"])
        self.assertTrue((brain / "worker/.system_generated/messages/launch.json").is_file())

    def test_antigravity_uses_only_the_account_selected_by_the_session_marker(self):
        profile = self.antigravity_profile()
        acp = profile / "antigravity-acp"
        legacy = acp / "antigravity-oauth-token"
        unified = acp / "antigravity-oauth-token-unified"
        marker = acp / "antigravity-oauth-token-unified-session"
        unified.write_text("active")
        marker.touch()

        def sign_in_files():
            args, fds = [], []
            runtime.bind_antigravity(args, profile, fds, "a" * 20)
            for fd in fds:
                self.addCleanup(os.close, fd)
            return {Path(args[i + 2]) for i, arg in enumerate(args) if arg == "--file"}

        with patch.dict(os.environ, {"AGY_UNIFIED_LOGIN": "off"}):
            self.assertEqual(sign_in_files(), {legacy})
        with patch.dict(os.environ, {"AGY_UNIFIED_LOGIN": ""}):
            self.assertEqual(sign_in_files(), {unified, marker})
            unified.unlink()
            self.assertEqual(sign_in_files(), set())

    def test_the_launcher_refuses_a_profile_t3_does_not_make(self):
        profile = self.antigravity_profile()
        self.assertEqual(runtime.antigravity_profile(str(profile)), profile)
        link = self.base / "home/.t3/userdata/providers/antigravity" / ("b" * 64)
        link.symlink_to(self.base / "home")
        for path in [str(self.base / "home"), str(link), str(profile) + "/", "providers/antigravity/" + "a" * 64]:
            with self.assertRaises(ValueError):
                runtime.antigravity_profile(path)

    def test_exec_refuses_a_directory_without_a_registration(self):
        with (
            patch.object(sys, "argv", ["agent-exec", "exec", "--cwd", str(self.base), "--", "true"]),
            patch.object(runtime.os, "execvpe") as execute,
        ):
            with self.assertRaises(ValueError):
                runtime.main()
        execute.assert_not_called()

    def test_a_workspace_passes_antigravitys_variables_only_to_antigravity(self):
        record = self.register(self.base / "project")
        record["home"] = str(self.base / "home")
        record["workspace"] = {
            "profile": "familiar",
            "baseProfile": str(self.base / "baseline"),
            "sourceRoot": str(self.base / "source"),
            "visibleRoot": str(self.base / "home/project"),
        }
        launched = []

        def run_scope(args, unit, fds):
            environment_fd = int(args[args.index("--args") + 1])
            launched.append(os.read(environment_fd, 1 << 20).decode().split("\0"))
            return 0

        agy = {
            "GEMINI_HOME": str(self.base / "home/.t3/userdata/providers/antigravity" / ("a" * 64)),
            "SSH_CONNECTION": "127.0.0.1 0 127.0.0.1 0",
            "AGY_ACP_FORCE_FILE_STORAGE": "1",
        }
        with (
            patch.dict(runtime.os.environ, {"AGENT_EXEC_DEVENV": "/bin/true"}),
            patch.object(runtime.workspaces, "ensure_network", return_value=[]),
            patch.object(runtime.workspaces, "ensure_process_namespace",
                         return_value={"pid": os.getpid(), "runtime": "/tmp/runtime"}),
            patch.object(runtime.workspaces, "provider_config"),
            patch.object(runtime.workspaces, "run_scope", side_effect=run_scope),
            patch.object(runtime.home_layer, "ensure", return_value=self.base / "home-view"),
        ):
            with patch.dict(runtime.os.environ, agy):
                runtime.launch(record, record["root"], ["agy"], antigravity=self.antigravity_profile())
            with patch.dict(runtime.os.environ, agy):
                runtime.launch(record, record["root"], ["bash"])
        for key, value in agy.items():
            index = launched[0].index(key)
            self.assertEqual(launched[0][index - 1 : index + 2], ["--setenv", key, value])
        for key in agy:
            self.assertNotIn(key, launched[1])

    def test_exec_confines_a_command_only_when_asked(self):
        self.register(self.base / "project")
        for flags in [[], ["--own-processes"]]:
            argv = ["agent-exec", *flags, "exec", "--cwd", str(self.base / "project"), "--", "true"]
            with (
                patch.object(sys, "argv", argv),
                patch.dict(runtime.os.environ),
                patch.object(runtime, "launch", return_value=0) as launch,
            ):
                runtime.os.environ.pop("AGENT_EXEC_INSIDE", None)
                runtime.main()
            self.assertEqual(launch.call_args.kwargs["own_processes"], bool(flags))

    def test_a_workspace_confines_a_command_unless_the_host_turned_that_off(self):
        record = self.register(self.base / "project")
        record["home"] = str(self.base / "home")
        record["workspace"] = {
            "profile": "familiar",
            "baseProfile": str(self.base / "baseline"),
            "sourceRoot": str(self.base / "source"),
            "visibleRoot": str(self.base / "home/project"),
        }
        launcher, off = self.base / "own-processes", self.base / "own-processes.off"
        launched = []

        def run_scope(args, unit, fds):
            launched.append(args[args.index("activate") + 2:])
            return 0

        with (
            patch.dict(runtime.os.environ, {"AGENT_EXEC_DEVENV": "/bin/true"}),
            patch.object(runtime, "OWN_PROCESSES", launcher),
            patch.object(runtime, "OWN_PROCESSES_OFF", off),
            patch.object(runtime.workspaces, "ensure_network", return_value=[]),
            patch.object(runtime.workspaces, "ensure_process_namespace",
                         return_value={"pid": os.getpid(), "runtime": "/tmp/runtime"}),
            patch.object(runtime.workspaces, "provider_config"),
            patch.object(runtime.workspaces, "run_scope", side_effect=run_scope),
            patch.object(runtime.home_layer, "ensure", return_value=self.base / "home-view"),
        ):
            def launch(**options):
                runtime.launch(record, record["root"], ["agent", "--flag"], **options)

            launch(own_processes=True)
            launcher.touch()
            launch(own_processes=True)
            launch()
            off.touch()
            launch(own_processes=True)
        plain = ["agent", "--flag"]
        self.assertEqual(launched, [plain, [str(launcher), *plain], plain, plain])

    def test_a_retained_workspace_runs_the_launchers_nix_over_its_pinned_baseline(self):
        record = self.register(self.base / "project")
        record["home"] = str(self.base / "home")
        record["workspace"] = {
            "profile": "familiar",
            "baseProfile": str(self.base / "older-baseline"),
            "sourceRoot": str(self.base / "source"),
            "visibleRoot": str(self.base / "home/project"),
        }
        with (
            patch.dict(runtime.os.environ, {"AGENT_EXEC_DEVENV": "/bin/true"}),
            patch.object(runtime.workspaces, "ensure_network", return_value=[]),
            patch.object(runtime.workspaces, "ensure_process_namespace",
                         return_value={"pid": os.getpid(), "runtime": "/tmp/runtime"}),
            patch.object(runtime.workspaces, "provider_config"),
            patch.object(runtime.workspaces, "run_scope", return_value=0),
            patch.object(runtime.home_layer, "ensure", return_value=self.base / "home-view"),
        ):
            runtime.launch(record, record["root"], ["true"])
        # /run/agent-exec-bin comes before the pinned baseline on the workspace's PATH.
        bin_dir = runtime.project_state(record) / "bin"
        for name in ["nix", "nix-build"]:
            self.assertEqual(os.readlink(bin_dir / name), str(self.baseline / "bin" / name))
        self.assertFalse((bin_dir / "jj").exists())

    def test_ssh_config_includes_are_owned_and_cycles_terminate(self):
        home = self.base / "home"
        ssh = home / ".ssh"
        fragments = ssh / "fragments"
        fragments.mkdir(parents=True)
        config = ssh / "config"
        included = fragments / "fleet.conf"
        config.write_text("Include fragments/*.conf\n")
        included.write_text("Include config\nHost example\n  HostName example.test\n")
        state = self.base / "ssh-state"
        state.mkdir()
        args = []
        runtime.bind_ssh_configs(args, state, home)
        for source in (config, included):
            index = args.index(str(source.resolve()))
            owned = Path(args[index - 1])
            self.assertEqual(owned.read_text(), source.read_text())
            self.assertEqual(owned.stat().st_mode & 0o777, 0o600)
            self.assertEqual(args.count(str(source.resolve())), 1)

    def test_ssh_multiplexing_sockets_under_readonly_ssh_directory_are_disabled(self):
        home = self.base / "home"
        ssh = home / ".ssh"
        ssh.mkdir(parents=True)
        config = ssh / "config"
        config.write_text("Host github-haukeee\n  ControlPath none\n\nHost *\n  ControlMaster auto\n"
                          "  ControlPath ~/.ssh/control-%C\n  ControlPersist 10m\n  IdentityFile ~/.ssh/id_ed25519\n")
        state = self.base / "ssh-state"
        state.mkdir()
        args = []
        runtime.bind_ssh_configs(args, state, home)
        owned = Path(args[args.index(str(config.resolve())) - 1])
        self.assertEqual(owned.read_text(), config.read_text().replace("ControlPath ~/.ssh/control-%C", "ControlPath none"))

    def test_atomic_instruction_refresh_replaces_readonly_mount_placeholder(self):
        target = self.base / "AGENTS.md"
        target.touch(mode=0o444)
        runtime.write_text(target, "global and runtime instructions")
        self.assertEqual(target.read_text(), "global and runtime instructions")

    def test_tool_link_refresh_replaces_garbage_collected_target(self):
        link = self.base / "claude"
        link.symlink_to(self.base / "collected-store-path")
        current = self.base / "current-claude"
        current.touch()
        runtime.write_symlink(link, current)
        self.assertEqual(link.readlink(), current)

    def test_unions_start_with_the_hard_open_file_limit(self):
        # Through a thread's home, Nix holds every pack of its tarball cache open, thousands of them.
        soft, hard = runtime.resource.getrlimit(runtime.resource.RLIMIT_NOFILE)
        self.addCleanup(runtime.resource.setrlimit, runtime.resource.RLIMIT_NOFILE, (soft, hard))
        runtime.resource.setrlimit(runtime.resource.RLIMIT_NOFILE, (min(1024, hard), hard))
        with patch.object(runtime.subprocess, "Popen",
                          side_effect=lambda _: runtime.resource.getrlimit(runtime.resource.RLIMIT_NOFILE)):
            limit = runtime.start_union("cow", self.base / "layer", self.base / "home", self.base / "mount")
        self.assertEqual(limit, (hard, hard))

    def test_a_shell_that_activation_starts_does_not_activate_again(self):
        # On 09.12. a `#!/bin/sh` git on the tools' PATH started activation, which ran that git again,
        # until about 6,300 activations filled the host's memory.
        repository = self.base / "project"
        tools = self.base / "tools"
        tools.mkdir()
        bash, git = shutil.which("bash"), shutil.which("git")
        log = self.base / "reentries"
        # The environment's /bin/sh. A shell that activation re-entered in stops the loop here.
        shell = self.base / "sh"
        launcher = Path(runtime.__file__).resolve()
        shell.write_text(f"""#!{bash}
[ -z "${{IN_ACTIVATION_TOOL-}}" ] || {{ echo "$*" >> {shlex.quote(str(log))}; exit 97; }}
export IN_ACTIVATION_TOOL=1
exec {shlex.quote(sys.executable)} {shlex.quote(str(launcher))} activate -- sh "$@"
""")
        (tools / "git").write_text(f"#!{shell}\nexec {shlex.quote(git)} \"$@\"\n")
        (tools / "nix").write_text(f"#!{bash}\nexit 1\n")
        for script in [shell, tools / "git", tools / "nix"]:
            script.chmod(0o755)
        repository.mkdir()
        (repository / "flake.nix").write_text("{ outputs = _: { }; }")
        # A runner inside an environment must not lend the test its own launcher controls, and a
        # runner inside a git hook must not point the test's git at its own repository (GIT_DIR).
        inherited = {name: value for name, value in os.environ.items()
                     if not name.startswith(("AGENT_EXEC_", "GIT_")) and name != "DEVENV_TASK_OUTPUT_FILE"}
        for command in [["init", "-q"], ["add", "flake.nix"],
                        ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "flake"]]:
            subprocess.run([git, "-C", str(repository), *command], check=True, env=inherited)
        base_path = str(tools) + os.pathsep + os.environ["PATH"]
        result = subprocess.run(
            [sys.executable, launcher, "activate", "--", "sh", "-c", "echo ran"],
            cwd=repository, capture_output=True, text=True, timeout=60,
            env={**inherited,
                 "PATH": base_path, "AGENT_EXEC_ROOT": str(repository),
                 "AGENT_EXEC_TOOL_CACHE": str(self.base / "cache"),
                 "AGENT_EXEC_SHARED_TOOL_CACHE": str(self.base / "shared"),
                 "AGENT_EXEC_BASE_PATH": base_path, "AGENT_EXEC_REAL_BASH": bash},
        )
        self.assertEqual(result.stdout, "ran\n", result.stderr)
        self.assertFalse(log.exists(), log.exists() and log.read_text())


if __name__ == "__main__":
    unittest.main()
