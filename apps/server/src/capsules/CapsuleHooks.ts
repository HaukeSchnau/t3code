import type { EnvironmentId, OrchestrationV2AppThread } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface TurnMove {
  readonly environmentId: EnvironmentId;
  readonly reason: string;
}

/**
 * What message dispatch asks before it starts a turn (patches/capsules.md): whether the turn would
 * wait here and another host has room, so the thread moves there and the message starts its turn
 * there.
 * The defaults never move, so hosts and tests without capsules never notice.
 */
export const CapsuleHooks = Context.Reference<{
  readonly moveForTurn: (
    thread: Pick<
      OrchestrationV2AppThread,
      "id" | "projectId" | "worktreePath" | "providerInstanceId" | "move" | "createdAt"
    >,
  ) => Effect.Effect<TurnMove | undefined>;
  /** Starts the move after the message is held; a failed move releases the message here. */
  readonly startMove: (input: {
    readonly threadId: OrchestrationV2AppThread["id"];
    readonly move: TurnMove;
  }) => Effect.Effect<void>;
}>("t3/capsules/CapsuleHooks", {
  defaultValue: () => ({
    moveForTurn: () => Effect.undefined,
    startMove: () => Effect.void,
  }),
});
