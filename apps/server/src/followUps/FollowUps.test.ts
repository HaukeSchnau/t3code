import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type FollowUpActor,
  FollowUpId,
  type FollowUpMap,
  type FollowUpOrigin,
} from "@t3tools/contracts/followUps";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { ServerConfig } from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as FollowUps from "./FollowUps.ts";

const agent: FollowUpActor = {
  kind: "agent",
  thread: { environmentId: EnvironmentId.make("env:home"), threadId: ThreadId.make("thread:a") },
};
const user: FollowUpActor = { kind: "user", thread: null };

/** What every agent writes with a new follow-up. */
const explained = {
  lane: "ready",
  summary: "Plain words for someone who never saw the thread.",
  next: "The one next step.",
} as const;

const MAP_FILE = "follow-up-map.json";

/** The service with its scheduled scans captured, so a test runs them on demand. */
const withFollowUps = <A, E>(
  body: (input: {
    readonly followUps: FollowUps.FollowUps["Service"];
    readonly runDueScan: Effect.Effect<void>;
    readonly runMapScan: Effect.Effect<void>;
    readonly writeMap: (contents: unknown) => Effect.Effect<void>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const sources = yield* Ref.make(new Map<string, Effect.Effect<void>>());
    const scheduler = Layer.succeed(Scheduler.Scheduler, {
      register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<R>();
          yield* Ref.update(sources, (current) =>
            new Map(current).set(name, work.pipe(Effect.provideContext(context), Effect.orDie)),
          );
        }),
    });
    const run = (name: string) =>
      Ref.get(sources).pipe(Effect.flatMap((all) => all.get(name) ?? Effect.die(name)));
    const config = Layer.effect(
      ServerConfig,
      Effect.gen(function* () {
        const base = yield* ServerConfig;
        const path = yield* Path.Path;
        return { ...base, followUpMapPath: path.join(base.stateDir, MAP_FILE) };
      }),
    ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-follow-ups-" })));
    return yield* Effect.gen(function* () {
      const followUps = yield* FollowUps.FollowUps;
      const fs = yield* FileSystem.FileSystem;
      const { followUpMapPath } = yield* ServerConfig;
      return yield* body({
        followUps,
        runDueScan: run("follow-ups"),
        runMapScan: run("follow-up-map"),
        writeMap: (contents) =>
          fs
            .writeFileString(
              followUpMapPath!,
              typeof contents === "string" ? contents : JSON.stringify(contents),
            )
            .pipe(Effect.orDie),
      });
    }).pipe(
      Effect.provide(
        FollowUps.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(scheduler, config)),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ),
    );
  });

