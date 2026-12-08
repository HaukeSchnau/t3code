import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";

import * as ServerConfig from "../config.ts";

/**
 * How long a lease lives after its last renewal. The updater renews it while it waits for tool
 * calls and stops the server seconds after its last call, so a lease outlives the updater only
 * when an attempt aborts.
 */
const RELEASE_LEASE_TTL_MS = 2 * 60 * 1000;

/** How long a release may wait for an idle host before it restarts T3 at a tool boundary. */
const DEFAULT_RELEASE_RESTART_AFTER_HOURS = 6;

/**
 * Host configuration, not a setting a client may write: fleet sets it per host. A positive number
 * of hours; fractions let a test shorten the wait.
 */
const releaseRestartAfterMs = (value: string | undefined) => {
  const hours = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
  return (
    (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_RELEASE_RESTART_AFTER_HOURS) * 3_600_000
  );
};

interface Lease {
  readonly id: string;
  readonly expiresAt: number;
  /** Granted for a release that waited past its time, which restarts T3 although it is busy. */
  readonly forced: boolean;
}

/** Claims and commands in flight that were admitted in one epoch. */
interface Admitted {
  readonly count: number;
  readonly drained: Deferred.Deferred<void>;
}

interface Granting {
  readonly lease: Lease;
  /** Set for a new lease: the epochs it waits for. */
  readonly drained: ReadonlyArray<Deferred.Deferred<void>> | undefined;
}

interface State {
  readonly lease: Lease | null;
  /** A new lease starts a new epoch. */
  readonly epoch: number;
  readonly admitted: ReadonlyMap<number, Admitted>;
}

/**
 * The release updater's lease (patches/release-lease.md). While one lives, this server starts no
 * turns, admits no placed threads and holds Claude's tool calls, so nothing starts between the
 * updater's check and the restart.
 */
