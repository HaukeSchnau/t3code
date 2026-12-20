import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { branchClashRefusal } from "./branchClash.ts";

const worldfsAnswering = Effect.fn(function* (answer: unknown) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const socket = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "clash-" }), "ctl.sock");
  yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const server = NodeNet.createServer((connection) =>
        connection.once("data", () => connection.end(`${JSON.stringify(answer)}\n`)),
      );
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      return server;
    }),
    (server) => Effect.sync(() => server.close()),
  );
  return socket;
});

describe("branchClashRefusal", () => {
  it.effect("refuses on a clash from a daemon that answers without hereBranch", () =>
    Effect.gen(function* () {
      const socket = yield* worldfsAnswering({
        ok: true,
        clashes: [
          { repo: "r", branch: "feat/x", here: "d91e645e39d6aa", thread: "b70138c51bf5bb" },
        ],
      });
      const reason = yield* branchClashRefusal({ world: "w", carried: [], label: "tower" }).pipe(
        Effect.provideService(HostProcess.Environment, { WORLDFS_SOCKET: socket }),
      );
      expect(reason).toMatch(
        /^tower has branch feat\/x of r at d91e645e39d6, and this thread's is at b70138c51bf5\. /,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
