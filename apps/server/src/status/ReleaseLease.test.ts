import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ReleaseLease from "./ReleaseLease.ts";

const layer = (restartAfterHours?: string) =>
  ReleaseLease.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-release-lease-" })),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    Layer.provide(
      Layer.succeed(
        HostProcess.Environment,
        restartAfterHours === undefined
          ? {}
          : { T3CODE_RELEASE_RESTART_AFTER_HOURS: restartAfterHours },
      ),
    ),
  );

it.effect("holds a tool call until the lease is released or expires", () =>
  Effect.gen(function* () {
    const lease = yield* ReleaseLease.ReleaseLease;
    yield* lease.holdTool("toolu_free");

    const { leaseId } = yield* lease.grant(undefined);
    const held = yield* lease.holdTool("toolu_1").pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    assert.deepEqual([...(yield* lease.heldTools)], ["toolu_1"]);
    yield* lease.release(leaseId);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(held);
    assert.deepEqual([...(yield* lease.heldTools)], []);

    // An updater that aborts never releases its lease, so it ends on its own.
    const renewed = yield* lease.grant(undefined);
    yield* TestClock.adjust("90 seconds");
    assert.equal((yield* lease.grant(renewed.leaseId)).leaseId, renewed.leaseId);
    yield* TestClock.adjust("90 seconds");
    assert.isTrue(yield* lease.held);
    yield* TestClock.adjust("31 seconds");
    assert.isFalse(yield* lease.held);
  }).pipe(Effect.provide(layer())),
);

it.effect("restarts a busy host once the release has waited its hours", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-02T18:00:00.000Z"));
    const sixHours = yield* ReleaseLease.ReleaseLease.pipe(Effect.provide(layer()));
    assert.isFalse(yield* sixHours.forced(undefined));
    assert.isFalse(yield* sixHours.forced("2026-12-02T12:00:01.000Z"));
    assert.isTrue(yield* sixHours.forced("2026-12-02T12:00:00.000Z"));
    const test = yield* ReleaseLease.ReleaseLease.pipe(Effect.provide(layer("0.01")));
    assert.isTrue(yield* test.forced("2026-12-02T17:59:00.000Z"));
    const unreadable = yield* ReleaseLease.ReleaseLease.pipe(Effect.provide(layer("soon")));
    assert.isFalse(yield* unreadable.forced("2026-12-02T17:00:00.000Z"));
  }),
);

it.effect(
  "tells the next start that the server stopped under a lease, and whether it was forced",
  () =>
    Effect.gen(function* () {
      const lease = yield* ReleaseLease.ReleaseLease;
      yield* lease.markRestart;
      assert.isUndefined(yield* lease.restartMarked);
      const { leaseId } = yield* lease.grant(undefined);
      yield* lease.markRestart;
      // The mark stays until a startup recovered from the restart.
      assert.equal(yield* lease.restartMarked, "idle");
      assert.equal(yield* lease.restartMarked, "idle");
      yield* lease.clearRestart;
      assert.isUndefined(yield* lease.restartMarked);
      yield* lease.clearRestart;

      // The updater renews the lease of a release that waited past its time.
      yield* lease.grant(leaseId, true);
      yield* lease.markRestart;
      assert.equal(yield* lease.restartMarked, "forced");
      yield* lease.clearRestart;
    }).pipe(Effect.provide(layer())),
);

