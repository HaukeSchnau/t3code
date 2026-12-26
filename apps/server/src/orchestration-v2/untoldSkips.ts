import type { MessageId, ThreadAskId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";

import { isActiveRun } from "./CommandPolicy.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import { isSkipped } from "./ThreadAskDecider.ts";

/** Records on the asks that a prompt the provider took told the agent of them. */
export type OnSkipsTold = (told: {
  readonly askIds: ReadonlyArray<ThreadAskId>;
  readonly messageId: MessageId;
}) => Effect.Effect<void>;

/**
 * The skipped asks the prompt of `messageId` has to name (patches/needs-you.md): those no message
 * told the agent about yet. One the provider dropped unread told it nothing, and one sent again
 * tells it again.
 */
export const untoldSkips = Effect.fn("untoldSkips")(function* (
  store: ProjectionStore.ProjectionStoreV2Shape,
  { id: threadId, asks }: Pick<OrchestrationV2AppThread, "id" | "asks">,
  messageId: MessageId,
) {
  const skipped = (asks ?? []).filter(isSkipped);
  const wentUnread = Effect.fnUntraced(function* (teller: MessageId) {
    const item = yield* store.getTurnItem({
      threadId,
      itemId: IdAllocator.derive.userTurnItem({ messageId: teller }),
    });
    if (item === null || item.runId === null) return false;
    if (item.status === "cancelled") return true;
    const run = yield* store.getRun(threadId, item.runId);
    if (run === undefined || run.rootNodeId === null) return false;
    // A steer still waiting to be read when its run ended was never read.
    if (item.status === "pending") return !isActiveRun(run);
    if (run.userMessageId !== teller) return false;
    const { providerTurns } = yield* store.getRunProviderRecords(threadId, run.id, run.rootNodeId);
    return providerTurns.some((turn) => turn.promptDropped === true);
  });
  const tellers = new Set(
    skipped.flatMap(({ skipToldBy }) =>
      skipToldBy == null || skipToldBy === messageId ? [] : [skipToldBy],
    ),
  );
  const unread = new Set(yield* Effect.filter(tellers, wentUnread));
  return skipped.filter(
    ({ skipToldBy }) => skipToldBy == null || !tellers.has(skipToldBy) || unread.has(skipToldBy),
  );
});
