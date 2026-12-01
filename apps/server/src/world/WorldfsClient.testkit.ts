// @effect-diagnostics nodeBuiltinImport:off -- the fake worldfs daemon listens on a Unix socket.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

/** A worldfs daemon that answers every request with `response`, for the life of the scope. */
export const fakeWorldfsDaemon = (response: Readonly<Record<string, unknown>>) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-worldfs-"));
      const socket = NodePath.join(folder, "ctl.sock");
      const server = NodeNet.createServer((connection) => {
        connection.once("data", () => connection.end(`${JSON.stringify(response)}\n`));
      });
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      return { folder, server, socket };
    }),
    ({ folder, server }) =>
      Effect.promise(async () => {
        await new Promise((resolve) => server.close(resolve));
        await NodeFSP.rm(folder, { recursive: true, force: true });
      }),
  ).pipe(Effect.map(({ socket }) => socket));
