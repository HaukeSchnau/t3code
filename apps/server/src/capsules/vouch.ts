import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { waitedOnWorlds } from "../world/worldfsRelease.ts";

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
  for (const world of yield* waitedOnWorlds(waitingFor, usersByRoot, keyOf)) {
    if (Option.isNone(yield* Effect.findFirst(world.users, runs))) idle.push(world.key);
  }
  return idle;
});
