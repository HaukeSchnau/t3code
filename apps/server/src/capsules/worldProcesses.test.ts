// oxlint-disable effecttsgo/node-builtin-import -- the fake /proc lives in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as ProcessRunner from "../processRunner.ts";
import { processesIn } from "./worldProcesses.ts";

const root = "/home/user/worlds/fix-login";

it.effect("finds what works in a world by directory, open file and command, not in a sibling", () =>
  Effect.gen(function* () {
    const proc = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-proc-"));
    const add = (pid: number, command: string, cwd: string, files: ReadonlyArray<string> = []) => {
      const dir = NodePath.join(proc, String(pid));
      NodeFS.mkdirSync(NodePath.join(dir, "fd"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "cmdline"), command.replaceAll(" ", "\0"));
      NodeFS.symlinkSync(cwd, NodePath.join(dir, "cwd"));
      files.forEach((file, fd) => NodeFS.symlinkSync(file, NodePath.join(dir, "fd", String(fd))));
    };
    add(90001, "vite", `${root}/app`);
    add(90002, "tail", "/", [`${root}/app/log.txt`]);
    add(90003, `serve --dir=${root}`, "/");
    add(90004, `serve ${root}-2`, `${root}-2`);
    add(90005, "bash", "/home/user");
    expect([...(yield* processesIn(root, "linux", proc))].toSorted()).toEqual([
      `serve --dir=${root}`,
      "tail",
      "vite",
    ]);
    // A host that can't tell must not look idle.
    const unknown = yield* processesIn(root, "linux", NodePath.join(proc, "gone")).pipe(
      Effect.flip,
    );
    expect(unknown.message).toMatch(/Could not read/);
    NodeFS.rmSync(proc, { recursive: true });
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
