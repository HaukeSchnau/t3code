/**
 * The upgrade the host's worldfs daemon has pending (patches/worldfs.md). The daemon is a
 * long-running user unit that moves to a new release only once no thread runs, so T3 vouches for
 * the worlds it waits on that run nothing (`ThreadMoves`, `vouchIdleThreads`).
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { worldfsRequest, worldfsSocketPath } from "./WorldfsClient.ts";

const STATS_TIMEOUT_MS = 5_000;

const WorldfsStats = Schema.Struct({
  upgrade: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        revision: Schema.String,
        since: Schema.String,
        waitingFor: Schema.NullOr(Schema.Array(Schema.String)),
      }),
    ),
  ),
});
const decodeStats = Schema.decodeUnknownOption(WorldfsStats);

/** The daemon's `stats`, or none when it doesn't answer. */
export const worldfsStats = Effect.gen(function* () {
  const socket = worldfsSocketPath(yield* HostProcess.Environment);
  return yield* worldfsRequest(socket, { method: "stats" }, STATS_TIMEOUT_MS).pipe(
    Effect.map(decodeStats),
    Effect.orElseSucceed(() => Option.none()),
  );
}).pipe(Effect.withSpan("Worldfs.stats"));

// A thread no daemon registers: importing it changes nothing anywhere.
const PROBE_THREAD = "t3-capsule-probe";

/**
 * Why worldfs on this host can't take part in a capsule move, or undefined. It must answer and
 * know the capsule methods, whatever its build: a daemon that can import answers an import of a
 * thread it doesn't have with `unknown-thread`, one from before capsules with `unknown method`.
 */
export const worldfsCannotMove = Effect.fn("Worldfs.cannotMove")(function* (label: string) {
  const socket = worldfsSocketPath(yield* HostProcess.Environment);
  const refused = yield* worldfsRequest(
    socket,
    { method: "import", thread: PROBE_THREAD },
    STATS_TIMEOUT_MS,
  ).pipe(Effect.flip, Effect.option);
  if (Option.isNone(refused) || refused.value.code === "unknown-thread") return undefined;
  const { code, message } = refused.value;
  if (code === "unavailable") return `worldfs on ${label} does not answer`;
  return message === 'unknown method "import"'
    ? `worldfs on ${label} runs a build from before capsules; it updates itself once none of its threads runs`
    : `worldfs on ${label} can't take a capsule: ${message}`;
});
