/**
 * A thread world's root is the world repo, which has no jj, so the jj turn hooks never reach the
 * repos it checks out (patches/worlds.md). These hooks start and seal each checkout's turn too,
 * so every checkout keeps one jj change per turn with T3's trailers, as a jj project does.
 */
import { JJ_TURN_TRAILER, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { threadTrailerRevset } from "../jj/JjTurnService.ts";
import { VcsTurnHooks } from "../orchestration-v2/VcsTurnHooks.ts";
import { runWorkspaceCommandOrFail } from "../workspace/WorkspaceCommand.ts";
import { WorldThreadHooks } from "./WorldThreadHooks.ts";

const CHECKOUT_CONCURRENCY = 4;

/** Wraps the `VcsTurnHooks` it is given. */
export const layer = Layer.effect(
  VcsTurnHooks,
  Effect.gen(function* () {
    const inner = yield* VcsTurnHooks;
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
