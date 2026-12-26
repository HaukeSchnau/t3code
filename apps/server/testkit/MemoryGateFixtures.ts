import { PlacementError } from "@t3tools/contracts/placement";
import { type RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as LocalPlacement from "../src/placement/LocalPlacement.ts";

/**
 * Placement's memory gate (patches/fleet-placement.md): a turn start stays in the outbox until the
 * story admits its run. The real gate decides by the memory of the host that runs the tests.
 */
export const make = () => {
  const admitted = new Set<RunId>();
  const starts = Effect.sync(() => [...admitted]);
  return {
    admit: (runId: RunId) => admitted.add(runId),
    layer: Layer.succeed(
      LocalPlacement.LocalPlacement,
      LocalPlacement.LocalPlacement.of({
        admitStarts: starts,
        admittedStarts: starts,
        waitingTurns: Effect.succeed({ starts: [], note: "has no room" }),
        admitArrival: () => Effect.succeed("Stories move no threads here"),
        startArrival: () => Effect.void,
        report: () => Effect.die("Stories don't place threads"),
        drain: () => Effect.void,
        drainingSince: Effect.undefined,
        endDrain: Effect.void,
        admit: (placement) => Effect.succeed({ placement, release: Effect.void }),
        awaitRoom: () => Effect.void,
        startNow: () => Effect.void,
        projectPeakBytes: () => Effect.undefined,
        hydrate: () => new PlacementError({ message: "This host clones no repositories." }),
      }),
    ),
  };
};
