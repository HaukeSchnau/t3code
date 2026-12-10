import contextlib
import fcntl
import io
import itertools
import json
import os
from pathlib import Path
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import agent_exec
import devenv_environment
import project_files
import workspaces


class DevenvEnvironmentTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def progressing(self):
        """Report CPU progress at every check, so a short child on a loaded host never hits the budget."""
        cpu_seconds = itertools.count()
        return patch.object(devenv_environment, "tree_cpu_seconds", side_effect=lambda _: next(cpu_seconds))

    def test_evaluation_snapshot_keeps_committed_wal_data_and_independent_writes(self):
        source = self.root / "source.sqlite"
        destination = self.root / "other/cache.sqlite"
        with contextlib.closing(sqlite3.connect(source)) as db:
            db.execute("pragma journal_mode=wal")
            db.execute("create table observations (value text)")
            db.execute("insert into observations values ('committed')")
            db.commit()
            db.execute("insert into observations values ('uncommitted')")
            devenv_environment.snapshot_evaluation_cache(source, destination)
            with contextlib.closing(sqlite3.connect(destination)) as copied, copied:
                self.assertEqual(copied.execute("select value from observations").fetchall(), [("committed",)])
                copied.execute("delete from observations")
            self.assertEqual(db.execute("select count(*) from observations").fetchone()[0], 2)

    def test_seed_never_overwrites_existing_workspace_cache(self):
        database = self.root / ".devenv/nix-eval-cache.db"
        database.parent.mkdir()
        database.write_bytes(b"private workspace state")
        with patch.object(devenv_environment, "snapshot_evaluation_cache") as snapshot:
            self.assertIsNone(devenv_environment.seed_evaluation_cache(self.root, {
                "AGENT_EXEC_SHARED_DEVENV_CACHE": str(self.root / "shared"),
            }))
        snapshot.assert_not_called()
        self.assertEqual(database.read_bytes(), b"private workspace state")

    def test_invalid_snapshot_falls_back_without_creating_a_local_database(self):
        source = self.root / "bad.sqlite"
        source.write_bytes(b"not a database")
        destination = self.root / "cache/local.sqlite"
        with contextlib.redirect_stderr(io.StringIO()):
            devenv_environment.snapshot_evaluation_cache(source, destination)
        self.assertFalse(destination.exists())
        self.assertEqual(list(destination.parent.iterdir()), [])

    def test_nearest_definition_and_explicit_repair_selection(self):
        nested = self.root / "packages/app"
        nested.mkdir(parents=True)
        (self.root / "devenv.nix").touch()
        (nested / "flake.nix").touch()
        select = devenv_environment.definition
        self.assertEqual(select(self.root, nested), (nested, "flake"))
        (nested / "devenv.nix").touch()
        self.assertEqual(select(self.root, nested), (nested, "devenv"))
        self.assertEqual(select(self.root, nested, "flake"), (nested, "flake"))
        self.assertEqual(select(self.root, nested, "baseline"), (self.root, "baseline"))
        (nested / "flake.nix").unlink()
        with self.assertRaisesRegex(ValueError, "No flake environment"):
            select(self.root, nested, "flake")

    def test_failed_setup_shows_nixs_final_error_and_keeps_the_whole_output(self):
        (self.root / "devenv.lock").write_text("{}")
        cache = self.root / "cache"
        # devenv prefixes each line of Nix's trace with a coloured marker.
        trace = ("\x1b[31m \x1b[0m    error: an inner frame's error\n"
                 + "\x1b[31m \x1b[0m    … while evaluating a frame\n" * 500
                 + "\x1b[31m \x1b[0m    error: looking up directory '/source/pkgs/by-name/qe': object not found\n")

        def fail(command, *_):
            return subprocess.CompletedProcess(command, 1, "", trace)

        with patch.dict(os.environ, {"AGENT_EXEC_DEVENV": "/pinned/devenv", "AGENT_EXEC_BWRAP": "/pinned/bwrap",
                                     "AGENT_EXEC_TOOL_CACHE": str(self.root)}), \
                patch.object(devenv_environment, "run_native", side_effect=fail) as native, \
                self.assertRaises(ValueError) as failed:
            devenv_environment.evaluate(self.root, cache, {})
        self.assertEqual(native.call_count, 1)
        self.assertIn("devenv:enterShell", native.call_args.args[0])
        self.assertEqual(str(failed.exception).splitlines(), [
            "devenv tasks run devenv:enterShell --mode all failed with status 1",
            "  error: looking up directory '/source/pkgs/by-name/qe': object not found",
            "Full log: ~/.local/state/agent-environment/cache/error",
            devenv_environment.skip_hint(self.root),
        ])
        self.assertEqual((cache / "error").read_text(), str(failed.exception) + "\n\n" + trace)

    def test_native_evaluation_follows_setup_and_allows_native_lock_creation(self):
        lock = self.root / "devenv.lock"
        shell = self.root / ".devenv/gc/shell"
        shell.parent.mkdir(parents=True)
        shell.touch()
        profile = self.root / "cache/devenv-profile"
        profile.parent.mkdir()
        profile.symlink_to(shell)
        outputs = {"z:last": {"devenv": {"env": {"RESULT": "last"}}},
                   "a:first": {"devenv": {"env": {"RESULT": "first"}}}}
        (self.root / "cache/error").write_text("previous setup failed")
        def run(command, *_):
            lock.write_text('{"native": true}')
            return subprocess.CompletedProcess(command, 0, json.dumps(outputs if "tasks" in command else {"variables": {}}))
        with patch.dict(os.environ, {"AGENT_EXEC_DEVENV": "/pinned/devenv", "AGENT_EXEC_BWRAP": "/pinned/bwrap"}), patch.object(devenv_environment, "run_native", side_effect=run) as native, contextlib.redirect_stderr(io.StringIO()) as diagnostic:
            environment, exports = devenv_environment.evaluate(self.root, self.root / "cache", {"AGENT_EXEC_SETUP_TIMEOUT": "1200"})
        self.assertIn("devenv.lock created from devenv.yaml inputs; review and commit it", diagnostic.getvalue())
        self.assertEqual(exports, {"RESULT": "last"})
        self.assertEqual(environment, {"variables": {}})
        self.assertEqual(json.loads(lock.read_text()), {"native": True})
        calls = native.call_args_list
        self.assertEqual(calls[0].args[0][-5:], ["tasks", "run", "devenv:enterShell", "--mode", "all"])
        self.assertEqual(calls[1].args[0][-2:], ["print-dev-env", "--json"])
        for call in calls:
            args = call.args[0]
            self.assertNotIn("--ro-bind", args)
            self.assertEqual(call.args[2]["AGENT_EXEC_ACTIVATING"], str(self.root))
            self.assertEqual(call.args[3], 1200)
        self.assertFalse((self.root / "cache/current.json").exists())
        self.assertFalse((self.root / "cache/error").exists())

    def test_slow_setup_reports_progress_without_corrupting_json(self):
        diagnostic = io.StringIO()
        command = [sys.executable, "-c", 'import time; print(\'{"ready":\', end="", flush=True); time.sleep(0.12); print("true}")']
        with patch.object(devenv_environment, "PROGRESS_INTERVAL", 0.03), self.progressing(), \
                contextlib.redirect_stderr(diagnostic):
            result = devenv_environment.run_native(command, self.root, dict(os.environ), 2, "running setup")
        self.assertEqual(json.loads(result.stdout), {"ready": True})
        self.assertIn("running setup", diagnostic.getvalue())
        self.assertNotIn("ready", diagnostic.getvalue())

    def test_setup_output_stays_private_and_a_stopped_step_carries_it(self):
        script = 'import sys; print("Running devenv:enterShell", file=sys.stderr); print("{}"); sys.exit(int(sys.argv[1]))'
        for status in [0, 1]:
            with self.progressing(), contextlib.redirect_stderr(io.StringIO()) as diagnostic:
                result = devenv_environment.run_native([sys.executable, "-c", script, str(status)], self.root, dict(os.environ), 2, "running setup")
            self.assertEqual((result.returncode, result.stdout, result.stderr, diagnostic.getvalue()),
                             (status, "{}\n", "Running devenv:enterShell\n", ""))
        slow = [sys.executable, "-c", 'import sys, time; print("pnpm install in progress", file=sys.stderr, flush=True); time.sleep(30)']
        with contextlib.redirect_stderr(io.StringIO()) as diagnostic, self.assertRaises(TimeoutError) as stopped:
            devenv_environment.run_native(slow, self.root, dict(os.environ), 0.3, "running setup")
        self.assertEqual(stopped.exception.setup_output, "pnpm install in progress\n")
        self.assertNotIn("pnpm install in progress", diagnostic.getvalue())

    def test_a_setup_that_times_out_waiting_leaves_the_running_setups_log_alone(self):
        cache = self.root / "cache"
        cache.mkdir()
        (cache / "error").write_text("the running setup's log")
        with (cache / "devenv-entry.lock").open("w") as owner, \
                patch.dict(os.environ, {"AGENT_EXEC_DEVENV": "/pinned/devenv", "AGENT_EXEC_BWRAP": "/pinned/bwrap"}), \
                patch.object(devenv_environment, "run_native") as native, contextlib.redirect_stderr(io.StringIO()), \
                self.assertRaisesRegex(ValueError, "waiting for another workspace setup timed out"):
            fcntl.flock(owner, fcntl.LOCK_EX)
            devenv_environment.evaluate(self.root, cache, {"AGENT_EXEC_SETUP_TIMEOUT": "1"})
        native.assert_not_called()
        self.assertEqual((cache / "error").read_text(), "the running setup's log")

    def test_setup_timeout_stops_child_processes_holding_stdout(self):
        marker = self.root / "child.pid"
        command = [sys.executable, "-c", "import os, pathlib, sys, time; pid = os.fork(); "
                   "pathlib.Path(sys.argv[1]).write_text(str(pid)) if pid else None; time.sleep(30)", str(marker)]
        # A starved child must still get to write its pid before the budget runs out.
        with contextlib.redirect_stderr(io.StringIO()), \
                self.assertRaisesRegex(TimeoutError, "running setup made no progress for 1s"):
            devenv_environment.run_native(command, self.root, dict(os.environ), 1, "running setup")
        pid = int(marker.read_text())
        status = Path(f"/proc/{pid}/status")
        deadline = time.monotonic() + 2
        while True:
            try:
                state = status.read_text()
            # Reaped between open and read: the kernel answers ESRCH instead of ENOENT.
            except (FileNotFoundError, ProcessLookupError):
                break
            if "Z (zombie)" in state:
                break
            if time.monotonic() >= deadline:
                self.fail(f"Setup child is still alive after termination:\n{state}")
            time.sleep(0.01)

    def test_setup_whose_processes_keep_working_outlives_its_budget(self):
        command = [sys.executable, "-c", 'import time; time.sleep(1); print("{}")']
        with patch.object(devenv_environment, "PROGRESS_INTERVAL", 0.05), self.progressing(), \
                contextlib.redirect_stderr(io.StringIO()):
            result = devenv_environment.run_native(command, self.root, dict(os.environ), 0.3, "running setup")
        self.assertEqual((result.returncode, result.stdout), (0, "{}\n"))

    def test_a_child_reaped_during_a_scan_does_not_stop_a_working_setup(self):
        # The thirteenth scan misses a reaped child's time; the next finds it in its parent's.
        cpu_seconds = (0.0 if check == 12 else 0.01 * check for check in itertools.count())
        command = [sys.executable, "-c", 'import time; time.sleep(1.5); print("{}")']
        with patch.object(devenv_environment, "PROGRESS_INTERVAL", 0.05), \
                patch.object(devenv_environment, "tree_cpu_seconds", side_effect=lambda _: next(cpu_seconds)), \
                contextlib.redirect_stderr(io.StringIO()):
            result = devenv_environment.run_native(command, self.root, dict(os.environ), 0.3, "running setup")
        self.assertEqual((result.returncode, result.stdout), (0, "{}\n"))

    def test_setup_with_rare_cpu_bursts_still_stops(self):
        # A hung download that wakes now and then: 1 ms of CPU at every fourth check.
        cpu_seconds = (check // 4 * 0.001 for check in itertools.count())
        command = [sys.executable, "-c", "import time; time.sleep(30)"]
        with patch.object(devenv_environment, "PROGRESS_INTERVAL", 0.05), \
                patch.object(devenv_environment, "tree_cpu_seconds", side_effect=lambda _: next(cpu_seconds)), \
                contextlib.redirect_stderr(io.StringIO()), \
                self.assertRaisesRegex(TimeoutError, "running setup made no progress for 0.3s"):
            devenv_environment.run_native(command, self.root, dict(os.environ), 0.3, "running setup")

    def test_setup_cpu_time_counts_the_package_managers_below_it(self):
        # pnpm runs two levels down, in the session of its own that devenv's task runner starts.
        busy = ("import os, time\nos.setsid()\nwhile time.process_time() < 0.2: pass\n"
                "print(os.getpid(), flush=True)\ntime.sleep(30)")
        child = subprocess.Popen([sys.executable, "-c", "import subprocess, sys; subprocess.run([sys.executable, '-c', sys.argv[1]])", busy],
                                 stdout=subprocess.PIPE, start_new_session=True)
        self.addCleanup(child.wait)
        self.addCleanup(os.killpg, child.pid, 9)
        self.addCleanup(child.stdout.close)
        grandchild = int(child.stdout.readline())
        self.addCleanup(os.kill, grandchild, 9)
        self.assertGreaterEqual(devenv_environment.tree_cpu_seconds(child.pid), 0.15)

    def test_competing_setup_has_progress_a_deadline_and_can_retry(self):
        diagnostic = io.StringIO()
        path = self.root / "entry.lock"
        with path.open("w") as owner, path.open("w") as waiter:
            fcntl.flock(owner, fcntl.LOCK_EX)
            with patch.object(devenv_environment, "PROGRESS_INTERVAL", 0.02), contextlib.redirect_stderr(diagnostic):
                with self.assertRaisesRegex(TimeoutError, "waiting for another workspace setup"):
                    devenv_environment.acquire_entry_lock(waiter, 0.15)
            self.assertIn("waiting for another workspace setup", diagnostic.getvalue())
            fcntl.flock(owner, fcntl.LOCK_UN)
            devenv_environment.acquire_entry_lock(waiter, 0.15)

    def test_timeout_suggests_a_larger_budget_and_skipping_setup(self):
        (self.root / "devenv.lock").write_text("{}")
        with patch.dict(os.environ, {"AGENT_EXEC_DEVENV": "/pinned/devenv", "AGENT_EXEC_BWRAP": "/pinned/bwrap"}), patch.object(devenv_environment, "run_native", side_effect=TimeoutError("running setup timed out after 900s")):
            with self.assertRaises(ValueError) as failed:
                devenv_environment.evaluate(self.root, self.root / "cache", {})
        self.assertIn("--setup-timeout SECONDS", str(failed.exception))
        self.assertIn(devenv_environment.skip_hint(self.root), str(failed.exception))

    def test_shells_keep_the_environment_their_caller_set_up(self):
        project = {"PATH": "/project/bin", "AGENT_EXEC_REAL_BASH": "/real/bash"}
        activated = {**project, "AGENT_EXEC_ROOT": str(self.root), "AGENT_EXEC_ENVIRONMENT_PATH": "/project/bin"}
        for case, environment, cwd, caller in [
            # Vite+ runs a cached task with PATH and a few other variables, none of the launcher's.
            ("cleared by the caller", project, self.root, "node"),
            # check:changed resolves dependencies in a /tmp copy of the manifests.
            ("outside the workspace", activated, Path("/tmp/copy"), "node"),
            ("after its setup failed", {**project, "AGENT_EXEC_ROOT": str(self.root),
                                        "AGENT_EXEC_SETUP_FAILED": str(self.root)}, self.root, "node"),
            # git's ssh evaluating a `Match exec` line for a fetch.
            ("started by ssh", activated, self.root, "ssh"),
        ]:
            with self.subTest(case), patch.dict(os.environ, environment, clear=True), \
                    patch.object(Path, "cwd", return_value=cwd), \
                    patch.object(workspaces, "caller_command", return_value=caller), \
                    patch.object(workspaces.os, "execvpe") as execute:
                workspaces.activate(["sh", "-c", "tsc"])
            execute.assert_called_once_with("/real/bash", ["/real/bash", "-c", "tsc"], environment)

    def test_a_caller_whose_name_the_kernel_cut_inside_a_character_starts_shells(self):
        # The kernel keeps 15 bytes of a process name: here the first byte of the sixth "é".
        comm = Path("/proc/self/comm")
        self.addCleanup(comm.write_bytes, comm.read_bytes().rstrip(b"\n"))
        comm.write_bytes("tool".encode() + "é".encode() * 6)
        result = subprocess.run(
            [sys.executable, "-c", "import workspaces; print(ascii(workspaces.caller_command()))"],
            cwd=Path(workspaces.__file__).parent, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, ascii("tool" + "é" * 5 + "�") + "\n")

    def test_broken_setup_runs_commands_with_baseline_tools_and_the_marker_skips_it(self):
        (self.root / "devenv.nix").write_text("invalid Nix")
        marker = self.root / ".devenv/agent-exec-baseline"
        marker.parent.mkdir()
        marker.touch()
        settings = {"AGENT_EXEC_ROOT": str(self.root), "AGENT_EXEC_TOOL_CACHE": str(self.root / "cache"),
                    "AGENT_EXEC_BASE_PATH": os.environ["PATH"], "AGENT_EXEC_REAL_BASH": shutil.which("bash")}
        with patch.dict(os.environ, settings), patch.object(Path, "cwd", return_value=self.root), patch.object(devenv_environment, "evaluate", side_effect=ValueError("broken setup")) as evaluate, patch.object(workspaces.os, "execvpe") as execute, contextlib.redirect_stderr(io.StringIO()) as diagnostic:
            workspaces.activate(["bash", "-c", "echo repair"])
            evaluate.assert_not_called()
            self.assertIn("baseline repair mode", diagnostic.getvalue())
            self.assertEqual(execute.call_args.args[2]["PATH"], os.environ["PATH"])
            marker.unlink()
            workspaces.activate(["bash", "-c", "echo normal"])
            evaluate.assert_called_once()
            self.assertIn("agent-exec: broken setup\nagent-exec: this command runs with baseline tools only.\n",
                          diagnostic.getvalue())
            env = execute.call_args.args[2]
            self.assertEqual((env["PATH"], env["AGENT_EXEC_SETUP_FAILED"]), (os.environ["PATH"], str(self.root)))

    def test_hook_and_task_exports_preserve_protocol_cwd_and_local_path(self):
        (self.root / "devenv.nix").touch()
        nested = self.root / "src"
        nested.mkdir()
        local_bin = self.root / "node_modules/.bin"
        local_bin.mkdir(parents=True)
        marker = local_bin / "local-tool"
        marker.write_text("#!/bin/sh\nprintf local-tool")
        marker.chmod(0o755)
        bash = shutil.which("bash")
        variables = {"PATH": {"type": "exported", "value": os.environ["PATH"]},
                     "HOME": {"type": "exported", "value": "/wrong"},
                     "shellHook": {"type": "exported", "value": 'echo hook-noise; export RESULT=hook'}}
        settings = {"AGENT_EXEC_ROOT": str(self.root), "AGENT_EXEC_TOOL_CACHE": str(self.root / "cache"),
                    "AGENT_EXEC_BASE_PATH": os.environ["PATH"], "AGENT_EXEC_REAL_BASH": bash,
                    "AGENT_EXEC_ENVIRONMENT_PATH": os.environ["PATH"],
                    "AGENT_EXEC_PROJECT_VARIABLES": "PATH:REMOVED_VALUE",
                    "REMOVED_VALUE": "previous definition",
                    "PATH": str(local_bin) + ":" + os.environ["PATH"]}
        result_text = "task's result\nnext line"
        with patch.dict(os.environ, settings), patch.object(Path, "cwd", return_value=nested), patch.object(devenv_environment, "evaluate", return_value=({"variables": variables}, {"RESULT": result_text})), patch.object(workspaces.os, "execvpe") as execute:
            workspaces.activate([bash, "-c", 'printf "%s|%s|%s|%s" "$RESULT" "$PWD" "${AGENT_EXEC_ACTIVATING-unset}" "$(local-tool)"'])
        _, argv, env = execute.call_args.args
        result = subprocess.run(argv, env=env, cwd=self.root, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, result_text + "|" + str(nested) + "|unset|local-tool")
        self.assertEqual(result.stderr, "hook-noise\n")
        self.assertEqual(env["HOME"], os.environ["HOME"])
        self.assertNotIn("REMOVED_VALUE", env)

    def test_shells_started_by_a_flake_hook_keep_its_environment(self):
        # A hook such as `pnpm install` runs lifecycle scripts through /bin/sh, which is the
        # launcher's shell and enters `activate` again from inside the project.
        project, cache, stub = self.root / "project", self.root / "cache", self.root / "stub-bin"
        project.mkdir()
        stub.mkdir()
        (project / "flake.nix").write_text("{ }")
        runs = self.root / "hook-runs"
        # The count stops a recursing hook after three levels instead of hanging the test.
        hook = ('echo run >> "$HOOK_RUNS"; [ "$(wc -l < "$HOOK_RUNS")" -lt 3 ] || exit 1\n'
                '"$LAUNCHER_PYTHON" "$LAUNCHER" activate -- sh -c "echo lifecycle-script"')
        dev_env = self.root / "dev-env.json"
        dev_env.write_text(json.dumps({"variables": {"shellHook": {"type": "exported", "value": hook}}}))
        (stub / "nix").write_text(f"#!/bin/sh\ncat {shlex.quote(str(dev_env))}\n")
        (stub / "nix").chmod(0o755)
        env = {name: value for name, value in os.environ.items()
               if not name.startswith("AGENT_EXEC_") and name != "DEVENV_TASK_OUTPUT_FILE"}
        env.update({"AGENT_EXEC_ROOT": str(project), "AGENT_EXEC_TOOL_CACHE": str(cache),
                    "AGENT_EXEC_BASE_PATH": str(stub) + ":" + os.environ["PATH"],
                    "AGENT_EXEC_REAL_BASH": shutil.which("bash"),
                    "HOOK_RUNS": str(runs), "LAUNCHER_PYTHON": sys.executable, "LAUNCHER": agent_exec.__file__})
        result = subprocess.run(
            [sys.executable, agent_exec.__file__, "activate", "--",
             "bash", "-c", 'printf "%s" "${AGENT_EXEC_ACTIVATING-unset}"'],
            env=env, cwd=project, capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(runs.read_text(), "run\n")
        self.assertEqual(result.stdout, "lifecycle-script\nunset")

    def test_claude_env_file_restores_the_path_its_shell_snapshot_replaced(self):
        (self.root / "devenv.nix").touch()
        project_bin = self.root / "project-bin"
        bash = shutil.which("bash")
        claude_env = self.root / "claude-env.sh"
        claude_env.write_text(agent_exec.CLAUDE_ENV)
        # Claude's Bash tool: source the snapshot, which exports Claude's own PATH, then CLAUDE_ENV_FILE.
        claude_command = 'activated=$PATH; export PATH=/claude/bin; . "$1"; printf "%s|%s" "$activated" "$PATH"'
        shared = self.root / "shared"
        settings = {"AGENT_EXEC_ROOT": str(self.root), "AGENT_EXEC_TOOL_CACHE": str(self.root / "cache"),
                    "AGENT_EXEC_BASE_PATH": "/base/bin", "AGENT_EXEC_REAL_BASH": bash,
                    "AGENT_EXEC_ENVIRONMENT_PATH": "/base/bin", "PATH": "/claude/bin:/base/bin",
                    "AGENT_EXEC_SHARED_TOOL_CACHE": str(shared)}
        # The project's shell hook adds to PATH after activation built it.
        variables = {"PATH": {"type": "exported", "value": str(project_bin)},
                     "shellHook": {"type": "exported", "value": "export PATH=/hook/bin:$PATH"}}
        (shared / "flake-key").mkdir(parents=True)
        (shared / "flake-key/environment.json").write_text(json.dumps({"variables": variables}))
        for backend in ["devenv", "flake", "baseline"]:
            with self.subTest(backend), patch.dict(os.environ, settings, clear=True), \
                    patch.object(Path, "cwd", return_value=self.root), \
                    patch.object(devenv_environment, "definition", return_value=(self.root, backend)), \
                    patch.object(devenv_environment, "evaluate", return_value=({"variables": variables}, {})), \
                    patch.object(workspaces.tool_environments, "snapshot_untracked_files"), \
                    patch.object(workspaces.tool_environments, "tracked_fingerprint", return_value="flake-key"), \
                    patch.object(workspaces.os, "execvpe") as execute:
                workspaces.activate([bash, "-c", claude_command, "claude", str(claude_env)])
                _, argv, env = execute.call_args.args
                # Bash reads the system bashrc when its stdin is a socket, as it can be under a test runner.
                result = subprocess.run(argv, env=env, cwd=self.root, capture_output=True, text=True,
                                        stdin=subprocess.DEVNULL)
                self.assertEqual(result.returncode, 0, result.stderr)
                activated, restored = result.stdout.split("|")
                self.assertEqual(restored, activated)
                self.assertEqual("/hook/bin" in restored.split(":"), backend != "baseline")

    def test_plain_directory_cache_is_masked_but_private_state_is_retained(self):
        source, upper = self.root / "source", self.root / "upper"
        nested = source / "team/app"
        (nested / ".devenv").mkdir(parents=True)
        (nested / "devenv.nix").touch()
        (nested / ".devenv/host-state").write_text("source")
        private = upper / "team/app/.devenv"
        private.mkdir(parents=True)
        (private / "private-state").write_text("retained")
        project_files.isolate_devenv_directories(source, upper)
        self.assertTrue((upper / ".unionfs/team/app/.devenv_HIDDEN~").is_dir())
        self.assertEqual((private / "private-state").read_text(), "retained")
        self.assertFalse((private / "host-state").exists())