describe("FollowUps", () => {
  it.effect("records every change and keeps closed follow-ups out of the open list", () =>
    withFollowUps(({ followUps }) =>
      Effect.gen(function* () {
        const created = yield* followUps.save(
          {
            ...explained,
            title: "Rotate the pasted API key",
            body: "It sits in plain text.",
            tags: ["Security", "security"],
          },
          agent,
        );
        assert.deepEqual(created.tags, ["Security"]);
        assert.isNull(created.closedAt);

        const done = yield* followUps.save(
          { id: created.id, status: "done", result: "Rotated on Nov 13." },
          agent,
        );
        assert.isNotNull(done.closedAt);

        const open = yield* followUps.snapshot({});
        assert.deepEqual(open.followUps, []);
        const all = yield* followUps.snapshot({ includeClosed: true });
        assert.deepEqual(
          all.followUps.map((followUp) => followUp.id),
          [created.id],
        );

        const history = yield* followUps.history(created.id);
        assert.deepEqual(
          history.map((change) => change.summary),
          ["created", "open → done; result: Rotated on Nov 13."],
        );
        // Saving the same values again changes nothing and logs nothing.
        yield* followUps.save({ id: created.id, result: "Rotated on Nov 13." }, agent);
        assert.lengthOf(yield* followUps.history(created.id), 2);

        // Another thread taking it over is a change, not a repeat.
        const thread = (threadId: string) => ({
          environmentId: EnvironmentId.make("env:home"),
          threadId: ThreadId.make(threadId),
        });
        yield* followUps.save(
          { id: created.id, status: "picked_up", pickedUpThread: thread("thread:b") },
          agent,
        );
        const takenOver = yield* followUps.save(
          { id: created.id, status: "picked_up", pickedUpThread: thread("thread:c") },
          agent,
        );
        assert.deepEqual(takenOver.pickedUpThread, thread("thread:c"));
        assert.deepEqual(
          (yield* followUps.history(created.id)).slice(2).map((change) => change.summary),
          // Reopening drops the old result.
          ["done → picked up in thread thread:b; changed result", "picked up in thread thread:c"],
        );
      }),
    ),
  );

  it.effect("holds types and fields to the registry", () =>
    withFollowUps(({ followUps }) =>
      Effect.gen(function* () {
        const unknownType = yield* followUps
          .save({ ...explained, title: "CA provisioners", type: "risk" }, agent)
          .pipe(Effect.flip);
        assert.include(unknownType.message, 'no follow-up type "risk"');
        const untypedFields = yield* followUps
          .save({ ...explained, title: "CA provisioners", fields: { severity: "high" } }, agent)
          .pipe(Effect.flip);
        assert.include(untypedFields.message, "Fields belong to a type");

        // A type and a follow-up land together or not at all.
        const halfSaved = yield* followUps
          .apply(
            {
              defineType: { name: "idea", description: "Work worth doing.", fields: [] },
              save: { ...explained, type: "idea" },
            },
            agent,
          )
          .pipe(Effect.flip);
        assert.include(halfSaved.message, "needs a title");
        assert.deepEqual((yield* followUps.snapshot({})).types, []);

        yield* followUps.apply(
          {
            defineType: {
              name: "risk",
              description: "Something that can go wrong.",
              fields: [{ name: "severity", description: "low, medium or high" }],
            },
          },
          agent,
        );
        const risk = yield* followUps.save(
          { ...explained, title: "CA provisioners", type: "risk", fields: { severity: "high" } },
          agent,
        );
        const unknownField = yield* followUps
          .save({ id: risk.id, fields: { owner: "Hauke" } }, agent)
          .pipe(Effect.flip);
        assert.include(unknownField.message, "has no field owner");

        const dropInUse = yield* followUps
          .apply({ defineType: { name: "risk", description: "Renamed.", fields: [] } }, agent)
          .pipe(Effect.flip);
        assert.include(dropInUse.message, `${risk.id} still use the field severity`);
      }),
    ),
  );

  it.effect("merges only into a follow-up that exists", () =>
    withFollowUps(({ followUps }) =>
      Effect.gen(function* () {
        const kept = yield* followUps.save({ title: "Admission control on srv-2" }, user);
        const duplicate = yield* followUps.save({ title: "Limit load on srv-2" }, user);
        const missing = yield* followUps
          .save(
            { id: duplicate.id, status: "merged", mergedInto: FollowUpId.make("fu-missing") },
            agent,
          )
          .pipe(Effect.flip);
        assert.include(missing.message, "There is no follow-up fu-missing");
        const merged = yield* followUps.save(
          { id: duplicate.id, status: "merged", mergedInto: kept.id },
          agent,
        );
        assert.strictEqual(merged.mergedInto, kept.id);
        assert.deepEqual(
          (yield* followUps.history(duplicate.id)).at(-1)?.summary,
          `merged into ${kept.id}`,
        );
        const third = yield* followUps.save({ title: "srv-2 load" }, user);
        const remerged = yield* followUps.save(
          { id: duplicate.id, status: "merged", mergedInto: third.id },
          agent,
        );
        assert.strictEqual(remerged.mergedInto, third.id);
      }),
    ),
  );

  it.effect(
    "returns a dated follow-up to the inbox once its date arrives, and a later date takes it back",
    () =>
      withFollowUps(({ followUps, runDueScan }) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.UTC(2026, 10, 12, 12));
          const followUp = yield* followUps.save(
            { title: "Prove changes on the path Hauke uses", dueAt: "2026-12-01T08:00:00+01:00" },
            user,
          );
          assert.strictEqual(followUp.dueAt, "2026-12-01T07:00:00.000Z");

          yield* runDueScan;
          assert.isNull((yield* followUps.snapshot({})).followUps[0]?.returnedAt);

          yield* TestClock.setTime(Date.UTC(2026, 11, 1, 7, 0, 1));
          yield* runDueScan;
          const returned = (yield* followUps.snapshot({})).followUps[0];
          assert.isNotNull(returned?.returnedAt);

          const later = yield* followUps.save(
            { id: followUp.id, dueAt: "2026-12-08T07:00:00Z" },
            agent,
          );
          assert.isNull(later.returnedAt);
        }),
      ),
  );

  it.effect("ranks title matches over body matches and leaves out closed ones", () =>
    withFollowUps(({ followUps }) =>
      Effect.gen(function* () {
        const inBody = yield* followUps.save(
          { title: "Fleet health", body: "The M2 forwarder check failed silently." },
          user,
        );
        const inTitle = yield* followUps.save({ title: "M2 forwarder check" }, user);
        const closed = yield* followUps.save({ title: "Old forwarder note" }, user);
        yield* followUps.save({ id: closed.id, status: "dropped" }, user);
        const matches = yield* followUps.search({ query: "forwarder check" });
        assert.deepEqual(
          matches.map((match) => match.followUp.id),
          [inTitle.id, inBody.id],
        );
        // An exact id reads it whatever its status.
        const byId = yield* followUps.search({ ids: [closed.id] });
        assert.deepEqual(
          byId.map((match) => match.followUp.id),
          [closed.id],
        );
      }),
    ),
  );

  it.effect("asks agents to explain a new follow-up, and a check to say what resolves it", () =>
    withFollowUps(({ followUps }) =>
      Effect.gen(function* () {
        const unexplained = yield* followUps
          .save({ title: "Rotate the pasted API key", lane: "you" }, agent)
          .pipe(Effect.flip);
        assert.include(unexplained.message, "needs `summary` and `next`");
        // The user's quick capture needs no explanation.
        yield* followUps.save({ title: "Call the landlord" }, user);

        const unresolved = yield* followUps
          .save(
            { ...explained, title: "Renew the certificate", lane: "check", condition: " " },
            agent,
          )
          .pipe(Effect.flip);
        assert.include(unresolved.message, "needs `dueAt` or `condition`");
        const dated = yield* followUps.save(
          {
            ...explained,
            title: "Renew the certificate",
            lane: "check",
            dueAt: "2026-12-01T00:00:00Z",
          },
          agent,
        );
        const onEvent = yield* followUps.save(
          { id: dated.id, dueAt: null, condition: "once the new CA is live" },
          agent,
        );
        assert.isNull(onEvent.dueAt);
        const long = yield* followUps
          .save({ ...explained, title: "Renew the certificate", next: "x".repeat(201) }, agent)
          .pipe(Effect.flip);
        assert.include(long.message, "at most 200 characters");
        const twoLines = yield* followUps
          .save(
            { ...explained, title: "Renew the certificate", next: "Ask.\u2028Then renew." },
            agent,
          )
          .pipe(Effect.flip);
        assert.include(twoLines.message, "one line");
      }),
    ),
  );

  it.effect("relates follow-ups without cycles and derives what blocks what", () =>
    withFollowUps(({ followUps }) =>
      Effect.gen(function* () {
        const group = yield* followUps.save({ title: "Back up every host" }, user);
        const srv2 = yield* followUps.save(
          { title: "Back up srv-2", parentId: group.id, priority: "high" },
          user,
        );
        const restore = yield* followUps.save(
          { title: "Test a restore", dependsOn: [srv2.id] },
          user,
        );
        const byId = new Map(
          (yield* followUps.search({ ids: [group.id, srv2.id, restore.id] })).map((match) => [
            match.followUp.id,
            match.followUp,
          ]),
        );
        const [groupNow, srv2Now, restoreNow] = [group, srv2, restore].map((followUp) =>
          byId.get(followUp.id),
        );
        assert.deepEqual(groupNow?.childCounts, { open: 1, total: 1 });
        assert.deepEqual(srv2Now?.blocks, [restore.id]);
        assert.isTrue(restoreNow?.blocked);

        const underItself = yield* followUps
          .save({ id: group.id, parentId: srv2.id }, user)
          .pipe(Effect.flip);
        assert.include(underItself.message, `${srv2.id} is already part of ${group.id}`);
        const circular = yield* followUps
          .save({ id: srv2.id, dependsOn: [restore.id] }, user)
          .pipe(Effect.flip);
        assert.include(circular.message, "makes a cycle");

        const ids = (input: FollowUps.FollowUpSearchInput) =>
          followUps
            .search(input)
            .pipe(Effect.map((matches) => matches.map((match) => match.followUp.id).toSorted()));
        assert.deepEqual(yield* ids({ blocked: true }), [restore.id]);
        assert.deepEqual(yield* ids({ parentId: group.id }), [srv2.id]);
        assert.deepEqual(yield* ids({ parentId: null }), [group.id, restore.id].toSorted());
        assert.deepEqual(yield* ids({ priorities: ["high"] }), [srv2.id]);

        // Merging a dependency moves its dependents to the follow-up it merged into.
        const offsite = yield* followUps.save({ title: "Off-site copies" }, user);
        yield* followUps.save({ id: srv2.id, status: "merged", mergedInto: offsite.id }, user);
        const [moved] = yield* followUps.search({ ids: [restore.id] });
        assert.deepEqual(moved?.followUp.dependsOn, [offsite.id]);
        // Waiting on a duplicate that already merged names the follow-up that has its work.
        const late = yield* followUps
          .save({ title: "Check the copies", dependsOn: [srv2.id] }, user)
          .pipe(Effect.flip);
        assert.include(late.message, `Wait on ${offsite.id}`);
        assert.deepEqual(yield* ids({ blocked: true }), [restore.id]);
        yield* followUps.save({ id: offsite.id, status: "done", result: "Copied." }, user);
        assert.deepEqual(yield* ids({ blocked: true }), []);
        // A dependency merged into the follow-up that waits on it is that follow-up's own work.
        const prerequisite = yield* followUps.save({ title: "Order the disks" }, user);
        const install = yield* followUps.save(
          { title: "Install the disks", dependsOn: [prerequisite.id] },
          user,
        );
        yield* followUps.save(
          { id: prerequisite.id, status: "merged", mergedInto: install.id },
          user,
        );
        assert.deepEqual(yield* ids({ blocked: true }), []);
        // A merge that would close a loop of waits fails.
        const order = yield* followUps.save({ title: "Order the rack" }, user);
        const mount = yield* followUps.save(
          { title: "Mount the rack", dependsOn: [order.id] },
          user,
        );
        const cable = yield* followUps.save(
          { title: "Cable the rack", dependsOn: [mount.id] },
          user,
        );
        const loop = yield* followUps
          .save({ id: order.id, status: "merged", mergedInto: cable.id }, user)
          .pipe(Effect.flip);
        assert.include(loop.message, "makes a cycle");
        // A merge goes to the end of a chain of duplicates, never to a merged one.
        const toMerged = yield* followUps
          .save({ id: mount.id, status: "merged", mergedInto: srv2.id }, user)
          .pipe(Effect.flip);
        assert.include(toMerged.message, `Merge into ${offsite.id}`);
        // Merging a parent with its parts moves what waited on a part too.
        const rack = yield* followUps.save({ title: "Set up the rack" }, user);
        const power = yield* followUps.save({ title: "Wire the power", parentId: rack.id }, user);
        const boot = yield* followUps.save(
          { title: "Boot the servers", dependsOn: [power.id] },
          user,
        );
        yield* followUps.save(
          { id: rack.id, status: "merged", mergedInto: cable.id, cascade: true },
          user,
        );
        const [waiting] = yield* followUps.search({ ids: [boot.id] });
        assert.deepEqual(waiting?.followUp.dependsOn, [cable.id]);
        // Only a merged follow-up keeps the one it merged into, so a merge always names its target.
        const notMerged = yield* followUps.save({ id: mount.id, mergedInto: srv2.id }, user);
        assert.isNull(notMerged.mergedInto);
        // Merging a closed parent still takes its open parts along.
        const retired = yield* followUps.save({ title: "Retire the old NAS" }, user);
        yield* followUps.save({ id: retired.id, status: "done", result: "Unplugged." }, user);
        const wipe = yield* followUps.save({ title: "Wipe its disks", parentId: retired.id }, user);
        yield* followUps.save(
          { id: retired.id, status: "merged", mergedInto: cable.id, cascade: true },
          user,
        );
        const [wiped] = yield* followUps.search({ ids: [wipe.id] });
        assert.strictEqual(wiped?.followUp.status, "merged");
      }),
    ),
  );

  it.effect("closes a parent only with its open children, unless it cascades", () =>
    withFollowUps(({ followUps }) =>
      Effect.gen(function* () {
        const parent = yield* followUps.save({ title: "Move off the old VPS" }, user);
        const child = yield* followUps.save(
          { title: "Move the mail relay", parentId: parent.id },
          user,
        );
        const grandchild = yield* followUps.save(
          { title: "Update the SPF record", parentId: child.id },
          user,
        );
        const refused = yield* followUps
          .save({ id: parent.id, status: "dropped", result: "Kept the VPS." }, user)
          .pipe(Effect.flip);
        assert.include(refused.message, `${child.id} (Move the mail relay)`);
        assert.include(refused.message, `${grandchild.id} (Update the SPF record)`);

        yield* TestClock.setTime(Date.UTC(2026, 10, 30));
        yield* followUps.save(
          { id: parent.id, status: "dropped", result: "Kept the VPS.", cascade: true },
          user,
        );
        const closed = (yield* followUps.search({ ids: [child.id, grandchild.id] })).map(
          (match) => [match.followUp.status, match.followUp.result, match.followUp.lastActivityAt],
        );
        assert.deepEqual(closed, [
          ["dropped", "Kept the VPS.", "2026-11-30T00:00:00.000Z"],
          ["dropped", "Kept the VPS.", "2026-11-30T00:00:00.000Z"],
        ]);
      }),
    ),
  );

  it.effect("expires ready and idea follow-ups nobody touched, and a sighting reopens one", () =>
    withFollowUps(({ followUps, runDueScan }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.UTC(2026, 10, 1));
        const write = (title: string, extra: Partial<FollowUps.FollowUpSaveRequest> = {}) =>
          followUps.save({ ...explained, title, ...extra }, agent);
        const stale = yield* write("Tidy the build cache");
        const idea = yield* write("Try a second CI runner", { lane: "idea" });
        const editedByAgent = yield* write("Rename the deploy job");
        const editedByUser = yield* write("Pin the Node version");
        const forUser = yield* write("Pick a backup provider", { lane: "you" });
        const waiting = yield* write("Retry once the mirror is back", {
          lane: "check",
          condition: "once the mirror is back",
        });
        const parent = yield* write("Clean up old branches");
        yield* write("Ask before deleting tags", { lane: "you", parentId: parent.id });
        const grandparent = yield* write("Tidy the monorepo");
        const closedMiddle = yield* write("Split the build config", { parentId: grandparent.id });
        yield* followUps.save({ id: closedMiddle.id, status: "done", result: "Split." }, user);
        yield* write("Ask which configs stay", { lane: "you", parentId: closedMiddle.id });

        yield* TestClock.setTime(Date.UTC(2026, 10, 21));
        yield* followUps.save({ id: editedByAgent.id, priority: "low" }, agent);
        yield* followUps.save({ id: editedByUser.id, priority: "low" }, user);

        yield* TestClock.setTime(Date.UTC(2026, 11, 2));
        yield* runDueScan;
        const byId = new Map(
          (yield* followUps.snapshot({ includeClosed: true })).followUps.map((followUp) => [
            followUp.id,
            followUp,
          ]),
        );
        const dropped = [...byId.values()]
          .filter((followUp) => followUp.status === "dropped")
          .map((followUp) => followUp.id)
          .toSorted();
        assert.deepEqual(dropped, [stale.id, idea.id, editedByAgent.id].toSorted());
        for (const kept of [editedByUser, forUser, waiting, parent, grandparent]) {
          assert.strictEqual(byId.get(kept.id)?.status, "open");
        }
        assert.strictEqual(byId.get(stale.id)?.result, FollowUps.EXPIRY_RESULT);
        assert.deepEqual((yield* followUps.history(stale.id)).at(-1)?.actor, {
          kind: "expiry",
          thread: null,
        });

        const origin: FollowUpOrigin = {
          environmentId: EnvironmentId.make("env:home"),
          threadId: ThreadId.make("thread:b"),
          messageId: null,
          quote: null,
          threadTitle: "Slow builds",
        };
        const reopened = yield* followUps.save(
          { id: stale.id, seenAgain: { note: "The cache filled the disk again.", origin } },
          agent,
        );
        assert.strictEqual(reopened.status, "open");
        assert.isNull(reopened.result);
        assert.deepEqual(reopened.sightings, [
          { at: "2026-12-02T00:00:00.000Z", origin, note: "The cache filled the disk again." },
        ]);
        assert.strictEqual(reopened.lastActivityAt, "2026-12-02T00:00:00.000Z");
        // Only expiry's drops come back; a sighting leaves a deliberate close alone.
        yield* followUps.save({ id: forUser.id, status: "dropped", result: "Chose one." }, agent);
        const deliberate = yield* followUps.save(
          { id: forUser.id, seenAgain: { note: "Asked again.", origin } },
          agent,
        );
        assert.strictEqual(deliberate.status, "dropped");
        const redropped = yield* followUps.save({ id: idea.id, status: "dropped" }, user);
        assert.isNull(redropped.result);
        // A result the user wrote after expiry stays when they confirm the drop.
        yield* followUps.save({ id: editedByAgent.id, result: "The job was removed." }, user);
        const kept = yield* followUps.save({ id: editedByAgent.id, status: "dropped" }, user);
        assert.strictEqual(kept.result, "The job was removed.");
        const confirmed = yield* followUps.save(
          { id: idea.id, seenAgain: { note: "Someone asked about it.", origin } },
          agent,
        );
        assert.strictEqual(confirmed.status, "dropped");
      }),
    ),
  );

  it.effect("marks news apart from rewording, and counts open follow-ups per lane", () =>
    withFollowUps(({ followUps, runDueScan }) =>
      Effect.gen(function* () {
        const at = (hour: number) =>
          DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 11, 1, hour)));
        yield* TestClock.setTime(Date.parse(at(0)));
        const question = yield* followUps.save(
          { ...explained, title: "Pick a backup provider", lane: "you" },
          agent,
        );
        const work = yield* followUps.save({ ...explained, title: "Tidy the build cache" }, agent);
        const dated = yield* followUps.save(
          { ...explained, title: "Renew the domain", dueAt: at(5) },
          agent,
        );
        assert.strictEqual(question.newsAt, at(0));

        yield* TestClock.setTime(Date.parse(at(1)));
        const reworded = yield* followUps.save(
          { id: question.id, summary: "Clearer words.", priority: "high" },
          agent,
        );
        assert.strictEqual(reworded.newsAt, at(0));
        assert.strictEqual(reworded.updatedAt, at(1));
        const workNext = yield* followUps.save({ id: work.id, next: "Another step." }, agent);
        assert.strictEqual(workNext.newsAt, at(0));

        yield* TestClock.setTime(Date.parse(at(2)));
        const asked = yield* followUps.save(
          { id: question.id, next: "B2 or S3? I'd take B2." },
          agent,
        );
        assert.strictEqual(asked.newsAt, at(2));
        const moved = yield* followUps.save({ id: work.id, lane: "you" }, agent);
        assert.strictEqual(moved.newsAt, at(2));

        yield* TestClock.setTime(Date.parse(at(6)));
        yield* runDueScan;
        const returned = (yield* followUps.snapshot({})).followUps.find(
          (followUp) => followUp.id === dated.id,
        );
        assert.strictEqual(returned?.newsAt, at(6));
        // A read without words lists the latest news first, not the latest rewording.
        yield* followUps.save({ id: work.id, summary: "Reworded again." }, agent);
        assert.deepEqual(
          (yield* followUps.search({ limit: 1 })).map((match) => match.followUp.id),
          [dated.id],
        );

        yield* followUps.save(
          { ...explained, title: "Snoozed question", lane: "you", dueAt: at(30) },
          agent,
        );
        yield* followUps.save(
          { ...explained, title: "Once the mirror is back", lane: "check", dueAt: at(30) },
          agent,
        );
        yield* followUps.save({ ...explained, title: "A second runner", lane: "idea" }, agent);
        yield* followUps.save({ title: "Written by hand" }, user);
        const closed = yield* followUps.save({ ...explained, title: "Already done" }, agent);
        yield* followUps.save({ id: closed.id, status: "done", result: "Done." }, agent);
        assert.deepEqual(yield* followUps.counts, {
          you: 2,
          ready: 1,
          check: 1,
          idea: 1,
          unsorted: 1,
          later: 1,
        });
      }),
    ),
  );

  it.effect("sends the host's map with the snapshot and follows the file as it changes", () =>
    withFollowUps(({ followUps, runMapScan, writeMap }) =>
      Effect.gen(function* () {
        const map: FollowUpMap = {
          nodes: [
            { id: "srv-2", label: "srv-2", kind: "host" },
            { id: "t3", label: "T3 Code", kind: "service", parent: "srv-2" },
          ],
          edges: [{ from: "t3", to: "srv-2", kind: "runs on" }],
        };
        yield* runMapScan;
        assert.isNull((yield* followUps.snapshot({})).map);
        yield* writeMap(map);
        yield* runMapScan;
        assert.deepEqual((yield* followUps.snapshot({})).map, map);

        // A broken file keeps the last good map.
        yield* writeMap("{ not json");
        yield* runMapScan;
        assert.deepEqual(yield* followUps.map, map);
        const grown: FollowUpMap = {
          ...map,
          nodes: [...map.nodes, { id: "github", label: "GitHub", kind: "external" }],
        };
        yield* writeMap(grown);
        yield* runMapScan;
        assert.deepEqual(yield* followUps.map, grown);
      }),
    ),
  );
});

