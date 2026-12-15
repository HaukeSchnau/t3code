// oxlint-disable effecttsgo/node-builtin-import -- the fake worldfs daemon listens on a Unix socket.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

type Answer = Readonly<Record<string, unknown>>;

/**
 * A worldfs daemon that answers every request with `response`, or with what it returns for the
 * request, for the life of the scope.
 */
export const fakeWorldfsDaemon = (
  response: Answer | ((request: Readonly<Record<string, unknown>>) => Answer),
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-worldfs-"));
      const socket = NodePath.join(folder, "ctl.sock");
      const server = NodeNet.createServer((connection) => {
        connection.once("data", (line) => {
          const answer =
            typeof response === "function" ? response(JSON.parse(String(line))) : response;
          connection.end(`${JSON.stringify(answer)}\n`);
        });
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
