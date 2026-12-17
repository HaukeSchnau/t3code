import { ProviderThreadEnvironment } from "@t3tools/provider-core/server/threadEnvironment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { JjThreadLayer } from "../jj/JjThreadLayer.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { WorldThreadHooks } from "../world/WorldThreadHooks.ts";

/** Gives per-thread provider processes the thread's jj layer and Task World Env/XDG variables. */
export const layer = Layer.effect(
  ProviderThreadEnvironment,
  Effect.gen(function* () {
    const threadLayer = yield* JjThreadLayer;
    const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    return {
      forThread: Effect.fn("ProviderThreadEnvironment.forThread")(function* (threadId) {
        const jjEnv = yield* threadLayer.environmentFor(threadId);
        if (Option.isNone(projections)) return jjEnv;
        const shell = yield* projections.value
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null) return jjEnv;
        let cwd: string | null = shell.worktreePath;
        if (cwd === null && Option.isSome(projects)) {
          const project = yield* projects.value
            .get(shell.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          cwd = Option.isSome(project) ? project.value.workspaceRoot : null;
        }
        const taskEnv = yield* (yield* WorldThreadHooks).environment(cwd);
        return Object.keys(taskEnv).length === 0 ? jjEnv : { ...jjEnv, ...taskEnv };
      }),
    };
  }),
);