describe("flow", () => {
  it.effect(
    "counts the follow-ups written, done and dropped in each of the last weeks, but no ideas",
    () =>
      withFollowUps(({ followUps }) =>
        Effect.gen(function* () {
          // A Wednesday; its week starts on Monday, Nov 23.
          yield* TestClock.setTime(Date.UTC(2026, 10, 25, 12));
          const kept = yield* followUps.save({ ...explained, title: "Keep the backups" }, agent);
          const done = yield* followUps.save({ ...explained, title: "Rotate the key" }, agent);
          yield* followUps.save({ id: done.id, status: "done" }, agent);
          yield* followUps.save({ ...explained, lane: "idea", title: "Try a second NAS" }, agent);
          // The next Monday starts a new week.
          yield* TestClock.setTime(Date.UTC(2026, 10, 30, 9));
          const merged = yield* followUps.save({ ...explained, title: "Keep backups" }, agent);
          yield* followUps.save({ id: merged.id, status: "merged", mergedInto: kept.id }, agent);

          const flow = (yield* followUps.snapshot({})).flow;
          assert.strictEqual(flow.length, 12);
          assert.deepEqual(flow.slice(-2), [
            { start: "2026-11-23", written: 2, done: 1, dropped: 0 },
            { start: "2026-11-30", written: 1, done: 0, dropped: 1 },
          ]);
          assert.strictEqual(flow[0]?.start, "2026-09-14");
        }),
      ),
  );
});