export class ReleaseLease extends Context.Service<
  ReleaseLease,
  {
    readonly held: Effect.Effect<boolean>;
    /** Whether a release that has waited since `waitingSince` restarts T3 although it is busy. */
    readonly forced: (waitingSince: string | undefined) => Effect.Effect<boolean>;
    /**
     * Renews `leaseId` while it lives; otherwise grants a new lease, which holds from that moment
     * and returns once the claims and commands admitted before it have finished. `forced` records
     * that the restart it leads to is a forced one.
     */
    readonly grant: (
      leaseId: string | undefined,
      forced?: boolean,
    ) => Effect.Effect<{ readonly leaseId: string; readonly expiresAt: number }>;
    readonly release: (leaseId: string) => Effect.Effect<void>;
    /**
     * Runs a turn-start claim with whether a lease lives. A grant waits for claims admitted before
     * it, so a claim never starts a turn on a reading of the lease taken before the grant.
     */
    readonly admitTurnStarts: <A, E, R>(
      claim: (excluded: boolean) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Runs an orchestrator command, which may read the lease and commit a steer or restart, so a
     * grant waits until a command admitted before it committed. Admission never waits, since
     * commands nest and run under thread locks.
     */
    readonly admitDispatch: <A, E, R>(dispatch: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** Holds a tool call until no lease lives. A restart ends it before it runs. */
    readonly holdTool: (toolUseId: string) => Effect.Effect<void>;
    /** Tool calls `holdTool` holds now: they wait rather than run. */
    readonly heldTools: Effect.Effect<ReadonlySet<string>>;
    /**
     * First thing at shutdown: records that a lease lives, so recovery sends the turns it held
     * instead of holding them for review, even if the stop cuts shutdown short.
     */
    readonly markRestart: Effect.Effect<void>;
    /**
     * Whether the server stopped under a lease, until a startup recovers from it: `forced` when a
     * release that waited past its time restarted it although it was busy.
     */
    readonly restartMarked: Effect.Effect<"idle" | "forced" | undefined>;
    /** After startup recovery committed the turns the lease held. */
    readonly clearRestart: Effect.Effect<void>;
  }
>()("t3/status/ReleaseLease") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const markerPath = path.join(config.stateDir, "release-lease-restart");
  const environment = yield* HostProcess.Environment;
  const restartAfter = releaseRestartAfterMs(environment.T3CODE_RELEASE_RESTART_AFTER_HOURS);

  const forced = (waitingSince: string | undefined) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        const since = waitingSince === undefined ? Number.NaN : Date.parse(waitingSince);
        return Number.isFinite(since) && now - since >= restartAfter;
      }),
    );
  // A grant takes the lease at once and waits only for claims and commands admitted before it, so
  // later arrivals read the lease, never delay the grant, and never wait for it.
  const state = yield* Ref.make<State>({ lease: null, epoch: 0, admitted: new Map() });
  const tools = yield* Ref.make<ReadonlySet<string>>(new Set());

  const liveLease = Effect.zipWith(Clock.currentTimeMillis, Ref.get(state), (now, current) =>
    current.lease !== null && now < current.lease.expiresAt ? current.lease : null,
  );
  const held = Effect.map(liveLease, (lease) => lease !== null);

  const release = (leaseId: string) =>
    Ref.update(state, (current) =>
      current.lease?.id === leaseId ? { ...current, lease: null } : current,
    );

  const grant = Effect.fn("ReleaseLease.grant")(function* (
    leaseId: string | undefined,
    forced = false,
  ) {
    const newId = yield* random.uuidV4();
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const next = yield* Ref.modify(state, (current): readonly [Granting, State] => {
          if (
            leaseId !== undefined &&
            current.lease !== null &&
            current.lease.id === leaseId &&
            now < current.lease.expiresAt
          ) {
            const lease = { id: leaseId, expiresAt: now + RELEASE_LEASE_TTL_MS, forced };
            return [
              { lease, drained: undefined },
              { ...current, lease },
            ];
          }
          // A new lease doesn't expire while it waits, so its time runs from the grant.
          const lease = { id: newId, expiresAt: Number.POSITIVE_INFINITY, forced };
          const drained = [...current.admitted.values()].map((admitted) => admitted.drained);
          return [
            { lease, drained },
            { ...current, lease, epoch: current.epoch + 1 },
          ];
        });
        if (next.drained === undefined)
          return { leaseId: next.lease.id, expiresAt: next.lease.expiresAt };
        const drained = next.drained;
        // Any end short of the grant drops the new lease, so a failed grant frees the server.
        return yield* Effect.gen(function* () {
          yield* restore(
            Effect.logInfo("A T3 release took the restart lease", { leaseId: newId }).pipe(
              Effect.andThen(Effect.forEach(drained, Deferred.await, { discard: true })),
            ),
          );
          const expiresAt = (yield* Clock.currentTimeMillis) + RELEASE_LEASE_TTL_MS;
          yield* Ref.update(state, (current) =>
            current.lease?.id === newId
              ? { ...current, lease: { ...current.lease, expiresAt } }
              : current,
          );
          return { leaseId: newId, expiresAt };
        }).pipe(Effect.onError(() => release(newId)));
      }),
    );
  });

  const admit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Ref.modify(state, (current) => {
        const admitted = current.admitted.get(current.epoch);
        const next = {
          count: (admitted?.count ?? 0) + 1,
          drained: admitted?.drained ?? Deferred.makeUnsafe<void>(),
        };
        return [
          current.epoch,
          { ...current, admitted: new Map(current.admitted).set(current.epoch, next) },
        ];
      }),
      () => effect,
      (epoch) =>
        Ref.modify(state, (current) => {
          const admitted = current.admitted.get(epoch);
          if (admitted === undefined) return [undefined, current];
          const next = new Map(current.admitted);
          if (admitted.count > 1) next.set(epoch, { ...admitted, count: admitted.count - 1 });
          else next.delete(epoch);
          return [
            admitted.count > 1 ? undefined : admitted.drained,
            { ...current, admitted: next },
          ];
        }).pipe(
          Effect.flatMap((drained) =>
            drained === undefined ? Effect.void : Deferred.succeed(drained, undefined),
          ),
        ),
    );

  const admitTurnStarts = <A, E, R>(claim: (excluded: boolean) => Effect.Effect<A, E, R>) =>
    admit(Effect.flatMap(held, claim));

  const awaitOpen = held.pipe(
    Effect.repeat({ until: (isHeld) => !isHeld, schedule: Schedule.spaced("500 millis") }),
    Effect.asVoid,
  );

  const holdTool = Effect.fn("ReleaseLease.holdTool")(function* (toolUseId: string) {
    if (!(yield* held)) return;
    yield* Ref.update(tools, (current) => new Set(current).add(toolUseId));
    yield* awaitOpen.pipe(
      Effect.ensuring(
        Ref.update(tools, (current) => {
          const next = new Set(current);
          next.delete(toolUseId);
          return next;
        }),
      ),
    );
  });

  const markRestart = Effect.gen(function* () {
    const lease = yield* liveLease;
    if (lease === null) return;
    yield* fs
      .writeFileString(markerPath, lease.forced ? "forced" : "")
      .pipe(
        Effect.catch((cause) => Effect.logWarning("Could not record the lease restart", cause)),
      );
  });

  const restartMarked = fs.readFileString(markerPath).pipe(
    Effect.map((marker) => (marker.trim() === "forced" ? ("forced" as const) : ("idle" as const))),
    Effect.orElseSucceed(() => undefined),
  );

  const clearRestart = fs
    .remove(markerPath, { force: true })
    .pipe(Effect.catch((cause) => Effect.logWarning("Could not clear the lease restart", cause)));

  return ReleaseLease.of({
    held,
    admitTurnStarts,
    admitDispatch: admit,
    forced,
    grant,
    release,
    holdTool,
    heldTools: Ref.get(tools),
    markRestart,
    restartMarked,
    clearRestart,
  });
});

export const layer = Layer.effect(ReleaseLease, make);