it.effect("grants a lease only once turn-start claims in flight have finished", () =>
  Effect.gen(function* () {
    const lease = yield* ReleaseLease.ReleaseLease;
    const claimed = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const claim = yield* lease
      .admitTurnStarts((excluded) =>
        Deferred.succeed(claimed, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as(excluded),
        ),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(claimed);
    const granted = yield* lease.grant(undefined).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.isUndefined(granted.pollUnsafe());
    yield* Deferred.succeed(finish, undefined);
    assert.isFalse(yield* Fiber.join(claim));
    yield* Fiber.join(granted);
    assert.isTrue(yield* lease.admitTurnStarts(Effect.succeed));
  }).pipe(Effect.provide(layer())),
);

it.effect("grants a lease only once a message dispatch that read the lease has committed", () =>
  Effect.gen(function* () {
    const lease = yield* ReleaseLease.ReleaseLease;
    const read = yield* Deferred.make<boolean>();
    const commit = yield* Deferred.make<void>();
    const dispatch = yield* lease
      .admitDispatch(
        lease.held.pipe(
          Effect.tap((held) => Deferred.succeed(read, held)),
          Effect.tap(() => Deferred.await(commit)),
          // A dispatch can dispatch again under its own admission.
          Effect.tap(() => lease.admitDispatch(Effect.void)),
        ),
      )
      .pipe(Effect.forkChild);
    assert.isFalse(yield* Deferred.await(read));
    const granted = yield* lease.grant(undefined).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.isUndefined(granted.pollUnsafe());
    yield* Deferred.succeed(commit, undefined);
    yield* Fiber.join(dispatch);
    yield* Fiber.join(granted);
    assert.isTrue(yield* lease.admitDispatch(lease.held));
  }).pipe(Effect.provide(layer())),
);

it.effect("grants a lease while commands that arrived after the grant still run", () =>
  Effect.gen(function* () {
    const lease = yield* ReleaseLease.ReleaseLease;
    const finishEarly = yield* Deferred.make<void>();
    const early = yield* lease.admitDispatch(Deferred.await(finishEarly)).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    const granted = yield* lease.grant(undefined).pipe(Effect.forkChild);
    yield* Effect.yieldNow;

    // Commands keep arriving and overlap; each reads the lease and none waits for the grant.
    const finishLate = yield* Deferred.make<void>();
    const late = yield* Effect.forEach(
      Array.from({ length: 10 }),
      () => lease.admitDispatch(Effect.tap(lease.held, () => Deferred.await(finishLate))),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.isUndefined(granted.pollUnsafe());

    yield* Deferred.succeed(finishEarly, undefined);
    yield* Fiber.join(early);
    yield* Fiber.join(granted);
    assert.isUndefined(late.pollUnsafe());
    yield* Deferred.succeed(finishLate, undefined);
    assert.deepEqual(
      yield* Fiber.join(late),
      Array.from({ length: 10 }, () => true),
    );
  }).pipe(Effect.provide(layer())),
);

it.effect("drops a lease whose grant was interrupted while it waited", () =>
  Effect.gen(function* () {
    const lease = yield* ReleaseLease.ReleaseLease;
    const finish = yield* Deferred.make<void>();
    const dispatch = yield* lease.admitDispatch(Deferred.await(finish)).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    const granted = yield* lease.grant(undefined).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.isTrue(yield* lease.held);
    yield* Fiber.interrupt(granted);
    assert.isFalse(yield* lease.held);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(dispatch);
  }).pipe(Effect.provide(layer())),
);

it.effect("starts a lease's time once the claims it waited for have finished", () =>
  Effect.gen(function* () {
    const lease = yield* ReleaseLease.ReleaseLease;
    const finish = yield* Deferred.make<void>();
    const claim = yield* lease.admitTurnStarts(() => Deferred.await(finish)).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    const granted = yield* lease.grant(undefined).pipe(Effect.forkChild);
    yield* Effect.yieldNow;

    yield* TestClock.adjust("3 minutes");
    assert.isTrue(yield* lease.admitTurnStarts(Effect.succeed));
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(claim);
    const { expiresAt } = yield* Fiber.join(granted);
    // The test clock starts at 0; the lease runs two minutes from the grant at three.
    assert.equal(expiresAt, 5 * 60_000);
    yield* TestClock.adjust("119 seconds");
    assert.isTrue(yield* lease.held);
    yield* TestClock.adjust("1 second");
    assert.isFalse(yield* lease.held);
  }).pipe(Effect.provide(layer())),
);

it.effect("drops a lease whose grant failed", () =>
  Effect.gen(function* () {
    const lease = yield* ReleaseLease.ReleaseLease;
    const failing = Logger.make(() => {
      throw new Error("logger failed");
    });
    const exit = yield* lease
      .grant(undefined)
      .pipe(Effect.provide(Logger.layer([failing], { mergeWithExisting: false })), Effect.exit);
    assert.isTrue(exit._tag === "Failure");
    assert.isFalse(yield* lease.held);
  }).pipe(Effect.provide(layer())),
);
