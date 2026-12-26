import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { VcsTurnHooks } from "../orchestration-v2/VcsTurnHooks.ts";
import { taskWorldWorkerId } from "./TaskWorlds.ts";
import { WorldThreadHooks } from "./WorldThreadHooks.ts";
import * as WorldTurnHooks from "./worldTurnHooks.ts";

describe("TaskWorldCollaboration", () => {
  it.effect(
    "prepareForkWorkspace creates an isolated jj worker workspace for Task Worlds and skips legacy worlds",
    () =>
      Effect.gen(function* () {
        const prepared: Array<{ readonly cwd: string | null; readonly worker: string }> = [];
        const innerCalls: Array<ThreadId> = [];
        const sourceTaskThread = ThreadId.make("thread:task-source");
        const targetTaskFork = ThreadId.make("thread:task-fork");
        const sourceLegacyThread = ThreadId.make("thread:legacy-source");
        const targetLegacyFork = ThreadId.make("thread:legacy-fork");

        const taskRoot = "/tmp/worlds/billing-v2";
        const legacyRoot = "/tmp/t3/worlds/schnau/thread-legacy";

        const innerLayer = Layer.succeed(VcsTurnHooks, {
          turnStarted: () => Effect.void,
          sealTurn: () => Effect.void,
          ownsFileRevert: () => Effect.succeed(false),
          prepareFileRevert: () => Effect.void,
          revertFiles: () => Effect.void,
          prepareForkWorkspace: (input) =>
            Effect.sync(() => {
              innerCalls.push(input.sourceThreadId);
              return null;
            }),
          mergeBackFiles: () => Effect.void,
        });

        const projectionsLayer = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThreadShell: (threadId: ThreadId) =>
            Effect.succeed({
              ...McpToolAccessTestkit.liveThreadShell(threadId),
              worktreePath: threadId === sourceTaskThread ? taskRoot : legacyRoot,
            }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

        const defaults = yield* WorldThreadHooks;
        const worldHooksLayer = Layer.succeed(WorldThreadHooks, {
          ...defaults,
          instructions: (cwd) =>
            Effect.succeed(cwd === taskRoot ? "Task World guidance" : undefined),
          checkouts: (cwd) =>
            Effect.succeed(
              cwd === taskRoot
                ? [
                    {
                      path: `${taskRoot}/t3code`,
                      worldPath: `${taskRoot}/t3code`,
                      dir: "t3code",
                      version: "abc",
                      checkedOutAt: null,
                    },
                  ]
                : [],
            ),
          prepareWorkerWorkspace: ({ cwd, worker }) =>
            Effect.sync(() => {
              prepared.push({ cwd, worker });
              return `${taskRoot}/.worktrees/${worker}`;
            }),
        });

        const hooksLayer = WorldTurnHooks.layer.pipe(
          Layer.provide(Layer.mergeAll(innerLayer, projectionsLayer, worldHooksLayer)),
        );

        const providedLayer = Layer.merge(hooksLayer, worldHooksLayer);

        const taskForkPath = yield* Effect.flatMap(VcsTurnHooks, (hooks) =>
          hooks.prepareForkWorkspace({
            sourceThreadId: sourceTaskThread,
            targetThreadId: targetTaskFork,
            title: "Forked exploration",
          }),
        ).pipe(Effect.provide(providedLayer));

        const expectedWorker = taskWorldWorkerId("fork", targetTaskFork);
        expect(taskForkPath).toBe(`${taskRoot}/.worktrees/${expectedWorker}`);
        expect(prepared).toEqual([{ cwd: taskRoot, worker: expectedWorker }]);
        expect(innerCalls).toEqual([]);

        const legacyForkPath = yield* Effect.flatMap(VcsTurnHooks, (hooks) =>
          hooks.prepareForkWorkspace({
            sourceThreadId: sourceLegacyThread,
            targetThreadId: targetLegacyFork,
            title: "Legacy fork",
          }),
        ).pipe(Effect.provide(providedLayer));

        expect(legacyForkPath).toBeNull();
        expect(innerCalls).toEqual([sourceLegacyThread]);
      }),
  );

  it.effect(
    "prepareForkWorkspace fails explicitly on isolation or source lookup errors and never falls through to inner",
    () =>
      Effect.gen(function* () {
        const innerCalls: Array<ThreadId> = [];
        const populatedThread = ThreadId.make("thread:task-populated");
        const emptyWorkerThread = ThreadId.make("thread:task-empty-worker");
        const brokenLookupThread = ThreadId.make("thread:task-broken-lookup");
        const populatedRoot = "/tmp/worlds/populated";
        const emptyWorkerRoot = "/tmp/worlds/empty/.worktrees/w-empty";

        const innerLayer = Layer.succeed(VcsTurnHooks, {
          turnStarted: () => Effect.void,
          sealTurn: () => Effect.void,
          ownsFileRevert: () => Effect.succeed(false),
          prepareFileRevert: () => Effect.void,
          revertFiles: () => Effect.void,
          prepareForkWorkspace: (input) =>
            Effect.sync(() => {
              innerCalls.push(input.sourceThreadId);
              return "/should-not-be-used";
            }),
          mergeBackFiles: () => Effect.void,
        });

        const projectionsLayer = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThreadShell: (threadId: ThreadId) =>
            threadId === brokenLookupThread
              ? Effect.fail("projection store unavailable")
              : Effect.succeed({
                  ...McpToolAccessTestkit.liveThreadShell(threadId),
                  worktreePath: threadId === populatedThread ? populatedRoot : emptyWorkerRoot,
                }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

        const defaults = yield* WorldThreadHooks;
        const worldHooksLayer = Layer.succeed(WorldThreadHooks, {
          ...defaults,
          instructions: () => Effect.succeed("Task World guidance"),
          checkouts: () => Effect.succeed([]),
          prepareWorkerWorkspace: (input) =>
            input.cwd === emptyWorkerRoot
              ? Effect.succeed(`/tmp/worlds/empty/.worktrees/${input.worker}`)
              : Effect.fail("jj workspace add failed"),
        });

        const providedLayer = Layer.merge(
          WorldTurnHooks.layer.pipe(
            Layer.provide(Layer.mergeAll(innerLayer, projectionsLayer, worldHooksLayer)),
          ),
          worldHooksLayer,
        );

        const failedFork = yield* Effect.exit(
          Effect.flatMap(VcsTurnHooks, (hooks) =>
            hooks.prepareForkWorkspace({
              sourceThreadId: populatedThread,
              targetThreadId: ThreadId.make("thread:task-fork-fail"),
              title: "Failing fork",
            }),
          ).pipe(Effect.provide(providedLayer)),
        );
        expect(failedFork._tag).toBe("Failure");
        expect(innerCalls).toEqual([]);

        const isolatedWorkerFork = yield* Effect.flatMap(VcsTurnHooks, (hooks) =>
          hooks.prepareForkWorkspace({
            sourceThreadId: emptyWorkerThread,
            targetThreadId: ThreadId.make("thread:task-fork-empty"),
            title: "Empty worker fork",
          }),
        ).pipe(Effect.provide(providedLayer));
        expect(isolatedWorkerFork).toMatch(/^\/tmp\/worlds\/empty\/\.worktrees\/fork-/);
        expect(innerCalls).toEqual([]);

        const lookupFailedFork = yield* Effect.exit(
          Effect.flatMap(VcsTurnHooks, (hooks) =>
            hooks.prepareForkWorkspace({
              sourceThreadId: brokenLookupThread,
              targetThreadId: ThreadId.make("thread:task-fork-lookup-fail"),
              title: "Lookup fail fork",
            }),
          ).pipe(Effect.provide(providedLayer)),
        );
        expect(lookupFailedFork._tag).toBe("Failure");
        expect(innerCalls).toEqual([]);
      }),
  );
});
