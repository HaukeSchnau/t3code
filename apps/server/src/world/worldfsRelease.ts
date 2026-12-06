/**
 * The upgrade the host's worldfs daemon has pending (patches/worldfs.md). The daemon is a
 * long-running user unit that moves to a new release only once no thread runs, so T3 vouches for
 * the worlds it waits on that run nothing (`ThreadMoves`, `vouchIdleThreads`), and at a forced
 * release restart stops them first (`stopWorldsForRelease`).
 */
import type { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CapsuleResidue } from "./ThreadWorldLauncher.ts";
import { threadWorldRoot } from "./threadWorldPaths.ts";
import { worldfsRequest, worldfsSocketPath } from "./WorldfsClient.ts";

const STATS_TIMEOUT_MS = 5_000;
// The daemon checks its release before it answers, after the catalog poll that may hold it.
const UPGRADE_TIMEOUT_MS = 15_000;

const PendingUpgrade = Schema.Struct({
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
const decodeStats = Schema.decodeUnknownOption(PendingUpgrade);

/** The daemon's `stats`, or none when it doesn't answer. */
export const worldfsStats = Effect.gen(function* () {
  const socket = worldfsSocketPath(yield* HostProcess.Environment);
  return yield* worldfsRequest(socket, { method: "stats" }, STATS_TIMEOUT_MS).pipe(
    Effect.map(decodeStats),
    Effect.orElseSucceed(() => Option.none()),
  );
}).pipe(Effect.withSpan("Worldfs.stats"));

/**
 * `upgrade`: what the pending upgrade waits on, after the daemon vouched for `idle` as of `since`.
 * A daemon from before forced upgrades answers with its last poll's state.
 */
const worldfsUpgrade = Effect.fn("Worldfs.upgrade")(function* (
  socket: string,
  vouch?: { readonly idle: ReadonlyArray<string>; readonly since: number },
) {
  const answer = yield* worldfsRequest(socket, { method: "upgrade", ...vouch }, UPGRADE_TIMEOUT_MS);
  return Option.getOrUndefined(decodeStats(answer))?.upgrade ?? undefined;
});

/** The threads that share each thread world, by its root. */
export function worldUsers(
  baseDir: string,
  threads: Iterable<{ readonly threadId: ThreadId; readonly worktreePath: string | null }>,
): ReadonlyMap<string, ReadonlyArray<ThreadId>> {
  const users = new Map<string, Array<ThreadId>>();
  for (const { threadId, worktreePath } of threads) {
    const root = worktreePath === null ? undefined : threadWorldRoot(baseDir, worktreePath);
    if (root !== undefined) users.set(root, [...(users.get(root) ?? []), threadId]);
  }
  return users;
}

/**
 * The thread worlds a pending upgrade waits on, with the daemon's key and the threads that share
 * each, as a fork shares its parent's.
 */
export const waitedOnWorlds = Effect.fn("Worldfs.waitedOnWorlds")(function* <R>(
  waitingFor: ReadonlySet<string>,
  usersByRoot: ReadonlyMap<string, ReadonlyArray<ThreadId>>,
  keyOf: (root: string) => Effect.Effect<string | undefined, never, R>,
) {
  const worlds: Array<{ root: string; key: string; users: ReadonlyArray<ThreadId> }> = [];
  for (const [root, users] of usersByRoot) {
    const key = yield* keyOf(root);
    if (key !== undefined && waitingFor.has(key)) worlds.push({ root, key, users });
  }
  return worlds;
});

/**
 * At T3's forced release restart, before any turn starts again: stops every thread world the
 * daemon's pending upgrade waits on and vouches for them, so the daemon follows its release now
 * instead of once they are idle. Returns what ran, by thread: what names a thread of its world
 * goes to that thread, the rest to every thread of the world.
 */
export const stopWorldsForRelease = Effect.fn("Worldfs.stopWorldsForRelease")(function* <
  E,
  R,
>(input: {
  readonly usersByRoot: ReadonlyMap<string, ReadonlyArray<ThreadId>>;
  readonly keyOf: (root: string) => Effect.Effect<string | undefined, never, R>;
  readonly stop: (root: string) => Effect.Effect<ReadonlyArray<CapsuleResidue>, E, R>;
}) {
  const socket = worldfsSocketPath(yield* HostProcess.Environment);
  // The daemon holds a world launched after this busy, though the vouch reaches it later.
  const since = yield* Clock.currentTimeMillis;
  const stopped = new Map<ThreadId, Array<CapsuleResidue>>();
  const pending = yield* worldfsUpgrade(socket).pipe(
    Effect.catch((error) =>
      Effect.logInfo("worldfs follows its release once its threads are idle", {
        reason: error.message,
      }).pipe(Effect.as(undefined)),
    ),
  );
  const waitingFor = new Set(pending?.waitingFor ?? []);
  if (waitingFor.size === 0) return stopped;
  const worlds = yield* waitedOnWorlds(waitingFor, input.usersByRoot, input.keyOf);
  const results = yield* Effect.forEach(
    worlds,
    (world) =>
      input.stop(world.root).pipe(
        Effect.map((residue) => ({ ...world, residue })),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not stop a thread world for worldfs's release", {
            root: world.root,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      ),
    { concurrency: 4 },
  );
  const done = results.filter((world) => world !== undefined);
  if (done.length > 0) {
    const after = yield* worldfsUpgrade(socket, {
      idle: done.map((world) => world.key),
      since,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("worldfs did not take the vouch for stopped worlds", {
          reason: error.message,
        }).pipe(Effect.as(undefined)),
      ),
    );
    yield* Effect.logInfo("Stopped thread worlds so worldfs follows its release", {
      stopped: done.map((world) => world.key),
      waitingFor: after?.waitingFor ?? [],
    });
  }
  for (const world of done) {
    for (const entry of world.residue) {
      const own =
        entry.kind === "process" ? world.users.find((user) => user === entry.thread) : undefined;
      for (const threadId of own === undefined ? world.users : [own]) {
        stopped.set(threadId, [...(stopped.get(threadId) ?? []), entry]);
      }
    }
  }
  return stopped;
});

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
