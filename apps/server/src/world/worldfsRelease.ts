/**
 * Whether this host's worldfs daemon runs the build this T3 release ships (patches/worldfs.md).
 * The daemon is a long-running user unit that moves to a new release only once no thread runs,
 * so on a busy host it can run an older build than the T3 that calls it for hours. On 4 Dec a
 * move from dev-hauke failed with `unknown method "hold"` for that reason.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { worldfsRequest, worldfsSocketPath } from "./WorldfsClient.ts";

const STATS_TIMEOUT_MS = 5_000;

export const WorldfsStats = Schema.Struct({
  revision: Schema.optional(Schema.String),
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

/**
 * Why capsule work on this host would meet a worldfs daemon from another release, or undefined.
 * The release names the daemon it ships in `T3CODE_WORLDFS_REVISION`; elsewhere, as in a dev
 * server, a daemon that waits to upgrade is the sign.
 */
export const worldfsBehind = Effect.fn("Worldfs.behind")(function* (label: string) {
  const expected = (yield* HostProcess.Environment).T3CODE_WORLDFS_REVISION;
  const stats = yield* worldfsStats;
  // One that doesn't answer can't hold or pack the thread either, so nothing may stop for it.
  if (Option.isNone(stats)) return `worldfs on ${label} does not answer.`;
  const { revision, upgrade } = stats.value;
  const behind =
    expected !== undefined && expected !== ""
      ? revision !== expected
      : upgrade !== undefined && upgrade !== null;
  if (!behind) return undefined;
  const waiting = upgrade?.waitingFor?.length ?? 0;
  return `worldfs on ${label} runs build ${revision ?? "unknown"}, not the one this T3 release ships${
    expected ? ` (${expected})` : ""
  }. It updates itself once ${
    waiting === 0
      ? "its threads are idle"
      : `${waiting === 1 ? "1 thread that still runs is" : `${waiting} threads that still run are`} idle`
  }.`;
});
