// oxlint-disable effecttsgo/node-builtin-import -- the fake /proc lives in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { processesIn } from "./worldProcesses.ts";

/** Starts a search, which looks once, does `meanwhile`, and lets the later looks pass. */
const search = Effect.fnUntraced(function* (proc: string, meanwhile = () => {}) {
  const looking = yield* processesIn([root], "linux", proc).pipe(
    Effect.forkChild({ startImmediately: true }),
  );
  meanwhile();
  yield* TestClock.adjust("10 seconds");
  return yield* Fiber.join(looking);
});

const root = "/home/user/worlds/fix-login";
const aside = "/home/user/worlds/.t3-shelving-fix-login";

it.effect("finds what works in a world by directory, open file and command, not in a sibling", () =>
  Effect.gen(function* () {
    const proc = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-proc-"));
    const add = (pid: number, command: string, cwd: string, files: ReadonlyArray<string> = []) => {
      const dir = NodePath.join(proc, String(pid));
      NodeFS.mkdirSync(NodePath.join(dir, "fd"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "cmdline"), command.replaceAll(" ", "\0"));
      NodeFS.symlinkSync(cwd, NodePath.join(dir, "cwd"));
      NodeFS.symlinkSync("/usr/bin/true", NodePath.join(dir, "exe"));
      NodeFS.writeFileSync(NodePath.join(dir, "comm"), `${command.split(" ")[0]}\n`);
      files.forEach((file, fd) => NodeFS.symlinkSync(file, NodePath.join(dir, "fd", String(fd))));
    };
    add(90001, "vite", `${root}/app`);
    add(90002, "tail", "/", [`${root}/app/log.txt`]);
    add(90003, `serve --token=secret --dir=${root}`, "/");
    add(90004, `serve ${root}-2`, `${root}-2`);
    add(90005, "bash", "/home/user");
    // It closed its file and kept a writable mapping, and the folder was renamed since.
    add(90006, "indexer", "/");
    NodeFS.writeFileSync(
      NodePath.join(proc, "90006", "maps"),
      `7f00-7f01 rw-s 00000000 fe:00 1 ${aside}/app/index.db\n`,
    );
    // A zombie nobody collects has unreadable files, but holds none.
    add(90008, "defunct", "/");
    NodeFS.writeFileSync(
      NodePath.join(proc, "90008", "status"),
      "Name:\tdefunct\nState:\tZ (zombie)\nThreads:\t1\n",
    );
    NodeFS.chmodSync(NodePath.join(proc, "90008", "fd"), 0o000);
    expect([...(yield* processesIn([root, aside], "linux", proc))].toSorted()).toEqual([
      "indexer (90006)",
      "serve (90003)",
      "tail (90002)",
      "vite (90001)",
    ]);
    // A process that hides where it works, or a host that can't tell, must not look idle.
    if (process.getuid?.() !== 0) {
      add(90007, "secretive", "/");
      NodeFS.chmodSync(NodePath.join(proc, "90007", "fd"), 0o000);
      const hidden = yield* search(proc).pipe(Effect.flip);
      expect(hidden.message).toMatch(/secretive hides where it works/);
      NodeFS.writeFileSync(
        NodePath.join(proc, "90007", "status"),
        "Name:\tsecretive\nState:\tZ (zombie)\nThreads:\t2\n",
      );
      const leaderless = yield* search(proc).pipe(Effect.flip);
      expect(leaderless.message).toMatch(/secretive hides where it works/);
      NodeFS.chmodSync(NodePath.join(proc, "90007", "fd"), 0o700);
    }
    // One that is about to end hides for a moment, and may turn out to work there.
    if (process.getuid?.() !== 0) {
      add(90009, "ending", "/", [`${root}/late.txt`]);
      NodeFS.chmodSync(NodePath.join(proc, "90009", "fd"), 0o000);
      const users = yield* search(proc, () =>
        NodeFS.chmodSync(NodePath.join(proc, "90009", "fd"), 0o700),
      );
      expect(users).toContain("ending (90009)");
    }
    expect((yield* processesIn([root], "darwin").pipe(Effect.flip)).message).toMatch(/Linux/);
    const unknown = yield* processesIn([root], "linux", NodePath.join(proc, "gone")).pipe(
      Effect.flip,
    );
    expect(unknown.message).toMatch(/can't be read/);
    NodeFS.chmodSync(NodePath.join(proc, "90008", "fd"), 0o700);
    NodeFS.rmSync(proc, { recursive: true });
  }),
);
