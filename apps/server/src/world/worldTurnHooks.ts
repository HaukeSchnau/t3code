/**
 * A thread world's root is the world repo, which has no jj, so the jj turn hooks never reach the
 * repos it checks out (patches/worlds.md). These hooks start and seal each checkout's turn too,
 * so every checkout keeps one jj change per turn with T3's trailers, as a jj project does.
 */
import { JJ_TURN_TRAILER } from "@t3tools/contracts/jj";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { threadTrailerRevset } from "../jj/JjTurnService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { VcsTurnHookError, VcsTurnHooks } from "../orchestration-v2/VcsTurnHooks.ts";
import { runWorkspaceCommandOrFail } from "../workspace/WorkspaceCommand.ts";
import { taskWorldWorkerId } from "./TaskWorlds.ts";
import { WorldThreadHooks } from "./WorldThreadHooks.ts";

const CHECKOUT_CONCURRENCY = 4;

/** Wraps the `VcsTurnHooks` it is given. */
export const layer = Layer.effect(
  VcsTurnHooks,
  Effect.gen(function* () {
    const inner = yield* VcsTurnHooks;
    const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    // Read when a turn starts or ends, from the runtime that provides the thread worlds.
    const eachCheckout = (cwd: string, run: (checkout: string) => Effect.Effect<void>) =>
      Effect.flatMap(WorldThreadHooks, (worlds) => worlds.checkouts(cwd)).pipe(
        Effect.flatMap((checkouts) =>
          Effect.forEach(checkouts, (checkout) => run(checkout.path), {
            concurrency: CHECKOUT_CONCURRENCY,
            discard: true,
          }),
        ),
        Effect.catch((reason) =>
          Effect.logWarning("A thread world's checkouts skip this turn's jj bookkeeping", {
            cwd,
            reason,
          }),
        ),
      );
    const resolveSourceCwd = Effect.fn("WorldTurnHooks.resolveSourceCwd")(function* (
      sourceThreadId: ThreadId,
    ) {
      if (Option.isNone(projections)) return null;
      const shell = yield* projections.value.getThreadShell(sourceThreadId).pipe(
        Effect.mapError(
          (cause) =>
            new VcsTurnHookError({
              detail: `Could not read source thread before forking: ${String(cause)}`,
            }),
        ),
      );
      if (shell === null) return null;
      if (shell.worktreePath !== null) return shell.worktreePath;
      if (Option.isNone(projects)) return null;
      const project = yield* projects.value.get(shell.projectId).pipe(
        Effect.mapError(
          (cause) =>
            new VcsTurnHookError({
              detail: `Could not read source thread project before forking: ${String(cause)}`,
            }),
        ),
      );
      return Option.isSome(project) ? project.value.workspaceRoot : null;
    });
    return {
      ...inner,
      turnStarted: Effect.fn("WorldTurnHooks.turnStarted")(function* (input) {
        yield* inner.turnStarted(input);
        yield* eachCheckout(input.cwd, (cwd) => inner.turnStarted({ ...input, cwd }));
      }),
      sealTurn: Effect.fn("WorldTurnHooks.sealTurn")(function* (input) {
        yield* inner.sealTurn(input);
        yield* eachCheckout(input.cwd, (cwd) => inner.sealTurn({ ...input, cwd }));
      }),
      prepareForkWorkspace: Effect.fn("WorldTurnHooks.prepareForkWorkspace")(function* (input) {
        const sourceCwd = yield* resolveSourceCwd(input.sourceThreadId);
        if (sourceCwd !== null) {
          const worlds = yield* WorldThreadHooks;
          const isTask = (yield* worlds.instructions(sourceCwd)) !== undefined;
          if (isTask) {
            const workerPath = yield* worlds
              .prepareWorkerWorkspace({
                cwd: sourceCwd,
                worker: taskWorldWorkerId("fork", input.targetThreadId),
              })
              .pipe(
                Effect.mapError(
                  (reason) =>
                    new VcsTurnHookError({
                      detail: `Could not create an isolated jj workspace for the forked thread: ${reason}`,
                    }),
                ),
              );
            if (workerPath === undefined) {
              return yield* new VcsTurnHookError({
                detail: "Could not resolve the Task World to isolate the forked thread.",
              });
            }
            return workerPath;
          }
        }
        return yield* inner.prepareForkWorkspace(input);
      }),
    };
  }),
);

/**
 * After a rewind restored `checkout` with Git to the end of run `ordinal`, the thread's jj changes
 * from later turns go, so the next turn's seal holds only that turn's files. Their files stay as
 * Git restored them; a change some remote has stays too.
 */
export const abandonUndoneTurns = Effect.fn("WorldTurnHooks.abandonUndoneTurns")(function* (input: {
  readonly checkout: string;
  readonly threadId: ThreadId;
  readonly ordinal: number;
}) {
  const jj = (operation: string, args: ReadonlyArray<string>) =>
    runWorkspaceCommandOrFail({ operation, command: "jj", args: ["-R", input.checkout, ...args] });
  const sealed = yield* jj("WorldTurnHooks.undoneTurns", [
    "log",
    "--no-graph",
    "-r",
    `((::@ & mutable()) ~ @ ~ ::remote_bookmarks()) & ${threadTrailerRevset(input.threadId)}`,
    "-T",
    `commit_id ++ " " ++ trailers.filter(|t| t.key() == "${JJ_TURN_TRAILER}").map(|t| t.value()).join(" ") ++ "\\n"`,
  ]);
  const undone = sealed.split("\n").flatMap((line) => {
    const [commit, ...turns] = line.trim().split(" ");
    return commit !== undefined &&
      commit !== "" &&
      turns.some((turn) => Number.parseInt(turn, 10) > input.ordinal)
      ? [commit]
      : [];
  });
  if (undone.length === 0) return;
  yield* jj("WorldTurnHooks.abandonUndoneTurns", ["abandon", "--restore-descendants", ...undone]);
});
