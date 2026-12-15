import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ReleaseLease from "../src/status/ReleaseLease.ts";

/**
 * The release updater's lease (patches/release-lease.md) on the test clock: it lives from
 * `heldAfter` into the story, and recovery finds the restart `restartMarked` until a startup
 * clears it. The real lease needs the updater's tool calls to take it.
 */
export const layer = (options: {
  readonly heldAfter?: Duration.Input;
  readonly restartMarked?: "idle" | "forced";
}) =>
  Layer.effect(
    ReleaseLease.ReleaseLease,
    Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis;
      const heldAfter =
        options.heldAfter === undefined ? undefined : Duration.toMillis(options.heldAfter);
      const held =
        heldAfter === undefined
          ? Effect.succeed(false)
          : Effect.map(Clock.currentTimeMillis, (now) => now - start >= heldAfter);
      const marked = yield* Ref.make(options.restartMarked);
      return ReleaseLease.ReleaseLease.of({
        held,
        forced: () => Effect.succeed(false),
        grant: () => Effect.die("Stories don't grant the release lease"),
        release: () => Effect.void,
        admitTurnStarts: (claim) => Effect.flatMap(held, claim),
        admitDispatch: (dispatch) => dispatch,
        holdTool: () => Effect.void,
        heldTools: Effect.succeed(new Set()),
        markRestart: Effect.void,
        restartMarked: Ref.get(marked),
        clearRestart: Ref.set(marked, undefined),
      });
    }),
  );
