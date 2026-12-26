import { FollowUpMap } from "@t3tools/contracts/followUps";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const decodeMap = Schema.decodeUnknownEffect(Schema.fromJsonString(FollowUpMap));

/**
 * Follows the map file the host's configuration writes. `refresh` re-reads it and reports whether
 * the map changed. A file that cannot be read or decoded keeps the last good map; a missing file
 * clears it.
 */
export const makeReader = Effect.fn("FollowUpMap.makeReader")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const state = yield* Ref.make<{ readonly seen: string | null; readonly map: FollowUpMap | null }>(
    { seen: null, map: null },
  );

  const refresh = Effect.gen(function* () {
    const read = yield* fs.readFileString(file).pipe(Effect.result);
    const seen = Result.isSuccess(read)
      ? `content:${read.success}`
      : read.failure.reason._tag === "NotFound"
        ? "missing"
        : `error:${read.failure.message}`;
    const last = yield* Ref.get(state);
    // Each state logs once, not on every tick.
    if (seen === last.seen) return false;
    if (Result.isFailure(read)) {
      const missing = seen === "missing";
      yield* missing
        ? Effect.logWarning("The follow-up map file is missing", { file })
        : Effect.logError("Could not read the follow-up map", { file, cause: read.failure });
      yield* Ref.set(state, { seen, map: missing ? null : last.map });
      return missing && last.map !== null;
    }
    const decoded = yield* Effect.result(decodeMap(read.success));
    if (Result.isFailure(decoded)) {
      yield* Effect.logError("The follow-up map is invalid; keeping the last one", {
        file,
        cause: decoded.failure,
      });
      yield* Ref.set(state, { seen, map: last.map });
      return false;
    }
    yield* Ref.set(state, { seen, map: decoded.success });
    return true;
  });

  return {
    current: Ref.get(state).pipe(Effect.map((current) => current.map)),
    refresh,
  };
});
