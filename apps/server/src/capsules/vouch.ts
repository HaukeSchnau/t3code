import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * The worlds a pending worldfs upgrade waits on that T3 can vouch for, by the daemon's key: those
 * where no thread that shares the world, as a fork shares its parent's, runs anything.
 */
export const idleWorldKeys = Effect.fn("ThreadMoves.idleWorldKeys")(function* <E, R>(
  waitingFor: ReadonlySet<string>,
  usersByRoot: ReadonlyMap<string, ReadonlyArray<ThreadId>>,
  keyOf: (root: string) => Effect.Effect<string | undefined, never, R>,
  runs: (threadId: ThreadId) => Effect.Effect<boolean, E, R>,
) {
  const idle: Array<string> = [];
  for (const [root, users] of usersByRoot) {
    const key = yield* keyOf(root);
    if (key === undefined || !waitingFor.has(key)) continue;
    if (Option.isNone(yield* Effect.findFirst(users, runs))) idle.push(key);
  }
  return idle;
});
