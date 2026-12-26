// oxlint-disable effecttsgo/node-builtin-import -- the fake /proc lives in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { processesIn } from "./worldProcesses.ts";

const root = "/home/user/worlds/fix-login";
const aside = "/home/user/worlds/.t3-shelving-fix-login";

const fakeProc = Effect.fnUntraced(function* () {
  const proc = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-proc-"))),
    (dir) =>
      Effect.sync(() => {
        for (const pid of NodeFS.readdirSync(dir)) {
          NodeFS.chmodSync(NodePath.join(dir, pid, "fd"), 0o700);
        }
        NodeFS.rmSync(dir, { recursive: true });
      }),
  );
  const file = (pid: number, name: string) => NodePath.join(proc, String(pid), name);
  return {
    proc,
    add: (pid: number, command: string, cwd: string, files: ReadonlyArray<string> = []) => {
      NodeFS.mkdirSync(file(pid, "fd"), { recursive: true });
      NodeFS.writeFileSync(file(pid, "cmdline"), command.replaceAll(" ", "\0"));
      NodeFS.symlinkSync(cwd, file(pid, "cwd"));
      NodeFS.symlinkSync("/usr/bin/true", file(pid, "exe"));
      NodeFS.writeFileSync(file(pid, "comm"), `${command.split(" ")[0]}\n`);
      files.forEach((path, fd) => NodeFS.symlinkSync(path, file(pid, `fd/${fd}`)));
    },
    write: (pid: number, name: string, content: string) =>
      NodeFS.writeFileSync(file(pid, name), content),
    hide: (pid: number) => NodeFS.chmodSync(file(pid, "fd"), 0o000),
    show: (pid: number) => NodeFS.chmodSync(file(pid, "fd"), 0o700),
    end: (pid: number) => {
      NodeFS.chmodSync(file(pid, "fd"), 0o700);
      NodeFS.rmSync(NodePath.join(proc, String(pid)), { recursive: true });
    },
  };
});

/** Looks once, does `meanwhile`, and lets the later looks pass. */
const search = Effect.fnUntraced(function* (proc: string, meanwhile = () => {}) {
  const looking = yield* processesIn([root, aside], "linux", proc).pipe(
    Effect.forkChild({ startImmediately: true }),
  );
  meanwhile();
  yield* TestClock.adjust("20 seconds");
  return yield* Fiber.join(looking);
});

it.effect("finds what works in a world by directory, open file and command, not in a sibling", () =>
  Effect.gen(function* () {
    const { proc, add, write } = yield* fakeProc();
    add(90001, "vite", `${root}/app`);
    add(90002, "tail", "/", [`${root}/app/log.txt`]);
    add(90003, `serve --token=secret --dir=${root}`, "/");
    add(90004, `serve ${root}-2`, `${root}-2`);
    add(90005, "bash", "/home/user");
    // It closed its file and kept a writable mapping, and the folder was renamed since.
    add(90006, "indexer", "/");
    write(90006, "maps", `7f00-7f01 rw-s 00000000 fe:00 1 ${aside}/app/index.db\n`);
    expect([...(yield* processesIn([root, aside], "linux", proc))].toSorted()).toEqual([
      "indexer (90006)",
      "serve (90003)",
      "tail (90002)",
      "vite (90001)",
    ]);
  }),
);

// Root sees every process.
it.effect.skipIf(process.getuid?.() === 0)(
  "waits for a process that hides, and looks at all of them again once it doesn't",
  () =>
    Effect.gen(function* () {
      const { proc, add, write, hide, show, end } = yield* fakeProc();
      // A zombie nobody collects has unreadable files, but holds none.
      add(90001, "defunct", "/");
      write(90001, "status", "Name:\tdefunct\nState:\tZ (zombie)\nThreads:\t1\n");
      hide(90001);
      expect(yield* search(proc)).toEqual([]);

      add(90002, "secretive", "/");
      hide(90002);
      expect((yield* search(proc).pipe(Effect.flip)).message).toBe(
        "secretive hides where it works",
      );
      // Its first thread ended, and another still runs.
      write(90002, "status", "Name:\tsecretive\nState:\tZ (zombie)\nThreads:\t2\n");
      expect((yield* search(proc).pipe(Effect.flip)).message).toBe(
        "secretive hides where it works",
      );
      expect(yield* search(proc, () => end(90002))).toEqual([]);

      add(90003, "starting", "/", [`${root}/late.txt`]);
      hide(90003);
      expect(yield* search(proc, () => show(90003))).toEqual(["starting (90003)"]);
      end(90003);

      add(90004, "parent", "/", [`${root}/app`]);
      hide(90004);
      const heirs = yield* search(proc, () => {
        add(90005, "child", `${aside}/app`);
        end(90004);
      });
      expect(heirs).toEqual(["child (90005)"]);
    }),
);

it.effect("doesn't call a world idle on a host that can't tell", () =>
  Effect.gen(function* () {
    expect((yield* processesIn([root], "darwin").pipe(Effect.flip)).message).toMatch(/Linux/);
    const gone = yield* processesIn([root], "linux", "/nonexistent-proc").pipe(Effect.flip);
    expect(gone.message).toMatch(/can't be read/);
  }),
);
