import type { ProviderThreadId, RunId, ThreadAskId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadAsk } from "@t3tools/contracts/threadAsks";
import * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";

import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import { isSkipped } from "./ThreadAskDecider.ts";

/** Records on the asks that the prompt of a run named them, once the provider took it. */
export type OnSkipsTold = (told: {
  readonly askIds: ReadonlyArray<ThreadAskId>;
  readonly runId: RunId;
}) => Effect.Effect<void>;

/**
 * The skipped asks a prompt of `run` has to name (patches/needs-you.md): every one of its
 * conversation, until a run whose prompt named it completed there. A dropped, replaced or failed
 * prompt so tells it again. Told twice, a skip costs a line; never told, the agent does it anyway.
 */
export function untoldSkips(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems"> & {
    readonly asks: ReadonlyArray<ThreadAsk> | null | undefined;
  },
  run: OrchestrationV2Run,
  providerThreadId: ProviderThreadId,
): ReadonlyArray<ThreadAsk> {
  const { runs } = projection;
  const skipped = (projection.asks ?? []).filter(isSkipped);
  if (skipped.length === 0) return skipped;
  const opening = runs
    .filter((candidate) => candidate.providerThreadId === providerThreadId)
    .reduce((first, candidate) => (candidate.ordinal < first.ordinal ? candidate : first), run);
  // A scheduled run's own session raised none of the thread's asks.
  if (isScheduledFreshRun(opening, projection.turnItems)) return [];
  const boundary = runs.find(
    (candidate) => candidate.ordinal === contextBoundaryOrdinal(projection),
  );
  const beforeClear = ({ source, raisedAt }: ThreadAsk) => {
    if (boundary === undefined) return false;
    if (source.type === "page") {
      const clearedAt = DateTime.toEpochMillis(boundary.startedAt ?? boundary.requestedAt);
      return Date.parse(raisedAt) < clearedAt;
    }
    const asking = runs.find((candidate) => candidate.id === source.runId);
    return asking === undefined || asking.ordinal < boundary.ordinal;
  };
  const wasTold = ({ skipToldIn }: ThreadAsk) => {
    if (skipToldIn == null) return false;
    const teller = runs.find((candidate) => candidate.id === skipToldIn);
    // Only completed runs are left out of a projection.
    if (teller === undefined) return true;
    return teller.status === "completed" && teller.providerThreadId === providerThreadId;
  };
  return skipped.filter((ask) => !beforeClear(ask) && !wasTold(ask));
}
