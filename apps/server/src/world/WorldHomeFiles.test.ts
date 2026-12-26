import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { WorldId } from "@t3tools/contracts/world";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorldHomeFiles from "./WorldHomeFiles.ts";
import { WorldThreadHooks } from "./WorldThreadHooks.ts";

const WORLD_ROOT = "/home/user/.t3/worlds/acme/threads/thread-1";

const keepWith = (input: { readonly threadId: string; readonly path: string }) =>
  Effect.gen(function* () {
    const kept: Array<{ readonly cwd: string; readonly path: string }> = [];
    const refreshed: Array<string> = [];
    const layer = WorldHomeFiles.layer.pipe(
      Layer.provide(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThread: (threadId) =>
            Effect.succeed(
              threadId === "thread-1"
                ? ({ worktreePath: WORLD_ROOT, deletedAt: null } as never)
                : null,
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshLocalStatus: (cwd) =>
            Effect.sync(() => {
              refreshed.push(cwd);
              return {} as never;
            }),
        }),
      ),
      Layer.provide(
        Layer.mock(WorldThreadHooks)({
          keepHomeFile: (request) => Effect.sync(() => void kept.push(request)),
        }),
      ),
    );
    const result = yield* WorldHomeFiles.WorldHomeFiles.pipe(
      Effect.flatMap((files) =>
        files.keep({ threadId: ThreadId.make(input.threadId), path: input.path }),
      ),
      Effect.result,
      Effect.provide(layer),
    );
    return { result, kept, refreshed };
  });

it.effect("keeps the file through the thread's world, then refreshes its status", () =>
  Effect.gen(function* () {
    const { result, kept, refreshed } = yield* keepWith({ threadId: "thread-1", path: ".npmrc" });
    assert.strictEqual(result._tag, "Success");
    assert.deepStrictEqual(kept, [{ cwd: WORLD_ROOT, path: ".npmrc" }]);
    assert.deepStrictEqual(refreshed, [WORLD_ROOT]);
  }),
);

it.effect("refuses a thread it does not know", () =>
  Effect.gen(function* () {
    const { result, kept } = yield* keepWith({ threadId: "unknown", path: ".npmrc" });
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.strictEqual(result.failure._tag, "WorldHomeFileError");
      assert.include(result.failure.message, "was not found");
    }
    assert.deepStrictEqual(kept, []);
  }),
);

it.effect("lists Task Worlds for an area through WorldThreadHooks", () =>
  Effect.gen(function* () {
    const expected = [
      {
        slug: "fix-login",
        area: WorldId.make("schnau"),
        path: "/home/user/worlds/schnau/fix-login",
        repos: [{ name: "git.schnau.dev/schnau/t3code", dir: "t3code" }],
        threadCount: 2,
      },
    ] as const;
    const layer = WorldHomeFiles.layer.pipe(
      Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
      Layer.provide(Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({})),
      Layer.provide(
        Layer.mock(WorldThreadHooks)({
          listTaskWorlds: (area) => Effect.succeed(area === WorldId.make("schnau") ? expected : []),
        }),
      ),
    );
    const result = yield* WorldHomeFiles.WorldHomeFiles.pipe(
      Effect.flatMap((files) => files.list({ area: WorldId.make("schnau") })),
      Effect.provide(layer),
    );
    assert.deepStrictEqual(result, { worlds: expected });
  }),
);
