import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadAskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ThreadAsk } from "@t3tools/contracts/threadAsks";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeMemorySecretStore } from "../auth/ServerSecretStore.testkit.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  applyToProjection,
  emptyProjection,
  type ProjectionRecordFilter,
  threadShellFromProjection,
} from "../orchestration-v2/ProjectionStore.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ApnsProvider from "./ApnsProvider.ts";
import * as LocalAgentAwareness from "./LocalAgentAwareness.ts";
import * as NeedsYouLedger from "./NeedsYouLedger.ts";
import * as NeedsYouNotifications from "./NeedsYouNotifications.ts";
import { needsYouThreads, shellNeed, subjectVerdict } from "./needsYouRules.ts";

const environmentId = EnvironmentId.make("environment");
const instanceId = ProviderInstanceId.make("codex");
// Local wall-clock times: a phone that names no time zone follows the server's.
// oxlint-disable-next-line effecttsgo/global-date -- A time in the test process's own time zone.
const local = (hour: number, minute = 0) => new Date(2026, 10, 19, hour, minute).getTime();
const LOCAL_ZONE = new Intl.DateTimeFormat().resolvedOptions().timeZone;
const utc = (millis: number) => DateTime.makeUnsafe(millis);
const iso = (millis: number) => DateTime.formatIso(utc(millis));

function appThread(
  id: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  const threadId = ThreadId.make(id);
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project"),
    title: `Thread ${id}`,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: utc(local(9)),
    updatedAt: utc(local(9)),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

type Outcome = NeedsYouLedger.NeedsYouDeliveryOutcome;
type EventInput = OrchestrationV2DomainEvent extends infer E
  ? E extends OrchestrationV2DomainEvent
    ? Omit<E, "id" | "occurredAt">
    : never
  : never;

/**
 * The orchestrator as the needs-you service sees it: committed events in order, and the
 * projections and shells they build. Watches live outside the events, as `t3_watch` does.
 * `stored` is the event log a restart reads again, rows this build cannot decode included.
 */
const makeWorld = Effect.gen(function* () {
  const events = yield* PubSub.unbounded<OrchestrationV2StoredEvent>({ replay: 100_000 });
  return {
    events,
    stored: [] as Array<OrchestrationV2StoredEvent | OrchestrationEventStore.UnreadableAgentEvent>,
    projections: new Map<ThreadId, OrchestrationV2ThreadProjection>(),
    watches: new Map<ThreadId, ReadonlyArray<OrchestrationV2PendingBackgroundTask>>(),
    returned: [] as Array<string>,
    sequence: 0,
  };
});
type World = Effect.Success<typeof makeWorld>;

const shellOf = (world: World, threadId: ThreadId): OrchestrationV2ThreadShell | null => {
  const projection = world.projections.get(threadId);
  if (projection === undefined) return null;
  const shell = threadShellFromProjection(projection);
  const watches = world.watches.get(threadId) ?? [];
  return watches.length === 0
    ? shell
    : { ...shell, pendingBackgroundTasks: [...(shell.pendingBackgroundTasks ?? []), ...watches] };
};

const emit = (world: World, input: EventInput) =>
  Effect.gen(function* () {
    world.sequence += 1;
    const event = {
      ...input,
      id: EventId.make(`event:${world.sequence}`),
      occurredAt: yield* DateTime.now,
    } as OrchestrationV2DomainEvent;
    const projection = world.projections.get(event.threadId);
    world.projections.set(
      event.threadId,
      projection === undefined
        ? emptyProjection(event as Extract<typeof event, { type: "thread.created" }>)
        : applyToProjection(projection, event),
    );
    const stored = { sequence: world.sequence, commandId: null, event };
    world.stored.push(stored);
    yield* PubSub.publish(world.events, stored);
  });

/**
 * An event the service cannot read, committed without touching the projections: a row of a type
 * this build does not know, or a known type whose payload is not what the service reads.
 */
const emitUnreadable = (
  world: World,
  input: { readonly type: string; readonly payload?: object },
) =>
  Effect.gen(function* () {
    world.sequence += 1;
    if (input.payload === undefined) {
      world.stored.push({ sequence: world.sequence, unreadableType: input.type });
      return;
    }
    const stored = {
      sequence: world.sequence,
      commandId: null,
      event: {
        id: EventId.make(`event:${world.sequence}`),
        type: input.type,
        threadId: ThreadId.make("t"),
        occurredAt: yield* DateTime.now,
        payload: input.payload,
      },
    } as unknown as OrchestrationV2StoredEvent;
    world.stored.push(stored);
    yield* PubSub.publish(world.events, stored);
  });

const eventStoreOf = (world: World) =>
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
    eventLogId: "test",
    holdsCursor: () => true,
    latestAgentSequence: () => Effect.sync(() => world.sequence),
  });

const threadsOf = (world: World) =>
  Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.sync(() => shellOf(world, threadId)),
    getThreadRecords: ((
      threadId: ThreadId,
      _fields: unknown,
      filter: ProjectionRecordFilter = {},
    ) =>
      Effect.sync(() => {
        const projection = world.projections.get(threadId)!;
        const has = <A>(values: ReadonlyArray<A> | undefined, value: A) =>
          values === undefined || values.includes(value);
        return {
          thread: projection.thread,
          runs: projection.runs.filter((run) => has(filter.runIds, run.id)),
          messages: projection.messages.filter(
            (message) =>
              has(filter.messageRunIds, message.runId) && has(filter.messageRoles, message.role),
          ),
          turnItems: projection.turnItems.filter(
            (item) =>
              has(filter.turnItemRunIds, item.runId) &&
              has(filter.turnItemTypes, item.type) &&
              has(filter.turnItemStatuses, item.status),
          ),
          runtimeRequests: projection.runtimeRequests.filter((request) =>
            has(filter.runtimeRequestStatuses, request.status),
          ),
        };
      })) as never,
    getShellSnapshot: () =>
      Effect.sync(
        () =>
          ({
            snapshotSequence: world.sequence,
            threads: [...world.projections.keys()].map((threadId) => shellOf(world, threadId)!),
          }) as never,
      ),
    dispatch: (command) =>
      Effect.sync(() => {
        if (command.type === "thread.return") world.returned.push(command.runId);
        return { sequence: 0, storedEvents: [] };
      }),
    // The stored log through the newest event, rows it cannot decode included, then live ones.
    streamDomainEventsAfter: (after) =>
      Stream.suspend(() => {
        const highWater = world.sequence;
        return Stream.concat(
          Stream.fromIterable([
            ...world.stored.filter(
              (stored) => stored.sequence > after && stored.sequence <= highWater,
            ),
            { caughtUp: true } as const,
          ]),
          Stream.fromPubSub(world.events).pipe(
            Stream.filter((stored) => stored.sequence > Math.max(after, highWater)),
          ),
        );
      }),
  });

/**
 * The threads, where the return stamp of each gated run waits for its gate, holding its batch.
 * `waiting` hears when a run's stamp starts waiting.
 */
const gatedReturns = (
  w: World,
  gates: ReadonlyMap<string, Deferred.Deferred<void>>,
  waiting: ReadonlyMap<string, Deferred.Deferred<void>> = new Map(),
) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      return ThreadManagement.ThreadManagementService.of({
        ...threads,
        dispatch: (command) => {
          if (command.type !== "thread.return") return threads.dispatch(command);
          const gate = gates.get(command.runId);
          const heard = waiting.get(command.runId);
          return (heard === undefined ? Effect.void : Deferred.succeed(heard, undefined)).pipe(
            Effect.andThen(gate === undefined ? Effect.void : Deferred.await(gate)),
            Effect.andThen(threads.dispatch(command)),
          );
        },
      });
    }),
  ).pipe(Layer.provide(threadsOf(w)));

/**
 * One server process: start it on the shared database, then emit events and read its pushes.
 * Leaving the scope stops it, like a deploy. `deliver` answers for APNs (default: accepted).
 */
const makeServer = (
  world: World,
  options: {
    readonly tokens?: ReadonlyArray<string>;
    /** The devices and their current tokens, read each time (default: one device per token). */
    readonly targets?: () => ReadonlyArray<LocalAgentAwareness.AlertTarget>;
    readonly deliver?: (
      token: string,
      push: LocalAgentAwareness.NeedsYouPush,
    ) => Effect.Effect<Outcome> | Outcome;
    readonly threads?: Layer.Layer<ThreadManagement.ThreadManagementService>;
    readonly eventStore?: Layer.Layer<OrchestrationEventStore.OrchestrationEventStore>;
    readonly ledger?: (
      ledger: NeedsYouLedger.NeedsYouLedger["Service"],
    ) => NeedsYouLedger.NeedsYouLedger["Service"];
    readonly awaitStart?: boolean;
    /** The devices that want each kind of alert (default: every token wants every alert). */
    readonly alertTargets?: LocalAgentAwareness.LocalAgentAwareness["Service"]["alertTargets"];
    /** The real delivery service instead of one that records what it is asked to send. */
    readonly awareness?: Layer.Layer<LocalAgentAwareness.LocalAgentAwareness>;
  } = {},
) =>
  Effect.gen(function* () {
    const tokens = options.tokens ?? ["phone"];
    const pushes: Array<string> = [];
    // Counts and accepted alerts in the order they happened.
    const log: Array<string> = [];
    const send = (token: string, push: LocalAgentAwareness.NeedsYouPush, silent: boolean) =>
      Effect.suspend(() => {
        const answer = options.deliver?.(token, push) ?? "accepted";
        return typeof answer === "string" ? Effect.succeed(answer) : answer;
      }).pipe(
        Effect.tap((outcome) =>
          Effect.sync(() => {
            if (outcome !== "accepted") return;
            const device = tokens.length > 1 ? `${token} ` : "";
            const line = `${device}${push.title}: ${push.body}${silent ? " (silent)" : ""}`;
            pushes.push(line);
            log.push(line);
          }),
        ),
      );
    const services = Layer.mergeAll(
      options.awareness ??
        Layer.mock(LocalAgentAwareness.LocalAgentAwareness)({
          setNeedsYouThreads: (threadIds) =>
            Effect.sync(() => void log.push(`count ${threadIds.length}`)),
          deliverSummaries: () => Effect.void,
          alertTargets:
            options.alertTargets ??
            (() =>
              Effect.sync(
                () => options.targets?.() ?? tokens.map((token) => ({ deviceId: token, token })),
              )),
          deliverAlert: <E>({ device, prepare }: LocalAgentAwareness.AlertDelivery<E>) =>
            prepare.pipe(
              Effect.flatMap((prepared) =>
                prepared === null
                  ? Effect.succeed("cancelled" as const)
                  : send(device, prepared.push, prepared.silent),
              ),
            ),
          deliverAlarm: ({ token, push }) => send(token, push, false),
        }),
      options.threads ?? threadsOf(world),
      options.eventStore ?? eventStoreOf(world),
      Layer.mock(ProjectService.ProjectService)({
        getById: () => Effect.succeedSome({ title: "T3 Code" } as never),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.succeed({ environmentId, label: "srv-test" } as never),
      }),
      // Each process has its own ledger service on the shared database.
      options.ledger === undefined
        ? NeedsYouLedger.layer
        : Layer.effect(
            NeedsYouLedger.NeedsYouLedger,
            Effect.map(Effect.service(NeedsYouLedger.NeedsYouLedger), options.ledger),
          ).pipe(Layer.provide(NeedsYouLedger.layer)),
    );
    const { notifications, ledger } = yield* Effect.gen(function* () {
      return {
        notifications: yield* NeedsYouNotifications.make,
        ledger: yield* NeedsYouLedger.NeedsYouLedger,
      };
    }).pipe(Effect.provide(services));
    yield* notifications.start;
    if (options.awaitStart !== false) yield* notifications.settle(world.sequence);
    const settle = Effect.suspend(() => notifications.settle(world.sequence));
    return {
      pushes,
      log,
      notifications,
      ledger,
      settle,
      /** Waits until what was emitted is recorded, not delivered. */
      recorded: Effect.suspend(() => notifications.recorded(world.sequence)),
      emit: (input: EventInput) => emit(world, input).pipe(Effect.andThen(settle)),
      minutes: (count: number) => TestClock.adjust(`${count} minutes`).pipe(Effect.andThen(settle)),
      subjects: notifications.subjects.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.map((snapshots) => [...snapshots][0]!.subjects),
      ),
    };
  });

/** A fresh database per test; servers started inside share it across restarts. */
const withDatabase = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  runMigrations().pipe(
    Effect.andThen(effect),
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

/**
 * One phone on its default quiet hours, behind the real delivery service of its only server: what
 * APNs accepted for it, with the time, across server restarts.
 */
const makePhone = Effect.gen(function* () {
  const shown: Array<string> = [];
  const badges: Array<number | undefined> = [];
  const apnsState = { up: true };
  const disk = { full: false };
  const accepted = { ok: true, status: 200, reason: null, apnsId: null };
  const memory = makeMemorySecretStore();
  const secrets: ServerSecretStore.ServerSecretStore["Service"] = {
    ...memory,
    set: (name, value) =>
      Effect.suspend(() =>
        disk.full
          ? Effect.fail(
              new ServerSecretStore.SecretStorePersistError({
                resource: name,
                cause: "ENOSPC: no space left on device",
              }),
            )
          : memory.set(name, value),
      ),
  };
  const layer = Layer.effect(LocalAgentAwareness.LocalAgentAwareness)(
    LocalAgentAwareness.make,
  ).pipe(
    Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore)(secrets)),
    Layer.provide(
      Layer.succeed(ApnsProvider.ApnsProvider)({
        configured: true,
        sendLiveActivity: () => Effect.succeed(accepted),
        sendBadge: () => Effect.succeed(accepted),
        sendNotification: (input) =>
          Effect.gen(function* () {
            if (!apnsState.up) return { ...accepted, ok: false, status: 503 };
            if (input.target.token === "stale") {
              return { ...accepted, ok: false, status: 410, reason: "Unregistered" };
            }
            const minutes = Math.floor(((yield* Clock.currentTimeMillis) - local(0)) / 60_000);
            const at = [Math.floor(minutes / 60) % 24, minutes % 60]
              .map((part) => String(part).padStart(2, "0"))
              .join(":");
            shown.push(`${at} ${input.title}: ${input.body}${input.silent ? " (silent)" : ""}`);
            badges.push(input.badge);
            return accepted;
          }),
      }),
    ),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
  );
  /** The delivery service of one server process, which reads what the one before it stored. */
  const start = Effect.map(Layer.build(layer), (context) =>
    Context.get(context, LocalAgentAwareness.LocalAgentAwareness),
  );
  let service = yield* start;
  const register = (
    options: {
      readonly token?: string;
      readonly quietHours?: { readonly enabled: boolean; readonly timeZone: string };
    } = {},
  ) =>
    service
      .registerDevice({
        deviceId: "phone",
        label: "iPhone",
        platform: "ios",
        iosMajorVersion: 27,
        bundleId: "app",
        apsEnvironment: "sandbox",
        pushToken: options.token ?? "phone",
        onlyServer: true,
        preferences: {
          liveActivitiesEnabled: false,
          notificationsEnabled: true,
          notifyOnApproval: true,
          notifyOnInput: true,
          notifyOnCompletion: true,
          notifyOnFailure: true,
          ...(options.quietHours === undefined ? {} : { quietHours: options.quietHours }),
        },
      })
      .pipe(Effect.orDie);
  yield* register();
  return {
    shown,
    badges,
    apns: apnsState,
    disk,
    register,
    restart: start.pipe(
      Effect.map((next) => void (service = next)),
      Effect.orDie,
    ),
    awareness: Layer.effect(LocalAgentAwareness.LocalAgentAwareness)(Effect.sync(() => service)),
  };
}).pipe(Effect.orDie);
type Phone = Effect.Success<typeof makePhone>;

/** Events that build threads and runs. */
const world = {
  thread: (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) =>
    ({
      type: "thread.created",
      threadId: ThreadId.make(id),
      payload: appThread(id, overrides),
    }) as const,
  /** A message that starts a run: the user's, or a wake's when `by` is "agent". */
  message: (thread: string, run: string, by: "user" | "agent" = "user") =>
    Effect.map(DateTime.now, (now) => ({
      type: "message.updated" as const,
      threadId: ThreadId.make(thread),
      payload: {
        createdBy: by,
        creationSource: by === "user" ? ("web" as const) : ("mcp" as const),
        id: MessageId.make(`message:${run}`),
        threadId: ThreadId.make(thread),
        runId: RunId.make(run),
        nodeId: null,
        role: "user" as const,
        text: by === "user" ? "Do the thing." : "Wake up.",
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    })),
  run: (
    thread: string,
    id: string,
    status: OrchestrationV2Run["status"],
    ordinal = 1,
    type: "run.created" | "run.updated" = status === "running" || status === "queued"
      ? "run.created"
      : "run.updated",
  ) =>
    Effect.map(DateTime.now, (now) => ({
      type,
      threadId: ThreadId.make(thread),
      payload: {
        id: RunId.make(id),
        threadId: ThreadId.make(thread),
        ordinal,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: status === "completed" || status === "failed" ? now : null,
        checkpointId: null,
        contextHandoffId: null,
      } satisfies OrchestrationV2Run,
    })),
  request: (
    thread: string,
    id: string,
    status: "pending" | "resolved" = "pending",
    kind: "user_input" | "command" = "user_input",
  ) =>
    Effect.map(DateTime.now, (now) => ({
      type: "runtime-request.updated" as const,
      threadId: ThreadId.make(thread),
      payload: {
        id: RuntimeRequestId.make(id),
        nodeId: NodeId.make(`node:${thread}`),
        providerTurnId: null,
        nativeRequestRef: null,
        kind,
        status,
        responseCapability: {
          type: "live" as const,
          providerSessionId: ProviderSessionId.make("session"),
        },
        createdAt: now,
        resolvedAt: status === "pending" ? null : now,
      },
    })),
  /** A secret card the agent waits on in its run. */
  secret: (thread: string, id: string, run: string) =>
    Effect.map(DateTime.now, (now) => ({
      type: "turn-item.updated" as const,
      threadId: ThreadId.make(thread),
      payload: {
        id: TurnItemId.make(id),
        type: "secret_request" as const,
        threadId: ThreadId.make(thread),
        runId: RunId.make(run),
        nodeId: NodeId.make(`node:${thread}`),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting" as const,
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        label: "Deploy token",
        reason: "Read the logs",
        secretStatus: "pending" as const,
      },
    })),
};

/** The thread with its asks: the ask of `run` raised now, or ended. */
const asks = (
  w: World,
  thread: string,
  entries: ReadonlyArray<Partial<ThreadAsk> & { readonly run: string }>,
) =>
  Effect.map(DateTime.now, (now) => {
    const current = w.projections.get(ThreadId.make(thread))!.thread;
    return {
      type: "thread.asks-updated" as const,
      threadId: ThreadId.make(thread),
      payload: {
        ...current,
        asks: entries.map(({ run, ...ask }) => ({
          id: ThreadAskId.make(`turn_end:${run}`),
          source: { type: "turn_end" as const, runId: RunId.make(run) },
          text: `Pick ${run}?`,
          raisedAt: DateTime.formatIso(now),
          status: "open" as const,
          ...ask,
        })),
      },
    };
  });

/** The ask for a question run `run` lost when it failed now. */
const lostAsk = (run: string) =>
  Effect.map(DateTime.now, (now) => ({
    run,
    id: ThreadAskId.make(`lost_question:${run}`),
    lostQuestion: {
      requestId: RuntimeRequestId.make(`request:${run}`),
      question: `Pick ${run}?`,
      failedAt: DateTime.formatIso(now),
    },
  }));

/** A user's message starts a run that then ends. */
const userRunEnds = (
  server: { readonly emit: (input: EventInput) => Effect.Effect<void> },
  thread: string,
  run: string,
  status: "completed" | "failed" = "completed",
) =>
  Effect.gen(function* () {
    yield* server.emit(yield* world.message(thread, run));
    yield* server.emit(yield* world.run(thread, run, "running"));
    yield* server.emit(yield* world.run(thread, run, status));
  });

const watch: OrchestrationV2PendingBackgroundTask = {
  taskId: "watch:deploy",
  kind: "monitor",
  awaited: true,
};

describe("needs-you rules", () => {
  it("counts only listed threads, by the clients' rule", () => {
    const shell = (overrides: Partial<OrchestrationV2AppThread>) =>
      threadShellFromProjection(
        emptyProjection({
          id: EventId.make("event"),
          type: "thread.created",
          threadId: ThreadId.make("t"),
          occurredAt: utc(local(17)),
          payload: appThread("t", overrides),
        }),
      );
    const open = {
      asks: [
        {
          id: ThreadAskId.make("turn_end:a"),
          source: { type: "turn_end" as const, runId: RunId.make("a") },
          text: "Pick a?",
          raisedAt: iso(local(17)),
          status: "open" as const,
        },
      ],
    };
    assert.equal(shellNeed(shell(open)), "input");
    assert.equal(shellNeed({ ...shell({}), pendingGuestMessageCount: 1 }), "input");
    for (const hidden of [
      { archivedAt: utc(local(17)) },
      {
        lineage: {
          rootThreadId: ThreadId.make("parent"),
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent" as const,
        },
      },
    ]) {
      assert.equal(shellNeed(shell({ ...open, ...hidden })), null);
      assert.deepEqual(needsYouThreads([shell({ ...open, ...hidden })], local(17)), []);
    }
  });

  it("background work holds a finished run's alert, but not that of a run the provider blocked", () => {
    const threadId = ThreadId.make("t");
    const at = local(17);
    const shell = threadShellFromProjection(
      emptyProjection({
        id: EventId.make("event"),
        type: "thread.created",
        threadId,
        occurredAt: utc(at),
        payload: appThread("t", {}),
      }),
    );
    const verdict = (overrides: Partial<OrchestrationV2ThreadShell>) =>
      subjectVerdict(
        {
          id: "run:r",
          source: "run",
          kind: "completed",
          threadId,
          sourceThreadId: threadId,
          at,
        },
        {
          shell: { ...shell, pendingBackgroundTasks: [watch], ...overrides },
          needOpen: true,
          childWaits: false,
          superseded: false,
        },
        at,
      );
    assert.equal(verdict({}), "hold");
    const blocked = { latestRunPermissionDenied: true };
    assert.equal(verdict({ ...blocked, latestRunId: RunId.make("r") }), "alert");
    // Another run's block frees nothing.
    assert.equal(verdict({ ...blocked, latestRunId: RunId.make("later") }), "hold");
  });

  it("follows every event that can change a need or free a held completion", () => {
    const event = (type: string, payload: object = {}) =>
      ({ type, threadId: ThreadId.make("t"), payload }) as unknown as OrchestrationV2DomainEvent;
    for (const changes of [
      event("thread.snoozed"),
      event("thread.guest-share-updated"),
      event("runtime-request.updated"),
      event("run.updated"),
      // Background work ends: these free a completion it held.
      event("provider-thread.updated"),
      event("run.background-work-cancelled"),
      event("subagent.updated"),
      event("turn-item.updated", { type: "command_execution", status: "completed" }),
      event("turn-item.updated", { type: "secret_request", status: "running" }),
    ]) {
      assert.isTrue(NeedsYouNotifications.changesNeeds(changes), changes.type);
    }
    for (const quiet of [
      event("message.updated"),
      event("turn-item.updated", { type: "agent_message", status: "running" }),
    ]) {
      assert.isFalse(NeedsYouNotifications.changesNeeds(quiet), quiet.type);
    }
  });
});

describe("NeedsYouNotifications", () => {
  it.effect(
    "an ask that ended while its run went on leaves the run its Done; one open at its end takes it for good",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          const outcomes = ["answered", "dismissed", "withdrawn", "open"] as const;
          for (const thread of outcomes) yield* emit(w, world.thread(thread));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              for (const thread of outcomes) {
                const asked = yield* asks(w, thread, [{ run: thread }]);
                yield* server.emit(yield* world.message(thread, thread));
                yield* server.emit(yield* world.run(thread, thread, "running"));
                yield* server.emit(asked);
                yield* TestClock.adjust("1 second");
                const end = (status: ThreadAsk["status"]) =>
                  Effect.flatMap(DateTime.now, (now) =>
                    asks(w, thread, [{ run: thread, status, resolvedAt: DateTime.formatIso(now) }]),
                  );
                const ended = thread === "open" ? asked : yield* end(thread);
                yield* server.emit(ended);
                yield* TestClock.adjust("1 second");
                yield* server.emit(yield* world.run(thread, thread, "completed"));
                yield* TestClock.adjust("1 second");
                // Every later change of the thread repeats its asks.
                yield* server.emit(thread === "open" ? yield* end("dismissed") : ended);
              }
              assert.deepEqual(server.pushes, [
                "Thread answered: Pick answered?",
                "Thread answered: Done: T3 Code",
                "Thread dismissed: Pick dismissed?",
                "Thread dismissed: Done: T3 Code",
                "Thread withdrawn: Pick withdrawn?",
                "Thread withdrawn: Done: T3 Code",
                "Thread open: Pick open?",
              ]);
              assert.deepEqual(w.returned, [...outcomes]);
              // Clients that catch up later present the same Dones and no other.
              assert.deepEqual(
                (yield* server.subjects)
                  .filter((subject) => subject.source === "run")
                  .map(({ id, superseded }) => ({ id, superseded })),
                [
                  { id: "run:answered", superseded: false },
                  { id: "run:dismissed", superseded: false },
                  { id: "run:withdrawn", superseded: false },
                ],
              );
            }),
          );
        }),
      ),
  );

  it.effect(
    "a second ask changes the thread's one notification, and says the first still waits",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          const places: Array<string> = [];
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w, {
                deliver: (_token, push) => {
                  places.push(push.collapseKey);
                  return "accepted";
                },
              });
              yield* server.emit(yield* world.message("t", "r"));
              yield* server.emit(yield* world.run("t", "r", "running"));
              const one = { run: "r", id: ThreadAskId.make("one"), text: "Ship it?" };
              const two = { run: "r", id: ThreadAskId.make("two"), text: "Rotate the token?" };
              yield* server.emit(yield* asks(w, "t", [one]));
              yield* server.emit(yield* asks(w, "t", [one, two]));
              assert.deepEqual(server.pushes, [
                "Thread t: Ship it?",
                "Thread t: Rotate the token?\n+1 more waits in this thread",
              ]);
              assert.deepEqual(places, ["thread:t", "thread:t"]);
            }),
          );
        }),
      ),
  );

  it.effect("a lost question's ask replaces its run's Failed quietly", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            yield* userRunEnds(server, "t", "r", "failed");
            yield* server.emit(yield* asks(w, "t", [yield* lostAsk("r")]));
            assert.deepEqual(server.pushes, [
              "Thread t: Failed: T3 Code",
              "Thread t: Pick r? (silent)",
            ]);
            const failure = `run:r@${local(17)}`;
            assert.deepEqual(
              (yield* server.subjects).map(({ id, replaces, superseded }) => ({
                id,
                replaces,
                superseded,
              })),
              // Superseding the failure is its newest version.
              [
                { id: "ask:lost_question:r", replaces: failure, superseded: false },
                { id: failure, replaces: undefined, superseded: true },
              ],
            );
          }),
        );
      }),
    ),
  );

  it.effect("an ask that took a failure's place alerts where that failure would have", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        yield* Effect.scoped(
          Effect.gen(function* () {
            // One phone has question alerts off, the other failure alerts.
            const server = yield* makeServer(w, {
              tokens: ["failures", "questions"],
              alertTargets: (kind, standsForFailure) =>
                Effect.succeed(
                  [
                    ...(kind === "failed" || standsForFailure === true ? ["failures"] : []),
                    ...(kind === "input" ? ["questions"] : []),
                  ].map((token) => ({ deviceId: token, token })),
                ),
              // APNs never answers for the Failed alert, so it is still out when the ask lands.
              deliver: (_token, push) => (push.kind === "failed" ? "failed" : "accepted"),
            });
            const now = yield* DateTime.now;
            yield* server.emit({
              type: "thread.snoozed",
              threadId: ThreadId.make("t"),
              payload: {
                ...w.projections.get(ThreadId.make("t"))!.thread,
                snoozedAt: now,
                snoozedUntil: DateTime.add(now, { hours: 2 }),
              },
            });
            yield* TestClock.adjust("1 second");
            // The failure woke the snoozed thread; the ask in its place, raised after the snooze,
            // wakes it too, also once a wake runs after the failure.
            yield* userRunEnds(server, "t", "r", "failed");
            yield* server.emit(yield* world.message("t", "wake", "agent"));
            yield* server.emit(yield* world.run("t", "wake", "running", 2));
            yield* server.emit(yield* asks(w, "t", [yield* lostAsk("r")]));
            yield* server.minutes(2);
            assert.deepEqual(server.pushes, [
              "failures Thread t: Pick r?",
              "questions Thread t: Pick r?",
            ]);
          }),
        );
      }),
    ),
  );

  it.effect(
    "a run the user started alerts and returns its thread even when a wake runs right after it; the wake stays quiet",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("done"));
          yield* emit(w, world.thread("failed"));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              for (const [thread, status] of [
                ["done", "completed"],
                ["failed", "failed"],
              ] as const) {
                yield* server.emit(yield* world.message(thread, `${thread}-user`));
                yield* server.emit(yield* world.run(thread, `${thread}-user`, "running"));
                if (thread === "failed") {
                  // Snoozed while its run worked: the failure wakes it, also with a wake running.
                  const now = yield* DateTime.now;
                  yield* server.emit({
                    type: "thread.snoozed",
                    threadId: ThreadId.make(thread),
                    payload: {
                      ...w.projections.get(ThreadId.make(thread))!.thread,
                      snoozedAt: now,
                      snoozedUntil: DateTime.add(now, { hours: 2 }),
                    },
                  });
                  yield* TestClock.adjust("1 second");
                }
                // A wake queued behind the user's run starts the moment it ends.
                yield* server.emit(yield* world.message(thread, `${thread}-wake`, "agent"));
                yield* server.emit(yield* world.run(thread, `${thread}-wake`, "queued", 2));
                yield* emit(w, yield* world.run(thread, `${thread}-user`, status));
                yield* emit(
                  w,
                  yield* world.run(thread, `${thread}-wake`, "running", 2, "run.updated"),
                );
                yield* server.settle;
                yield* server.emit(yield* world.run(thread, `${thread}-wake`, "completed", 2));
              }
              assert.deepEqual(server.pushes, [
                "Thread done: Done: T3 Code",
                "Thread failed: Failed: T3 Code",
              ]);
              assert.deepEqual(w.returned, ["done-user", "failed-user"]);
            }),
          );
        }),
      ),
  );

  it.effect(
    "a run that runs again under its id after it failed alerts and returns at each end",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              yield* userRunEnds(server, "t", "r", "failed");
              // Its workspace preparation failed; the retry runs under the same id and succeeds.
              yield* TestClock.adjust("1 minute");
              yield* server.emit(yield* world.run("t", "r", "running", 1, "run.updated"));
              const end = yield* world.run("t", "r", "completed");
              yield* server.emit(end);
              // A repeated update of the same end does nothing again.
              yield* server.emit(end);
              assert.deepEqual(server.pushes, [
                "Thread t: Failed: T3 Code",
                "Thread t: Done: T3 Code",
              ]);
              assert.deepEqual(w.returned, ["r", "r"]);
            }),
          );
        }),
      ),
  );

  it.effect(
    "checks each delivery right before it goes out: a device still waiting for Failed gets only the ask, with a sound",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          const ipadSending = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w, {
                tokens: ["ipad", "phone"],
                deliver: (token, push) =>
                  token === "ipad" && push.body.startsWith("Failed")
                    ? Deferred.succeed(ipadSending, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.as("accepted" as const),
                      )
                    : "accepted",
              });
              yield* server.emit(yield* world.message("t", "r"));
              yield* server.emit(yield* world.run("t", "r", "running"));
              yield* emit(w, yield* world.run("t", "r", "failed"));
              // The iPad's Failed is on its way when the ask for the run's lost question arrives.
              yield* Deferred.await(ipadSending);
              yield* emit(w, yield* asks(w, "t", [yield* lostAsk("r")]));
              yield* server.recorded;
              yield* Deferred.succeed(release, undefined);
              yield* server.settle;
              assert.deepEqual(server.pushes, [
                "ipad Thread t: Failed: T3 Code",
                "ipad Thread t: Pick r? (silent)",
                "phone Thread t: Pick r?",
              ]);
            }),
          );
        }),
      ),
  );

  it.effect("a finished side chat alerts, and is not returned to the lists it is not in", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        const parent = ThreadId.make("t");
        yield* emit(w, world.thread("t"));
        yield* emit(
          w,
          world.thread("side", {
            lineage: {
              rootThreadId: parent,
              parentThreadId: parent,
              relationshipToParent: "fork",
              sideChat: true,
            },
          }),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            yield* userRunEnds(server, "side", "r");
            yield* server.settle;
            assert.deepEqual(server.pushes, ["Thread side: Done: T3 Code"]);
          }),
        );
      }),
    ),
  );

  it.effect("a completion held by background work stays replaced by its ask, also after Skip", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            w.watches.set(ThreadId.make("t"), [watch]);
            yield* userRunEnds(server, "t", "r");
            // The user dismisses the ask at once, before anything decides the held completion.
            yield* emit(w, yield* asks(w, "t", [{ run: "r" }]));
            yield* emit(w, yield* asks(w, "t", [{ run: "r", status: "dismissed" }]));
            yield* server.settle;
            w.watches.delete(ThreadId.make("t"));
            yield* server.minutes(1);
            assert.notInclude(server.pushes, "Thread t: Done: T3 Code");
            assert.notInclude(
              (yield* server.subjects).map((subject) => subject.id),
              "run:r",
            );
          }),
        );
      }),
    ),
  );

  it.effect(
    "a page ask the run set covers its Done, also once dismissed before the run ended; a withdrawn one does not, and a failure always alerts",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          const runs = [
            ["dismissed", "completed"],
            ["withdrawn", "completed"],
            ["failed", "failed"],
          ] as const;
          for (const [thread] of runs) yield* emit(w, world.thread(thread));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              for (const [thread, status] of runs) {
                const run = `${thread}-run`;
                const pageAsk = (askStatus: ThreadAsk["status"]) =>
                  asks(w, thread, [
                    {
                      run,
                      id: ThreadAskId.make(`page:${run}`),
                      source: { type: "page", renderId: "layouts", runId: RunId.make(run) },
                      status: askStatus,
                    },
                  ]);
                yield* server.emit(yield* world.message(thread, run));
                yield* server.emit(yield* world.run(thread, run, "running"));
                yield* server.emit(yield* pageAsk("open"));
                if (thread !== "failed") yield* server.emit(yield* pageAsk(thread));
                yield* server.emit(yield* world.run(thread, run, status));
              }
              assert.deepEqual(server.pushes, [
                "Thread dismissed: Pick dismissed-run?",
                "Thread withdrawn: Pick withdrawn-run?",
                "Thread withdrawn: Done: T3 Code",
                "Thread failed: Pick failed-run?",
                "Thread failed: Failed: T3 Code\n+1 more waits in this thread",
              ]);
            }),
          );
        }),
      ),
  );

  it.effect(
    "a completion held past the alert window alerts once a watch closes without a thread event",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              w.watches.set(ThreadId.make("t"), [watch]);
              yield* userRunEnds(server, "t", "r");
              yield* server.minutes(11);
              assert.deepEqual(server.pushes, []);
              w.watches.delete(ThreadId.make("t"));
              yield* server.minutes(1);
              assert.deepEqual(server.pushes, ["Thread t: Done: T3 Code"]);
            }),
          );
        }),
      ),
  );

  it.effect.each(["after the restart", "during the outage"] as const)(
    "a completion held through an outage longer than the alert window alerts once the hold ends %s",
    (ends) =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          w.watches.set(ThreadId.make("t"), [watch]);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              yield* userRunEnds(server, "t", "r");
            }),
          );
          yield* TestClock.adjust("15 minutes");
          if (ends === "during the outage") w.watches.delete(ThreadId.make("t"));
          const pushes = yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              if (ends === "after the restart") {
                yield* server.minutes(1);
                assert.deepEqual(server.pushes, []);
                w.watches.delete(ThreadId.make("t"));
              }
              yield* server.minutes(1);
              return server.pushes;
            }),
          );
          assert.deepEqual(pushes, ["Thread t: Done: T3 Code"]);
        }),
      ),
  );

  it.effect(
    "alerts every pending request on its own: two in one thread, and a subagent's approval on its parent",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          yield* emit(
            w,
            world.thread("child", {
              lineage: {
                rootThreadId: ThreadId.make("t"),
                parentThreadId: ThreadId.make("t"),
                relationshipToParent: "subagent",
              },
            }),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              yield* server.emit(yield* world.request("t", "q1"));
              yield* server.emit(yield* world.request("t", "q2"));
              yield* server.emit(yield* world.message("child", "child-run", "agent"));
              yield* server.emit(yield* world.run("child", "child-run", "running"));
              yield* server.emit(yield* world.request("child", "approve", "pending", "command"));
              // Its own question only reaches its coordinator.
              yield* server.emit(yield* world.request("child", "question"));
              // The shell names only the thread's newest request.
              assert.deepEqual(server.pushes, [
                "Thread t: Input: T3 Code",
                "Thread t: Input: T3 Code",
                "Thread t: Approval: T3 Code\n+1 more waits in this thread",
              ]);
              // One thread waits, however many of its requests.
              assert.equal(
                server.log.filter((line) => line.startsWith("count ")).at(-1),
                "count 1",
              );
            }),
          );
        }),
      ),
  );

  it.effect("a delivery that failed is not tried again once the user answered elsewhere", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const attempts: Array<string> = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              deliver: (_token, push) => {
                attempts.push(push.subject?.id ?? "");
                return "failed";
              },
            });
            yield* server.emit(yield* world.request("t", "q"));
            yield* server.emit(yield* world.request("t", "q", "resolved"));
            yield* server.minutes(2);
            assert.deepEqual(attempts, ["request:q"]);
            const sql = yield* SqlClient.SqlClient;
            assert.deepEqual(yield* sql`SELECT status FROM needs_you_deliveries`, [
              { status: "cancelled" },
            ]);
            // The run that asked for a secret ended, so nobody waits for it, though the card has
            // not closed yet.
            yield* server.emit(yield* world.message("t", "r", "agent"));
            yield* server.emit(yield* world.run("t", "r", "running"));
            yield* server.emit(yield* world.secret("t", "secret", "r"));
            yield* server.emit(yield* world.run("t", "r", "completed"));
            yield* server.minutes(1);
            assert.deepEqual(attempts, ["request:q", "request:secret"]);
            // Guest message a is sent before the service reads that it was; b still waits.
            const guestShare = (aStatus: "pending" | "sent") => ({
              ...w.projections.get(ThreadId.make("t"))!.thread,
              guestShare: {
                id: GuestShareId.make("share"),
                host: "t3.example",
                createdAt: iso(local(17)),
                expiresAt: iso(local(41)),
                guestName: "Ana",
                messages: [
                  { id: GuestMessageId.make("a"), text: "Ship it?", status: aStatus },
                  { id: GuestMessageId.make("b"), text: "And docs?", status: "pending" as const },
                ].map((message) => ({ ...message, submittedAt: iso(local(17, 2)) })),
              },
            });
            yield* server.emit({
              type: "thread.guest-share-updated",
              threadId: ThreadId.make("t"),
              payload: guestShare("pending"),
            });
            const projection = w.projections.get(ThreadId.make("t"))!;
            w.projections.set(ThreadId.make("t"), { ...projection, thread: guestShare("sent") });
            yield* server.minutes(1);
            assert.deepEqual(attempts.slice(2), ["guest:b", "guest:b"]);
          }),
        );
      }),
    ),
  );

  it.effect("start retries until it can seed its cursor, and alerts after that", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        let failures = 1;
        const live = threadsOf(w);
        const flaky = Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              getShellSnapshot: (options) =>
                failures-- > 0
                  ? Effect.fail(
                      new OrchestratorProjectionError({
                        threadId: ThreadId.make("t"),
                        cause: "database busy",
                      }),
                    )
                  : threads.getShellSnapshot(options),
            });
          }),
        ).pipe(Layer.provide(live));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, { threads: flaky, awaitStart: false });
            yield* TestClock.adjust("1 second");
            yield* server.settle;
            yield* server.emit(yield* world.request("t", "q"));
            assert.deepEqual(server.pushes, ["Thread t: Input: T3 Code"]);
          }),
        );
      }),
    ),
  );

  it.effect(
    "reads again from the cursor after a failed batch or stream, and sends a failed thread return again",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          yield* emit(w, world.thread("other"));
          let streamFailures = 1;
          let returnFailures = 1;
          const flaky = Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              const unavailable = new OrchestratorProjectionError({
                threadId: ThreadId.make("t"),
                cause: "database busy",
              });
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                streamDomainEventsAfter: (after) =>
                  streamFailures-- > 0
                    ? Stream.fail(unavailable)
                    : threads.streamDomainEventsAfter(after),
                dispatch: (command) =>
                  command.type === "thread.return" && returnFailures-- > 0
                    ? Effect.fail(unavailable)
                    : threads.dispatch(command),
              });
            }),
          ).pipe(Layer.provide(threadsOf(w)));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w, { threads: flaky });
              // The stream failed at once; the run ends while nothing reads.
              yield* emit(w, yield* world.message("t", "r"));
              yield* emit(w, yield* world.run("t", "r", "running"));
              yield* emit(w, yield* world.run("t", "r", "completed"));
              yield* emit(w, yield* world.request("other", "q"));
              yield* server.minutes(1);
              assert.deepEqual(server.pushes, [
                "Thread t: Done: T3 Code",
                "Thread other: Input: T3 Code",
              ]);
              assert.deepEqual(w.returned, ["r"]);
            }),
          );
        }),
      ),
  );

  it.effect(
    "skips an event it cannot read with one log line each, and alerts the rest of its batch",
    () => {
      const logs: Array<Logger.Options<unknown>> = [];
      return withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          // The first start puts the cursor here; the next start reads on from it.
          yield* Effect.scoped(makeServer(w));
          yield* TestClock.adjust("1 minute");
          // Written while it was down: a row a newer build wrote, and a payload that is not a run.
          yield* emit(w, yield* world.request("t", "before"));
          yield* emitUnreadable(w, { type: "thread.future-updated" });
          yield* emitUnreadable(w, { type: "run.updated", payload: { id: "r" } });
          yield* emit(w, yield* world.request("t", "after"));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              assert.deepEqual(server.pushes, [
                "Thread t: Input: T3 Code\n+1 more waits in this thread",
              ]);
              // Live, in one batch: a visit's payload under a thread event, then a question.
              yield* emitUnreadable(w, {
                type: "thread.visited",
                payload: { lastVisitedAt: yield* DateTime.now },
              });
              yield* emit(w, yield* world.request("t", "live"));
              yield* server.settle;
              assert.lengthOf(server.pushes, 2);
              const sql = yield* SqlClient.SqlClient;
              assert.deepEqual(yield* sql`SELECT sequence FROM needs_you_cursor`, [
                { sequence: w.sequence },
              ]);
            }),
          );
          const skipped = logs.flatMap(({ message }) => {
            const [text, fields] = Array.isArray(message) ? message : [message];
            return text === "needs-you skipped an event it cannot read" ? [fields] : [];
          });
          assert.deepEqual(skipped, [
            { type: "thread.future-updated", sequence: 3 },
            { type: "run.updated", sequence: 4 },
            { type: "thread.visited", sequence: 6 },
          ]);
        }),
      ).pipe(
        Effect.provide(
          Logger.layer([Logger.make((entry) => logs.push(entry))], { mergeWithExisting: false }),
        ),
      );
    },
  );

  it.effect(
    "skips a thread event whose ask was raised at no readable time, and alerts the rest",
    () => {
      const logs: Array<Logger.Options<unknown>> = [];
      return withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          yield* Effect.scoped(makeServer(w));
          yield* TestClock.adjust("1 minute");
          // The stored-event schema takes any string as a raise time. Read in one batch after it.
          yield* emit(w, yield* asks(w, "t", [{ run: "r", raisedAt: "not a time" }]));
          yield* emit(w, yield* world.request("t", "q"));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              assert.deepEqual(server.pushes, [
                "Thread t: Input: T3 Code\n+1 more waits in this thread",
              ]);
              const sql = yield* SqlClient.SqlClient;
              assert.deepEqual(yield* sql`SELECT sequence FROM needs_you_cursor`, [
                { sequence: w.sequence },
              ]);
            }),
          );
          const skipped = logs.flatMap(({ message }) => {
            const [text, fields] = Array.isArray(message) ? message : [message];
            if (text !== "needs-you skipped an event it cannot read") return [];
            const { type, sequence } = fields as { type: string; sequence: number };
            return [{ type, sequence }];
          });
          assert.deepEqual(skipped, [{ type: "thread.asks-updated", sequence: 2 }]);
        }),
      ).pipe(
        Effect.provide(
          Logger.layer([Logger.make((entry) => logs.push(entry))], { mergeWithExisting: false }),
        ),
      );
    },
  );

  it.effect("skips only the ask it cannot read, and alerts the thread's next ask", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            const unreadable = { run: "r", raisedAt: "not a time" };
            yield* server.emit(yield* asks(w, "t", [unreadable]));
            // Every later snapshot of the thread repeats the old ask beside the new one.
            yield* server.emit(yield* asks(w, "t", [unreadable, { run: "s" }]));
            assert.deepEqual(server.pushes, ["Thread t: Pick s?\n+1 more waits in this thread"]);
          }),
        );
      }),
    ),
  );

  it.effect(
    "alarms straight to the phone once an event waits unread for ten minutes, again hours later, and clears when reading catches up",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          const release = yield* Deferred.make<void>();
          // The batch with the run's end hangs on its return stamp, holding the minute tick too.
          const stuck = Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                dispatch: (command) =>
                  command.type === "thread.return"
                    ? Deferred.await(release).pipe(Effect.andThen(threads.dispatch(command)))
                    : threads.dispatch(command),
              });
            }),
          ).pipe(Layer.provide(threadsOf(w)));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w, { threads: stuck });
              const stalled = () =>
                server.notifications.stalled.pipe(Stream.runHead, Effect.map(Option.getOrNull));
              yield* emit(w, yield* world.message("t", "r"));
              yield* emit(w, yield* world.run("t", "r", "running"));
              yield* emit(w, yield* world.run("t", "r", "completed"));
              // The watch first sees the end unread a minute later; nine more minutes are fine.
              yield* TestClock.adjust("10 minutes");
              assert.deepEqual(server.pushes, []);
              assert.isNull(yield* stalled());
              yield* TestClock.adjust("1 minute");
              assert.deepEqual(server.pushes, [
                "Alerts are stuck: Alerts from srv-test stopped 10 minutes ago. Threads may be waiting for you.",
              ]);
              assert.deepEqual(yield* stalled(), { since: iso(local(17, 1)) });
              // The ledger never saw it: the alarm went straight to the device.
              const sql = yield* SqlClient.SqlClient;
              assert.deepEqual(yield* sql`SELECT id FROM needs_you_subjects`, []);
              // Once, then again only after hours.
              yield* TestClock.adjust("5 hours");
              assert.lengthOf(server.pushes, 1);
              yield* TestClock.adjust("1 hour");
              assert.deepEqual(
                server.pushes.at(-1),
                "Alerts are stuck: Alerts from srv-test stopped 6 hours ago. Threads may be waiting for you.",
              );
              assert.lengthOf(server.pushes, 2);
              // The batch goes through; the next watch clears the alarm and sends nothing.
              yield* Deferred.succeed(release, undefined);
              yield* server.settle;
              yield* TestClock.adjust("1 minute");
              assert.isNull(yield* stalled());
              assert.lengthOf(server.pushes, 2);
            }),
          );
        }),
      ),
  );

  it.effect("alarms once the same batch failed five times, and clears when it goes through", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        let failing = true;
        const flaky = Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) =>
                command.type === "thread.return" && failing
                  ? Effect.fail(
                      new OrchestratorProjectionError({
                        threadId: ThreadId.make("t"),
                        cause: "database busy",
                      }),
                    )
                  : threads.dispatch(command),
            });
          }),
        ).pipe(Layer.provide(threadsOf(w)));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, { threads: flaky });
            const stalled = () =>
              server.notifications.stalled.pipe(Stream.runHead, Effect.map(Option.getOrNull));
            yield* emit(w, yield* world.message("t", "r"));
            yield* emit(w, yield* world.run("t", "r", "running"));
            yield* emit(w, yield* world.run("t", "r", "completed"));
            // Retries back off from a second: the fifth failure comes 15 seconds in.
            yield* TestClock.adjust("15 seconds");
            yield* TestClock.adjust("45 seconds");
            assert.deepEqual(server.pushes, [
              "Alerts are stuck: Alerts from srv-test stopped 1 minute ago. Threads may be waiting for you.",
            ]);
            assert.deepEqual(yield* stalled(), { since: iso(local(17)) });
            failing = false;
            yield* TestClock.adjust("1 minute");
            yield* server.settle;
            yield* TestClock.adjust("1 minute");
            assert.isNull(yield* stalled());
            assert.deepEqual(server.pushes.slice(1), ["Thread t: Done: T3 Code"]);
          }),
        );
      }),
    ),
  );

  it.effect(
    "alarms when reading keeps failing and the watch cannot read the newest event either, or that read hangs",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          let database: "failing" | "hanging" | "fine" = "failing";
          const eventStore = Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
            eventLogId: "test",
            holdsCursor: () => true,
            latestAgentSequence: () =>
              Effect.suspend(() =>
                database === "failing"
                  ? Effect.fail(
                      new PersistenceSqlError({
                        operation: "latestAgentSequence",
                        detail: "database is locked",
                      }),
                    )
                  : database === "hanging"
                    ? Effect.never
                    : Effect.succeed(w.sequence),
              ),
          });
          const threads = Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                streamDomainEventsAfter: (after) =>
                  database === "failing"
                    ? Stream.fail(
                        new OrchestratorProjectionError({
                          threadId: ThreadId.make("t"),
                          cause: "database is locked",
                        }),
                      )
                    : threads.streamDomainEventsAfter(after),
              });
            }),
          ).pipe(Layer.provide(threadsOf(w)));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w, { threads, eventStore });
              const stalled = () =>
                server.notifications.stalled.pipe(Stream.runHead, Effect.map(Option.getOrNull));
              // Reading from the cursor fails from the start, the fifth time 15 seconds in.
              yield* TestClock.adjust("1 minute");
              assert.deepEqual(server.pushes, [
                "Alerts are stuck: Alerts from srv-test stopped 1 minute ago. Threads may be waiting for you.",
              ]);
              assert.deepEqual(yield* stalled(), { since: iso(local(17)) });
              // The database answers again, and the next event gets through.
              database = "fine";
              yield* TestClock.adjust("1 minute");
              yield* server.emit(yield* world.request("t", "q"));
              yield* TestClock.adjust("1 minute");
              assert.isNull(yield* stalled());
              // Only the watch's read hangs, from 17:04 on: ten minutes later it alarms too.
              database = "hanging";
              yield* TestClock.adjust("10 minutes");
              assert.isNull(yield* stalled());
              yield* TestClock.adjust("3 minutes");
              assert.deepEqual(yield* stalled(), { since: iso(local(17, 4)) });
              assert.deepEqual(server.pushes.slice(1), [
                "Thread t: Input: T3 Code",
                "Alerts are stuck: Alerts from srv-test stopped 11 minutes ago. Threads may be waiting for you.",
              ]);
              database = "fine";
              yield* TestClock.adjust("2 minutes");
              assert.isNull(yield* stalled());
            }),
          );
        }),
      ),
  );

  it.effect("keeps the alarm, without a second push, while reading catches up only partly", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        yield* emit(w, world.thread("u"));
        const first = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const secondWaits = yield* Deferred.make<void>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              threads: gatedReturns(
                w,
                new Map([
                  ["r", first],
                  ["s", second],
                ]),
                new Map([["s", secondWaits]]),
              ),
            });
            const stalled = () =>
              server.notifications.stalled.pipe(Stream.runHead, Effect.map(Option.getOrNull));
            const alarms = () =>
              server.pushes.filter((push) => push.startsWith("Alerts are stuck"));
            // The watch first sees the end of r unread at 17:01, and the end of s at 17:09.
            yield* emit(w, yield* world.message("t", "r"));
            yield* emit(w, yield* world.run("t", "r", "running"));
            yield* emit(w, yield* world.run("t", "r", "completed"));
            yield* TestClock.adjust("510 seconds");
            yield* emit(w, yield* world.message("u", "s"));
            yield* emit(w, yield* world.run("u", "s", "running"));
            yield* emit(w, yield* world.run("u", "s", "completed"));
            yield* TestClock.adjust("150 seconds");
            assert.lengthOf(alarms(), 1);
            assert.deepEqual(yield* stalled(), { since: iso(local(17, 1)) });
            // Only the end of r goes through; the end of s still waits unread.
            yield* Deferred.succeed(first, undefined);
            yield* Deferred.await(secondWaits);
            yield* TestClock.adjust("1 minute");
            assert.deepEqual(yield* stalled(), { since: iso(local(17, 1)) });
            yield* TestClock.adjust("8 minutes");
            assert.lengthOf(alarms(), 1);
            yield* Deferred.succeed(second, undefined);
            yield* server.settle;
            yield* TestClock.adjust("1 minute");
            assert.isNull(yield* stalled());
            assert.lengthOf(alarms(), 1);
          }),
        );
      }),
    ),
  );

  it.effect("raises no alarm when reading catches up while the watch reads the newest event", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const held = yield* Deferred.make<void>();
        let duringRead: Effect.Effect<void> = Effect.void;
        const eventStore = Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
          eventLogId: "test",
          holdsCursor: () => true,
          latestAgentSequence: () =>
            Effect.suspend(() => {
              const during = duringRead;
              duringRead = Effect.void;
              return during.pipe(Effect.as(w.sequence));
            }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              threads: gatedReturns(w, new Map([["r", held]])),
              eventStore,
            });
            const stalled = () =>
              server.notifications.stalled.pipe(Stream.runHead, Effect.map(Option.getOrNull));
            // The end of r waits unread from 17:01 and goes through while the watch reads at 17:11.
            yield* emit(w, yield* world.message("t", "r"));
            yield* emit(w, yield* world.run("t", "r", "running"));
            yield* emit(w, yield* world.run("t", "r", "completed"));
            yield* TestClock.adjust("630 seconds");
            duringRead = Deferred.succeed(held, undefined).pipe(Effect.andThen(server.settle));
            yield* TestClock.adjust("1 minute");
            assert.isNull(yield* stalled());
            assert.deepEqual(
              server.pushes.filter((push) => push.startsWith("Alerts are stuck")),
              [],
            );
          }),
        );
      }),
    ),
  );

  it.effect("sends the alarm again only to the device APNs did not answer", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const release = yield* Deferred.make<void>();
        let unanswered = true;
        const attempts: Array<string> = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              tokens: ["a", "b"],
              threads: gatedReturns(w, new Map([["r", release]])),
              deliver: (token, push) => {
                if (push.kind !== "alarm") return "accepted";
                attempts.push(token);
                return token === "b" && unanswered ? "failed" : "accepted";
              },
            });
            yield* emit(w, yield* world.message("t", "r"));
            yield* emit(w, yield* world.run("t", "r", "running"));
            yield* emit(w, yield* world.run("t", "r", "completed"));
            // It alarms at 17:11; b has no answer then or at 17:12, and takes it at 17:14, two
            // minutes after that.
            yield* TestClock.adjust("12 minutes");
            unanswered = false;
            yield* TestClock.adjust("2 minutes");
            assert.deepEqual(attempts, ["a", "b", "b", "b"]);
            assert.deepEqual(server.pushes, [
              "a Alerts are stuck: Alerts from srv-test stopped 10 minutes ago. Threads may be waiting for you.",
              "b Alerts are stuck: Alerts from srv-test stopped 13 minutes ago. Threads may be waiting for you.",
            ]);
            yield* Deferred.succeed(release, undefined);
          }),
        );
      }),
    ),
  );

  it.effect(
    "alarms a device again six hours after APNs took its last alarm, backing off while APNs does not answer",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          const release = yield* Deferred.make<void>();
          let unanswered = true;
          const tries: Array<number> = [];
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w, {
                threads: gatedReturns(w, new Map([["r", release]])),
                deliver: (_token, push) =>
                  push.kind !== "alarm"
                    ? "accepted"
                    : Clock.currentTimeMillis.pipe(
                        Effect.map((at) => {
                          tries.push((at - local(17)) / 60_000);
                          return unanswered ? "failed" : "accepted";
                        }),
                      ),
              });
              const alarms = () =>
                server.pushes.filter((push) => push.startsWith("Alerts are stuck"));
              yield* emit(w, yield* world.message("t", "r"));
              yield* emit(w, yield* world.run("t", "r", "running"));
              yield* emit(w, yield* world.run("t", "r", "completed"));
              yield* TestClock.adjust("1 hour");
              // Minutes past 17:00: from the alarm at 17:11, a minute, then twice as long each
              // time, at most a quarter of an hour.
              assert.deepEqual(tries, [11, 12, 14, 18, 26, 41, 56]);
              // APNs answers again just before six hours have passed since the alarm.
              yield* TestClock.adjust("5 hours");
              yield* TestClock.adjust("9 minutes");
              unanswered = false;
              yield* TestClock.adjust("30 minutes");
              assert.lengthOf(alarms(), 1);
              yield* TestClock.adjust("6 hours");
              assert.lengthOf(alarms(), 2);
              yield* Deferred.succeed(release, undefined);
            }),
          );
        }),
      ),
  );

  it.effect("keeps a phone's six hours when its push token changes", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const release = yield* Deferred.make<void>();
        let token = "a";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              targets: () => [{ deviceId: "phone", token }],
              threads: gatedReturns(w, new Map([["r", release]])),
            });
            const alarms = () =>
              server.pushes.filter((push) => push.startsWith("Alerts are stuck"));
            yield* emit(w, yield* world.message("t", "r"));
            yield* emit(w, yield* world.run("t", "r", "running"));
            yield* emit(w, yield* world.run("t", "r", "completed"));
            yield* TestClock.adjust("12 minutes");
            assert.lengthOf(alarms(), 1);
            // The app registers a new token for the same phone at 17:12.
            token = "b";
            yield* TestClock.adjust("1 hour");
            assert.lengthOf(alarms(), 1);
            yield* Deferred.succeed(release, undefined);
          }),
        );
      }),
    ),
  );

  it.effect("sends the alarm to a phone's new token after APNs refused its old one", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const release = yield* Deferred.make<void>();
        let token = "old";
        const attempts: Array<string> = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* makeServer(w, {
              targets: () => [{ deviceId: "phone", token }],
              threads: gatedReturns(w, new Map([["r", release]])),
              deliver: (sent, push) => {
                if (push.kind !== "alarm") return "accepted";
                attempts.push(sent);
                return sent === "old" ? "rejected" : "accepted";
              },
            });
            yield* emit(w, yield* world.message("t", "r"));
            yield* emit(w, yield* world.run("t", "r", "running"));
            yield* emit(w, yield* world.run("t", "r", "completed"));
            // APNs refuses the old token at 17:11 and the phone registers a new one by 17:12.
            yield* TestClock.adjust("11 minutes");
            token = "new";
            yield* TestClock.adjust("2 minutes");
            assert.deepEqual(attempts, ["old", "new"]);
            yield* Deferred.succeed(release, undefined);
          }),
        );
      }),
    ),
  );

  it.effect("asks again at the next watch a device that had stopped wanting the alarm", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const release = yield* Deferred.make<void>();
        let wanted = false;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              threads: gatedReturns(w, new Map([["r", release]])),
              // Listed, but its notifications went off before the send.
              deliver: (_token, push) => (push.kind === "alarm" && !wanted ? "gone" : "accepted"),
            });
            const alarms = () =>
              server.pushes.filter((push) => push.startsWith("Alerts are stuck"));
            yield* emit(w, yield* world.message("t", "r"));
            yield* emit(w, yield* world.run("t", "r", "running"));
            yield* emit(w, yield* world.run("t", "r", "completed"));
            yield* TestClock.adjust("11 minutes");
            assert.lengthOf(alarms(), 0);
            // They come back on before the next watch.
            wanted = true;
            yield* TestClock.adjust("1 minute");
            assert.lengthOf(alarms(), 1);
            yield* Deferred.succeed(release, undefined);
          }),
        );
      }),
    ),
  );

  it.effect("sends no more of an alarm the watch cleared while APNs held it", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const release = yield* Deferred.make<void>();
        const aSending = yield* Deferred.make<void>();
        const aAnswers = yield* Deferred.make<void>();
        const attempts: Array<string> = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              tokens: ["a", "b"],
              threads: gatedReturns(w, new Map([["r", release]])),
              deliver: (token, push) => {
                if (push.kind !== "alarm") return "accepted";
                attempts.push(token);
                return token === "a"
                  ? Deferred.succeed(aSending, undefined).pipe(
                      Effect.andThen(Deferred.await(aAnswers)),
                      Effect.as("accepted" as const),
                    )
                  : "accepted";
              },
            });
            const stalled = () =>
              server.notifications.stalled.pipe(Stream.runHead, Effect.map(Option.getOrNull));
            yield* emit(w, yield* world.message("t", "r"));
            yield* emit(w, yield* world.run("t", "r", "running"));
            yield* emit(w, yield* world.run("t", "r", "completed"));
            yield* TestClock.adjust("11 minutes");
            yield* Deferred.await(aSending);
            // Reading catches up and the watch clears the alarm while APNs holds a's.
            yield* Deferred.succeed(release, undefined);
            yield* server.settle;
            yield* TestClock.adjust("1 minute");
            assert.isNull(yield* stalled());
            yield* Deferred.succeed(aAnswers, undefined);
            yield* TestClock.adjust("1 minute");
            assert.deepEqual(attempts, ["a"]);
          }),
        );
      }),
    ),
  );

  it.effect("clears the alarm once reading works again on a server where nothing new happens", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        let failing = true;
        const threads = Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              streamDomainEventsAfter: (after) =>
                failing
                  ? Stream.fail(
                      new OrchestratorProjectionError({
                        threadId: ThreadId.make("t"),
                        cause: "database is locked",
                      }),
                    )
                  : threads.streamDomainEventsAfter(after),
            });
          }),
        ).pipe(Layer.provide(threadsOf(w)));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, { threads });
            const stalled = () =>
              server.notifications.stalled.pipe(Stream.runHead, Effect.map(Option.getOrNull));
            // Reading fails five times in its first 15 seconds: the 17:01 watch alarms.
            yield* TestClock.adjust("1 minute");
            assert.lengthOf(server.pushes, 1);
            // Reading works again and has nothing new to read.
            failing = false;
            yield* TestClock.adjust("2 minutes");
            assert.isNull(yield* stalled());
            yield* TestClock.adjust("6 hours");
            assert.lengthOf(server.pushes, 1);
          }),
        );
      }),
    ),
  );

  it.effect(
    "keeps watching while an alarm waits for APNs, and clears when reading catches up",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          const release = yield* Deferred.make<void>();
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w, {
                threads: gatedReturns(w, new Map([["r", release]])),
                // APNs never answers the alarm.
                deliver: (_token, push) => (push.kind === "alarm" ? Effect.never : "accepted"),
              });
              const stalled = () =>
                server.notifications.stalled.pipe(Stream.runHead, Effect.map(Option.getOrNull));
              yield* emit(w, yield* world.message("t", "r"));
              yield* emit(w, yield* world.run("t", "r", "running"));
              yield* emit(w, yield* world.run("t", "r", "completed"));
              yield* TestClock.adjust("11 minutes");
              assert.deepEqual(yield* stalled(), { since: iso(local(17, 1)) });
              yield* Deferred.succeed(release, undefined);
              yield* server.settle;
              yield* TestClock.adjust("1 minute");
              assert.isNull(yield* stalled());
            }),
          );
        }),
      ),
  );

  it.effect("a deploy sends nothing for what was already there, then alerts what is new", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        yield* emit(w, world.thread("done"));
        yield* emit(w, yield* world.message("done", "old"));
        yield* emit(w, yield* world.run("done", "old", "running"));
        const oldEnd = yield* world.run("done", "old", "completed");
        yield* emit(w, oldEnd);
        yield* emit(w, yield* asks(w, "t", [{ run: "old" }]));
        const oldRequest = yield* world.request("t", "q");
        yield* emit(w, oldRequest);
        yield* TestClock.adjust("1 minute");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            // Live updates repeat a run's end, an open ask and a pending request from before.
            yield* server.emit(oldEnd);
            const thread = w.projections.get(ThreadId.make("t"))!.thread;
            yield* server.emit({ type: "thread.visited", threadId: thread.id, payload: thread });
            yield* server.emit(oldRequest);
            yield* server.emit(yield* world.request("t", "q2"));
            assert.deepEqual(server.pushes, [
              "Thread t: Input: T3 Code\n+1 more waits in this thread",
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("a restart between recording an alert and sending it sends it once", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const sending = yield* Deferred.make<void>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* makeServer(w, {
              // The process stops while APNs has the request.
              deliver: () =>
                Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never)),
            });
            yield* emit(w, yield* world.request("t", "q"));
            yield* Deferred.await(sending);
          }),
        );
        const next = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            yield* server.minutes(1);
            return server.pushes;
          }),
        );
        assert.deepEqual(next, ["Thread t: Input: T3 Code"]);
      }),
    ),
  );

  it.effect(
    "a restart before the cursor moved reads the events again and records nothing twice",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          const first = yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              yield* userRunEnds(server, "t", "r");
              yield* server.emit(yield* world.request("t", "q"));
              return server.pushes;
            }),
          );
          assert.deepEqual(first, ["Thread t: Done: T3 Code", "Thread t: Input: T3 Code"]);
          // The process stopped after recording but before its cursor reached these events.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE needs_you_cursor SET sequence = 1`;
          const again = yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              yield* server.minutes(1);
              return server.pushes;
            }),
          );
          assert.deepEqual(again, []);
          // The command id makes the second return a no-op.
          assert.deepEqual(w.returned, ["r", "r"]);
        }),
      ),
  );

  it.effect(
    "reminds each need once an hour in, after a restart past the hour, a snooze or a wake",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(10));
          const w = yield* makeWorld;
          for (const id of ["asked", "snoozed", "woken", "late"]) {
            yield* emit(w, world.thread(id));
          }
          const snooze = (id: string, overrides: Partial<OrchestrationV2AppThread>) =>
            ({
              type: "thread.snoozed",
              threadId: ThreadId.make(id),
              payload: { ...w.projections.get(ThreadId.make(id))!.thread, ...overrides },
            }) as const;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              yield* server.emit(yield* asks(w, "asked", [{ run: "a" }]));
              yield* server.emit(yield* world.request("snoozed", "q"));
              yield* server.emit(yield* world.request("woken", "q2"));
              yield* server.emit(yield* world.request("late", "q3"));
              yield* server.emit(
                snooze("snoozed", { snoozedAt: utc(local(10)), snoozedUntil: utc(local(12)) }),
              );
              // Woken by hand at 11:00, so it reminds an hour after the wake, not at once.
              yield* server.emit(
                snooze("woken", {
                  snoozedAt: null,
                  snoozedUntil: null,
                  lastSnoozeWakeAt: utc(local(11)),
                }),
              );
            }),
          );
          // The server was down past the hour: the ask reminds once it is back.
          yield* TestClock.setTime(local(11, 30));
          const reminders = yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              // Snoozed right as its reminder comes due, before the service reads the event.
              const late = w.projections.get(ThreadId.make("late"))!;
              w.projections.set(ThreadId.make("late"), {
                ...late,
                thread: {
                  ...late.thread,
                  snoozedAt: utc(local(11, 30)),
                  snoozedUntil: utc(local(12, 30)),
                },
              });
              yield* server.minutes(1);
              const back = [...server.pushes];
              yield* server.minutes(88);
              const beforeSnoozeEnds = [...server.pushes];
              yield* server.minutes(2);
              yield* server.minutes(60);
              return { back, beforeSnoozeEnds, after: server.pushes };
            }),
          );
          assert.deepEqual(reminders.back, ["Thread asked: Still waiting: Pick a?"]);
          assert.deepEqual(reminders.beforeSnoozeEnds, [
            "Thread asked: Still waiting: Pick a?",
            "Thread woken: Still waiting: Question",
          ]);
          assert.deepEqual(reminders.after, [
            ...reminders.beforeSnoozeEnds,
            "Thread snoozed: Still waiting: Question",
            "Thread late: Still waiting: Question",
          ]);
        }),
      ),
  );

  it.effect(
    "an ask whose queued answer the user cancelled reminds an hour after it opened again",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          for (const id of ["t", "u", "v"]) yield* emit(w, world.thread(id));
          const raisedAt = iso(local(17));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              yield* server.emit(yield* asks(w, "t", [{ run: "r", raisedAt }]));
              yield* server.emit(yield* asks(w, "u", [{ run: "s", raisedAt }]));
              yield* TestClock.adjust("5 minutes");
              yield* server.emit(yield* asks(w, "t", [{ run: "r", raisedAt, status: "answered" }]));
              yield* TestClock.adjust("5 minutes");
              yield* server.emit(yield* asks(w, "t", [{ run: "r", raisedAt }]));
              assert.deepEqual(server.pushes, ["Thread t: Pick r?", "Thread u: Pick s?"]);
            }),
          );
          // While the server is down, "v" raises an ask at 17:10, and its answer and cancellation
          // come at 17:11. In "u" the answer and its cancellation come at 17:12. The next start
          // reads each in one batch.
          const raisedWhileDown = iso(local(17, 10));
          yield* emit(w, yield* asks(w, "v", [{ run: "x", raisedAt: raisedWhileDown }]));
          yield* TestClock.adjust("1 minute");
          yield* emit(
            w,
            yield* asks(w, "v", [{ run: "x", raisedAt: raisedWhileDown, status: "answered" }]),
          );
          yield* emit(w, yield* asks(w, "v", [{ run: "x", raisedAt: raisedWhileDown }]));
          yield* TestClock.adjust("1 minute");
          yield* emit(w, yield* asks(w, "u", [{ run: "s", raisedAt, status: "answered" }]));
          yield* emit(w, yield* asks(w, "u", [{ run: "s", raisedAt }]));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              yield* server.minutes(57);
              const alerted = ["Thread v: Pick x?"];
              assert.deepEqual(server.pushes, alerted);
              yield* server.minutes(1);
              assert.deepEqual(server.pushes, [...alerted, "Thread t: Still waiting: Pick r?"]);
              yield* server.minutes(1);
              assert.deepEqual(server.pushes, [
                ...alerted,
                "Thread t: Still waiting: Pick r?",
                "Thread v: Still waiting: Pick x?",
              ]);
              yield* server.minutes(1);
              assert.deepEqual(server.pushes, [
                ...alerted,
                "Thread t: Still waiting: Pick r?",
                "Thread v: Still waiting: Pick x?",
                "Thread u: Still waiting: Pick s?",
              ]);
            }),
          );
        }),
      ),
  );

  it.effect(
    "reminds a need snoozed past the 30-day pruning an hour after the snooze ends, and one that reminded never again",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(10));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          yield* emit(w, world.thread("u"));
          const day = 24 * 60 * 60_000;
          const snooze = (id: string) =>
            Effect.map(DateTime.now, (now) => ({
              type: "thread.snoozed" as const,
              threadId: ThreadId.make(id),
              payload: {
                ...w.projections.get(ThreadId.make(id))!.thread,
                snoozedAt: now,
                snoozedUntil: utc(local(9) + 45 * day),
              },
            }));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              yield* server.emit(yield* world.request("t", "q"));
              yield* server.emit(yield* snooze("t"));
              // "u" reminds once before it is snoozed too.
              yield* server.emit(yield* world.request("u", "q2"));
              yield* server.minutes(61);
              assert.deepEqual(server.pushes.slice(-1), ["Thread u: Still waiting: Question"]);
              yield* server.emit(yield* snooze("u"));
            }),
          );
          // Past the 30 days after which the start prunes the ledger.
          yield* TestClock.setTime(local(10) + 45 * day);
          const pushes = yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w);
              yield* server.minutes(1);
              return server.pushes;
            }),
          );
          assert.deepEqual(pushes, ["Thread t: Still waiting: Question"]);
        }),
      ),
  );

  it.effect(
    "the night is silent, and one summary at its end says what still waits, also after a restart at 07:59",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(21, 30));
          const w = yield* makeWorld;
          const threads = ["evening", "settled", "open", "stopped", "morning"];
          // One from before quiet hours would sound for what it gets.
          const toOldBrowser: Array<number> = [];
          for (const id of threads) yield* emit(w, world.thread(id));
          const phone = yield* makePhone;
          const start = makeServer(w, { awareness: phone.awareness });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const running = yield* start;
              yield* running.notifications.subjectsByDay.pipe(
                Stream.runForEach(({ subjects }) =>
                  Effect.sync(() => void toOldBrowser.push(subjects.length)),
                ),
                Effect.forkScoped,
              );
              yield* running.emit(yield* asks(w, "evening", [{ run: "e" }]));
              assert.deepEqual(phone.shown.splice(0), ["21:30 Thread evening: Pick e?"]);
              yield* TestClock.setTime(local(23));
              yield* running.emit(yield* asks(w, "settled", [{ run: "s" }]));
              yield* running.emit(yield* asks(w, "open", [{ run: "o" }]));
              yield* running.emit(yield* world.request("open", "approve", "pending", "command"));
              yield* userRunEnds(running, "stopped", "r");
              yield* TestClock.setTime(local(26));
              yield* running.emit(yield* asks(w, "settled", [{ run: "s", status: "answered" }]));
              yield* TestClock.setTime(local(31, 58));
              yield* running.settle;
              assert.equal(toOldBrowser.at(-1), 1);
            }),
          );
          yield* TestClock.setTime(local(31, 59));
          yield* Effect.scoped(Effect.flatMap(start, (running) => running.minutes(3)));
          assert.deepEqual(phone.shown, [
            "08:00 2 threads need you: Thread open: Approval needed\nThread open: Pick o?\nThread evening: Pick e?",
          ]);
          assert.deepEqual(phone.badges.slice(-1), [2]);
          // Once that morning, also for a server that starts later.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const running = yield* start;
              yield* running.minutes(5);
              yield* running.emit(yield* asks(w, "morning", [{ run: "m" }]));
              yield* running.minutes(30);
            }),
          );
          assert.deepEqual(phone.shown.splice(0).slice(1), ["08:07 Thread morning: Pick m?"]);
        }),
      ),
  );

  type NightServices = Scope.Scope | SqlClient.SqlClient;
  /** A night with an approval waiting in thread `t` since 23:00, from 07:30 on. */
  const afterNight = (
    play: (server: {
      readonly w: World;
      readonly phone: Phone;
      readonly emit: (input: EventInput) => Effect.Effect<void>;
      readonly until: (hour: number, minute?: number) => Effect.Effect<void>;
      /** Stops the server and starts it again at this time. */
      readonly restartAt: (time: number) => Effect.Effect<void, never, NightServices>;
    }) => Effect.Effect<void, never, NightServices>,
  ) =>
    withDatabase(
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(21));
          const w = yield* makeWorld;
          for (const id of ["t", "u", "v"]) yield* emit(w, world.thread(id));
          const phone = yield* makePhone;
          const start = Effect.gen(function* () {
            const scope = yield* Scope.make();
            const server = yield* makeServer(w, { awareness: phone.awareness }).pipe(
              Scope.provide(scope),
            );
            return { scope, server };
          });
          let running = yield* start;
          yield* TestClock.setTime(local(23));
          yield* running.server.emit(yield* world.request("t", "approval", "pending", "command"));
          const until = (hour: number, minute = 0) =>
            Effect.gen(function* () {
              const minutes =
                (local(24 + hour, minute) - (yield* Clock.currentTimeMillis)) / 60_000;
              for (let passed = 0; passed < minutes; passed += 1) {
                yield* TestClock.adjust("1 minute");
                yield* running.server.settle;
              }
            });
          yield* TestClock.setTime(local(31, 30));
          yield* play({
            w,
            phone,
            until,
            emit: (input) => Effect.suspend(() => running.server.emit(input)),
            restartAt: (time) =>
              Effect.gen(function* () {
                yield* Scope.close(running.scope, Exit.void);
                yield* TestClock.setTime(time);
                yield* phone.restart;
                running = yield* start;
              }),
          });
        }),
      ),
    );
  const NIGHT_NEED = "1 thread needs you: Thread t: Approval needed";

  it.effect.each<readonly [string, string, Parameters<typeof afterNight>[0]]>([
    [
      "APNs is down until 11:00",
      "11:01",
      ({ phone, until }) =>
        Effect.sync(() => void (phone.apns.up = false)).pipe(
          Effect.andThen(until(11)),
          Effect.andThen(Effect.sync(() => void (phone.apns.up = true))),
        ),
    ],
    ["the server is down until 11:00", "11:00", ({ restartAt }) => restartAt(local(35))],
    [
      "APNs no longer knows the phone's token",
      "11:01",
      ({ phone, until }) =>
        phone
          .register({ token: "stale" })
          .pipe(Effect.andThen(until(11)), Effect.andThen(phone.register({ token: "new" }))),
    ],
    [
      "quiet hours are switched off at 07:40",
      "07:41",
      ({ phone, until }) =>
        until(7, 40).pipe(
          Effect.andThen(phone.register({ quietHours: { enabled: false, timeZone: LOCAL_ZONE } })),
        ),
    ],
  ])("one summary says what the night left, when %s", ([, at, play]) =>
    afterNight((night) =>
      play(night).pipe(
        Effect.andThen(night.until(11, 30)),
        Effect.andThen(
          Effect.sync(() => assert.deepEqual(night.phone.shown, [`${at} ${NIGHT_NEED}`])),
        ),
      ),
    ),
  );

  it.effect("switching quiet hours on, or changing them, at noon sums up nothing", () =>
    afterNight(({ phone, until }) =>
      Effect.gen(function* () {
        yield* until(8, 1);
        phone.shown.length = 0;
        yield* TestClock.setTime(local(36));
        yield* phone.register({ quietHours: { enabled: false, timeZone: LOCAL_ZONE } });
        yield* until(12, 5);
        yield* phone.register({ quietHours: { enabled: true, timeZone: LOCAL_ZONE } });
        yield* until(12, 10);
        assert.deepEqual(phone.shown, []);
      }),
    ),
  );

  it.effect("what was answered before the summary could go out is owed no more", () =>
    afterNight(({ phone, until, emit }) =>
      Effect.gen(function* () {
        phone.apns.up = false;
        yield* until(8, 30);
        yield* emit(yield* world.request("t", "approval", "resolved", "command"));
        phone.apns.up = true;
        yield* until(8, 40);
        assert.deepEqual(phone.shown, []);
      }),
    ),
  );

  it.effect(
    "around 08:00 a need is named once: by the summary, not by its alert or reminder too",
    () =>
      afterNight(({ phone, until, emit, restartAt }) =>
        Effect.gen(function* () {
          yield* until(7, 40);
          // It would remind at 08:40.
          yield* emit(yield* world.request("u", "early", "pending", "command"));
          // Its minute comes at 08:00:30, after the fresh need.
          yield* restartAt(local(31, 59) + 30_000);
          yield* TestClock.adjust("40 seconds");
          yield* emit(yield* world.request("v", "fresh", "pending", "command"));
          yield* until(8, 50);
          assert.deepEqual(phone.shown, [
            "08:00 3 threads need you: Thread u: Approval needed\nThread t: Approval needed\nThread v: Approval needed",
          ]);
          // Raised after the night, so it still reminds like any other.
          yield* until(9, 10);
          assert.deepEqual(phone.shown.slice(1), [
            "09:00 Thread v: Still waiting: Approval needed",
          ]);
        }),
      ),
  );

  it.effect("an old question never hides a new one in its thread, by day or after a night", () =>
    withDatabase(
      Effect.scoped(
        Effect.gen(function* () {
          const day = 24 * 60 * 60_000;
          yield* TestClock.setTime(local(13) - 8 * day);
          const w = yield* makeWorld;
          for (const id of ["t", "u"]) yield* emit(w, world.thread(id));
          const phone = yield* makePhone;
          const server = yield* makeServer(w, { awareness: phone.awareness });
          const old = { run: "old", raisedAt: iso(local(13) - 8 * day) };
          const evening = { run: "evening", raisedAt: iso(local(21)) };
          const night = { run: "night", raisedAt: iso(local(23)) };
          yield* server.emit(yield* asks(w, "t", [old]));
          yield* TestClock.setTime(local(20));
          yield* server.minutes(1);
          phone.shown.length = 0;
          yield* TestClock.setTime(local(21));
          yield* server.emit(yield* asks(w, "t", [old, evening]));
          assert.deepEqual(phone.shown.splice(0), ["21:00 Thread t: Pick evening?"]);
          // "u" waits on another question of the same age, alone.
          yield* server.emit(yield* asks(w, "u", [old]));
          yield* TestClock.setTime(local(23));
          yield* server.emit(yield* asks(w, "t", [old, evening, night]));
          yield* TestClock.setTime(local(31, 59));
          yield* server.minutes(5);
          assert.deepEqual(phone.shown, [
            "08:00 1 thread needs you: Thread t: Pick night?\nThread t: Pick evening?",
          ]);
        }),
      ),
    ),
  );

  it.effect("a question whose text changed alerts and reminds anew, whatever its age", () =>
    withDatabase(
      Effect.scoped(
        Effect.gen(function* () {
          const asked = local(13) - 8 * 24 * 60 * 60_000;
          yield* TestClock.setTime(asked);
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          const phone = yield* makePhone;
          const start = makeServer(w, { awareness: phone.awareness });
          const ask = (text: string, at: number) =>
            Effect.gen(function* () {
              yield* emit(w, yield* asks(w, "t", [{ run: "q", text, raisedAt: iso(at) }]));
            });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* start;
              yield* ask("Deploy to staging?", asked);
              yield* server.minutes(61);
            }),
          );
          assert.equal(phone.shown.splice(0).length, 2);
          yield* TestClock.setTime(local(13));
          const server = yield* start;
          const changeAt = (text: string, at: number) =>
            Effect.gen(function* () {
              yield* TestClock.setTime(at);
              yield* ask(text, at);
              yield* server.settle;
            });
          // The same question again is no news.
          yield* ask("Deploy to staging?", asked);
          yield* server.settle;
          yield* changeAt("Deploy to production?", local(13, 1));
          yield* server.minutes(61);
          // In the night it waits for the summary, and what a summary told alerts once it changed.
          yield* changeAt("Deploy to both?", local(23));
          yield* TestClock.setTime(local(31, 59));
          yield* server.minutes(1);
          yield* changeAt("Deploy to none?", local(32, 10));
          assert.deepEqual(phone.shown, [
            "13:01 Thread t: Deploy to production?",
            "14:01 Thread t: Still waiting: Deploy to production?",
            "08:00 1 thread needs you: Thread t: Deploy to both?",
            "08:10 Thread t: Deploy to none?",
          ]);
        }),
      ),
    ),
  );

  it.effect("an attempt under way when its question changed settles nothing of the new one", () =>
    withDatabase(
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(13));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          const sending = yield* Deferred.make<void>();
          const answer = yield* Deferred.make<"accepted">();
          const server = yield* makeServer(w, {
            deliver: () =>
              Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(answer))),
          });
          yield* emit(w, yield* asks(w, "t", [{ run: "q", text: "Staging?" }]));
          yield* Deferred.await(sending);
          yield* TestClock.setTime(local(13, 1));
          yield* emit(w, yield* asks(w, "t", [{ run: "q", text: "Production?" }]));
          yield* server.recorded;
          yield* Deferred.succeed(answer, "accepted");
          yield* server.settle;
          assert.deepEqual(server.pushes, ["Thread t: Staging?", "Thread t: Production?"]);
        }),
      ),
    ),
  );

  it.effect(
    "what APNs accepted counts as told while the disk is full, and a restart keeps it",
    () =>
      afterNight(({ phone, until, emit, restartAt }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const fill = (full: boolean) =>
            sql
              .unsafe(`PRAGMA query_only = ${full ? "ON" : "OFF"}`)
              .pipe(Effect.andThen(Effect.sync(() => void (phone.disk.full = full))), Effect.orDie);
          yield* until(7, 58);
          yield* fill(true);
          yield* until(8, 6);
          assert.deepEqual(phone.shown.splice(0), [`08:00 ${NIGHT_NEED}`]);
          yield* fill(false);
          phone.apns.up = false;
          yield* emit(yield* world.request("u", "day", "pending", "command"));
          yield* fill(true);
          phone.apns.up = true;
          yield* until(8, 12);
          assert.deepEqual(phone.shown.splice(0), ["08:07 Thread u: Approval: T3 Code"]);
          yield* fill(false);
          yield* until(8, 13);
          yield* restartAt(local(32, 14));
          yield* until(8, 20);
          assert.deepEqual(phone.shown, []);
        }),
      ),
  );

  it.effect("by day a need stays owed past ten minutes, also to a new push token", () =>
    withDatabase(
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(13));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          const phone = yield* makePhone;
          const server = yield* makeServer(w, { awareness: phone.awareness });
          phone.apns.up = false;
          yield* server.emit(yield* asks(w, "t", [{ run: "a" }]));
          for (let minute = 0; minute < 20; minute += 1) yield* server.minutes(1);
          yield* phone.register({ token: "stale" });
          phone.apns.up = true;
          yield* server.minutes(1);
          yield* server.minutes(1);
          assert.deepEqual(phone.shown, []);
          yield* phone.register({ token: "new" });
          yield* server.minutes(1);
          yield* server.minutes(1);
          assert.deepEqual(phone.shown, ["13:23 Thread t: Pick a?"]);
        }),
      ),
    ),
  );

  it.effect(
    "a replaced alert does not come back when the newer one ends, and one never sent goes out",
    () =>
      withDatabase(
        Effect.scoped(
          Effect.gen(function* () {
            yield* TestClock.setTime(local(13));
            const w = yield* makeWorld;
            for (const id of ["heard", "burst"]) yield* emit(w, world.thread(id));
            const phone = yield* makePhone;
            const server = yield* makeServer(w, { awareness: phone.awareness });
            const at = { raisedAt: iso(local(13)) };
            const ended = { ...at, status: "withdrawn", resolvedAt: iso(local(13, 11)) } as const;
            yield* server.emit(yield* asks(w, "heard", [{ run: "a", ...at }]));
            yield* server.emit(
              yield* asks(w, "heard", [
                { run: "a", ...at },
                { run: "b", ...at },
              ]),
            );
            yield* server.emit(
              yield* asks(w, "burst", [
                { run: "c", ...at },
                { run: "d", ...at },
              ]),
            );
            for (let minute = 0; minute < 11; minute += 1) yield* server.minutes(1);
            yield* server.emit(
              yield* asks(w, "heard", [
                { run: "a", ...at },
                { run: "b", ...ended },
              ]),
            );
            yield* server.emit(
              yield* asks(w, "burst", [
                { run: "c", ...at },
                { run: "d", ...ended },
              ]),
            );
            assert.deepEqual(phone.shown, [
              "13:00 Thread heard: Pick a?",
              "13:00 Thread heard: Pick b?\n+1 more waits in this thread",
              "13:00 Thread burst: Pick d?\n+1 more waits in this thread",
              "13:11 Thread burst: Pick c?",
            ]);
          }),
        ),
      ),
  );

  it.effect("the count goes out before the alerts that carry it, and never waits on APNs", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("a"));
        yield* emit(w, world.thread("b"));
        const sending = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              deliver: (_token, push) =>
                push.title === "Thread a"
                  ? Deferred.succeed(sending, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.as("accepted" as const),
                    )
                  : "accepted",
            });
            yield* emit(w, yield* world.request("a", "q1"));
            yield* Deferred.await(sending);
            // APNs hangs on the first alert; the next event is still recorded and counted.
            yield* emit(w, yield* world.request("b", "q2"));
            yield* server.recorded;
            assert.deepEqual(server.log.slice(-2), ["count 1", "count 2"]);
            yield* Deferred.succeed(release, undefined);
            yield* server.settle;
            assert.deepEqual(server.log.slice(-4), [
              "count 1",
              "count 2",
              "Thread a: Input: T3 Code",
              "Thread b: Input: T3 Code",
            ]);
          }),
        );
      }),
    ),
  );

  const moveOf = (state: "moving" | "moved" | "arrived", moveId = "move-1", at = local(17, 2)) => ({
    state,
    moveId,
    environmentId: EnvironmentId.make(state === "arrived" ? "srv-2" : "tower"),
    label: state === "arrived" ? "srv-2" : "tower",
    at: iso(at),
  });
  const moveUpdated = (w: World, move: ReturnType<typeof moveOf>) => ({
    type: "thread.move-updated" as const,
    threadId: ThreadId.make("t"),
    payload: { ...w.projections.get(ThreadId.make("t"))!.thread, move },
  });

  it.effect("the host a thread moves away from stops alerting and counting its asks", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            yield* server.emit(yield* asks(w, "t", [{ run: "r" }]));
            yield* TestClock.setTime(local(17, 2));
            const current = w.projections.get(ThreadId.make("t"))!.thread;
            yield* server.emit({
              type: "thread.move-updated",
              threadId: ThreadId.make("t"),
              payload: { ...current, move: moveOf("moved") },
            });
            // Past the hour: the host it moved to reminds, this one does not.
            yield* server.minutes(70);
            assert.deepEqual(server.pushes, ["Thread t: Pick r?"]);
            assert.equal(server.log.at(-1), "count 0");
          }),
        );
      }),
    ),
  );

  it.effect("a thread that moves back alerts its ask again, quietly and in the same place", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const collapseKeys: Array<string> = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              deliver: (_token, push) => {
                collapseKeys.push(push.collapseKey);
                return "accepted";
              },
            });
            yield* server.emit(yield* asks(w, "t", [{ run: "r" }]));
            yield* TestClock.setTime(local(17, 2));
            yield* server.emit(moveUpdated(w, moveOf("moved")));
            yield* TestClock.setTime(local(17, 10));
            yield* server.emit(moveUpdated(w, moveOf("arrived", "move-2", local(17, 10))));
            // Later changes on the same arrival alert nothing more.
            yield* TestClock.setTime(local(17, 11));
            yield* server.emit(moveUpdated(w, moveOf("arrived", "move-2", local(17, 10))));
            assert.deepEqual(server.pushes, ["Thread t: Pick r?", "Thread t: Pick r? (silent)"]);
            assert.equal(new Set(collapseKeys).size, 1);
          }),
        );
      }),
    ),
  );

  it.effect("a thread back here alerts quietly also once it starts to leave again", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        yield* emit(w, world.thread("b"));
        const sending = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              deliver: (_token, push) =>
                push.title === "Thread b"
                  ? Deferred.succeed(sending, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.as("accepted" as const),
                    )
                  : "accepted",
            });
            yield* server.emit(yield* asks(w, "t", [{ run: "r" }]));
            yield* TestClock.setTime(local(17, 2));
            yield* server.emit(moveUpdated(w, moveOf("moved")));
            // Another alert holds the way out while t comes back and starts its next move.
            yield* TestClock.setTime(local(17, 10));
            yield* emit(w, yield* world.request("b", "q"));
            yield* Deferred.await(sending);
            yield* emit(w, moveUpdated(w, moveOf("arrived", "move-2", local(17, 10))));
            yield* server.recorded;
            yield* emit(w, moveUpdated(w, moveOf("moving", "move-3", local(17, 11))));
            yield* server.recorded;
            yield* Deferred.succeed(release, undefined);
            yield* server.settle;
            assert.deepEqual(server.pushes, [
              "Thread t: Pick r?",
              "Thread b: Input: T3 Code",
              "Thread t: Pick r? (silent)",
            ]);
          }),
        );
      }),
    ),
  );

  it.effect(
    "an APNs answer from before its thread left and came back leaves the return's alert",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(17));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("t"));
          const sending = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let held = false;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* makeServer(w, {
                deliver: () => {
                  if (held) return "accepted";
                  held = true;
                  return Deferred.succeed(sending, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as("accepted" as const),
                  );
                },
              });
              yield* emit(w, yield* asks(w, "t", [{ run: "r" }]));
              yield* Deferred.await(sending);
              // APNs has not answered the first alert when the thread leaves and comes back.
              yield* TestClock.setTime(local(17, 2));
              yield* emit(w, moveUpdated(w, moveOf("moved")));
              yield* server.recorded;
              yield* TestClock.setTime(local(17, 10));
              yield* emit(w, moveUpdated(w, moveOf("arrived", "move-2", local(17, 10))));
              yield* server.recorded;
              yield* Deferred.succeed(release, undefined);
              yield* server.settle;
              assert.deepEqual(server.pushes, ["Thread t: Pick r?", "Thread t: Pick r? (silent)"]);
            }),
          );
        }),
      ),
  );

  it.effect("a delivery picked before its thread left and came back goes out once", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const picked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let held = false;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              ledger: (ledger) => ({
                ...ledger,
                // The first alert waits for the publication lock, as behind a badge push.
                openDelivery: (key) => {
                  if (held) return ledger.openDelivery(key);
                  held = true;
                  return Deferred.succeed(picked, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(ledger.openDelivery(key)),
                  );
                },
              }),
            });
            yield* emit(w, yield* asks(w, "t", [{ run: "r" }]));
            yield* Deferred.await(picked);
            yield* TestClock.setTime(local(17, 2));
            yield* emit(w, moveUpdated(w, moveOf("moved")));
            yield* server.recorded;
            yield* TestClock.setTime(local(17, 10));
            yield* emit(w, moveUpdated(w, moveOf("arrived", "move-2", local(17, 10))));
            yield* server.recorded;
            yield* Deferred.succeed(release, undefined);
            yield* server.settle;
            assert.deepEqual(server.pushes, ["Thread t: Pick r? (silent)"]);
          }),
        );
      }),
    ),
  );

  it.effect("the host a thread arrives at alerts its earlier asks without a second sound", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(16, 59));
        const w = yield* makeWorld;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            yield* TestClock.setTime(local(17, 3));
            yield* server.emit(
              world.thread("t", {
                move: moveOf("arrived"),
                asks: [
                  {
                    id: ThreadAskId.make("turn_end:r"),
                    source: { type: "turn_end", runId: RunId.make("r") },
                    text: "Pick r?",
                    raisedAt: iso(local(17)),
                    status: "open",
                  },
                ],
              }),
            );
            yield* TestClock.setTime(local(17, 5));
            yield* server.emit(yield* asks(w, "t", [{ run: "r2" }]));
            assert.deepEqual(server.pushes, ["Thread t: Pick r? (silent)", "Thread t: Pick r2?"]);
          }),
        );
      }),
    ),
  );

  it.effect("a thread that arrives here alerts quietly also once it starts to leave again", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("b"));
        const sending = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              deliver: (_token, push) =>
                push.title === "Thread b"
                  ? Deferred.succeed(sending, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.as("accepted" as const),
                    )
                  : "accepted",
            });
            // Another alert holds the way out while t arrives and starts its next move.
            yield* TestClock.setTime(local(17, 3));
            yield* emit(w, yield* world.request("b", "q"));
            yield* Deferred.await(sending);
            yield* emit(
              w,
              world.thread("t", {
                move: moveOf("arrived"),
                asks: [
                  {
                    id: ThreadAskId.make("turn_end:r"),
                    source: { type: "turn_end", runId: RunId.make("r") },
                    text: "Pick r?",
                    raisedAt: iso(local(17)),
                    status: "open",
                  },
                ],
              }),
            );
            yield* server.recorded;
            yield* emit(w, moveUpdated(w, moveOf("moving", "move-2", local(17, 4))));
            yield* server.recorded;
            yield* Deferred.succeed(release, undefined);
            yield* server.settle;
            assert.deepEqual(server.pushes, [
              "Thread b: Input: T3 Code",
              "Thread t: Pick r? (silent)",
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("an ask its thread brought along stays quiet when APNs failed the first try", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(16, 59));
        const w = yield* makeWorld;
        let tries = 0;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              deliver: () => (tries++ === 0 ? "failed" : "accepted"),
            });
            yield* TestClock.setTime(local(17, 3));
            yield* server.emit(
              world.thread("t", {
                move: moveOf("arrived"),
                asks: [
                  {
                    id: ThreadAskId.make("turn_end:r"),
                    source: { type: "turn_end", runId: RunId.make("r") },
                    text: "Pick r?",
                    raisedAt: iso(local(17)),
                    status: "open",
                  },
                ],
              }),
            );
            yield* server.minutes(2);
            assert.equal(tries, 2);
            assert.deepEqual(server.pushes, ["Thread t: Pick r? (silent)"]);
          }),
        );
      }),
    ),
  );

  it.effect("a host that started after an ask alerts it quietly once its thread arrives", () =>
    withDatabase(
      Effect.gen(function* () {
        // The ask is older than this host's first start and than the alert window.
        yield* TestClock.setTime(local(17, 1));
        const w = yield* makeWorld;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            yield* TestClock.setTime(local(17, 3));
            yield* server.emit(
              world.thread("t", {
                move: moveOf("arrived"),
                asks: [
                  {
                    id: ThreadAskId.make("turn_end:r"),
                    source: { type: "turn_end", runId: RunId.make("r") },
                    text: "Pick r?",
                    raisedAt: iso(local(15)),
                    status: "open",
                  },
                ],
              }),
            );
            assert.deepEqual(server.pushes, ["Thread t: Pick r? (silent)"]);
          }),
        );
      }),
    ),
  );

  it.effect("visiting, archiving and unarchiving a thread alerts nothing again", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            yield* server.emit(yield* asks(w, "t", [{ run: "r" }]));
            const before = yield* server.subjects;
            // A visit's payload is its read state, not the thread.
            yield* server.emit({
              type: "thread.visit-recorded",
              threadId: ThreadId.make("t"),
              payload: { lastVisitedAt: utc(local(17)) },
            });
            const thread = w.projections.get(ThreadId.make("t"))!.thread;
            yield* server.emit({
              type: "thread.archived",
              threadId: thread.id,
              payload: { ...thread, archivedAt: utc(local(17)) },
            });
            yield* server.emit({ type: "thread.unarchived", threadId: thread.id, payload: thread });
            yield* server.minutes(1);
            assert.deepEqual(server.pushes, ["Thread t: Pick r?"]);
            assert.deepEqual(yield* server.subjects, before);
          }),
        );
      }),
    ),
  );

  it.effect("settling a thread ends its open ask for clients", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            yield* server.emit(yield* asks(w, "t", [{ run: "r" }]));
            // Settling dismisses the ask in the thread it settles, with no asks event.
            const dismissed = (yield* asks(w, "t", [{ run: "r", status: "dismissed" }])).payload;
            yield* server.emit({
              type: "thread.settled",
              threadId: ThreadId.make("t"),
              payload: { ...dismissed, settledOverride: "settled", settledAt: yield* DateTime.now },
            });
            assert.deepEqual(
              (yield* server.subjects).map(({ id, resolved }) => ({ id, resolved })),
              [{ id: "ask:turn_end:r", resolved: true }],
            );
          }),
        );
      }),
    ),
  );

  it.effect("events that record nothing look for no delivery", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        let lookups = 0;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              ledger: (ledger) => ({
                ...ledger,
                nextDelivery: (...query) =>
                  Effect.suspend(() => {
                    lookups += 1;
                    return ledger.nextDelivery(...query);
                  }),
              }),
            });
            yield* server.emit(yield* world.request("t", "q"));
            assert.lengthOf(server.pushes, 1);
            const before = lookups;
            // A running agent's events: a message and its run, which no need reads.
            yield* server.emit(yield* world.message("t", "r"));
            yield* server.emit(yield* world.run("t", "r", "running"));
            assert.equal(lookups, before);
          }),
        );
      }),
    ),
  );

  it.effect("a failed read of the subjects is retried, never sent to clients as none", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        let failures = 0;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w, {
              ledger: (ledger) => ({
                ...ledger,
                recent: (since) =>
                  failures-- > 0
                    ? Effect.fail(
                        new SqlError.SqlError({
                          reason: new SqlError.LockTimeoutError({ cause: null }),
                        }),
                      )
                    : ledger.recent(since),
              }),
            });
            yield* server.emit(yield* world.request("t", "q"));
            failures = 1;
            const first = yield* Effect.forkChild(server.subjects);
            yield* TestClock.adjust("1 second");
            assert.deepEqual(
              (yield* Fiber.join(first)).map((subject) => subject.id),
              ["request:q"],
            );
          }),
        );
      }),
    ),
  );

  it.effect("subject versions keep growing after old subjects are pruned", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(17));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const before = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            yield* server.emit(yield* world.request("t", "q"));
            yield* server.emit(yield* world.request("t", "q", "resolved"));
            return yield* server.subjects;
          }),
        );
        // A month later the next start prunes that ended subject; browsers still hold its version.
        yield* TestClock.adjust("31 days");
        const after = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* makeServer(w);
            yield* server.emit(yield* world.request("t", "q2"));
            return yield* server.subjects;
          }),
        );
        assert.deepEqual(
          before.map(({ id, version }) => ({ id, version })),
          [{ id: "request:q", version: 2 }],
        );
        assert.deepEqual(
          after.map(({ id, version }) => ({ id, version })),
          [{ id: "request:q2", version: 3 }],
        );
      }),
    ),
  );
});

it.effect("counts both pending runtime requests in one thread after quiet hours", () =>
  withDatabase(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(6, 15));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const phone = yield* makePhone;
        const server = yield* makeServer(w, { awareness: phone.awareness });
        yield* server.emit(yield* world.request("t", "question"));
        yield* server.minutes(1);
        yield* server.emit(yield* world.request("t", "approve", "pending", "command"));
        yield* server.minutes(103);
        assert.deepEqual(phone.shown, []);
        yield* server.minutes(2);
        yield* server.emit(yield* world.request("t", "approve", "resolved", "command"));
        yield* TestClock.setTime(local(21, 59));
        yield* server.settle;
        assert.equal(shellOf(w, ThreadId.make("t"))?.pendingRuntimeRequest?.id, "question");
        assert.deepEqual(phone.shown, [
          "08:00 1 thread needs you: Thread t: Approval needed\nThread t: Question",
        ]);
      }),
    ),
  ),
);

it.effect(
  "a night that brought nothing new ends in silence, and the next summary counts the old",
  () =>
    withDatabase(
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(12));
          const w = yield* makeWorld;
          yield* emit(w, world.thread("old"));
          yield* emit(w, world.thread("new"));
          const phone = yield* makePhone;
          const server = yield* makeServer(w, { awareness: phone.awareness });
          yield* server.emit(yield* asks(w, "old", [{ run: "a" }]));
          yield* server.minutes(61);
          assert.deepEqual(phone.shown.splice(0), [
            "12:00 Thread old: Pick a?",
            "13:00 Thread old: Still waiting: Pick a?",
          ]);
          yield* TestClock.setTime(local(31, 59));
          yield* server.minutes(5);
          assert.deepEqual(phone.shown, []);
          yield* TestClock.setTime(local(50));
          yield* server.emit(yield* asks(w, "new", [{ run: "b" }]));
          yield* TestClock.setTime(local(55, 59));
          yield* server.minutes(5);
          assert.deepEqual(phone.shown, [
            "08:00 2 threads need you: Thread new: Pick b?\nThread old: Pick a?",
          ]);
        }),
      ),
    ),
);

it.effect("an alert from the day that APNs took only after 22:00 goes out in the morning", () =>
  withDatabase(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(20));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const phone = yield* makePhone;
        const server = yield* makeServer(w, { awareness: phone.awareness });
        phone.apns.up = false;
        yield* server.emit(yield* asks(w, "t", [{ run: "a" }]));
        yield* TestClock.setTime(local(22, 1));
        yield* server.settle;
        phone.apns.up = true;
        yield* server.minutes(5);
        assert.deepEqual(phone.shown, []);
        yield* TestClock.setTime(local(31, 59));
        yield* server.minutes(3);
        assert.deepEqual(phone.shown, ["08:00 Thread t: Pick a?"]);
      }),
    ),
  ),
);

it.effect("a guest's message from the night brings the summary beside one from the day", () =>
  withDatabase(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(local(15));
        const w = yield* makeWorld;
        yield* emit(w, world.thread("t"));
        const phone = yield* makePhone;
        const server = yield* makeServer(w, { awareness: phone.awareness });
        const guestsWrote = (...hours: ReadonlyArray<number>) =>
          server.emit({
            type: "thread.guest-share-updated",
            threadId: ThreadId.make("t"),
            payload: {
              ...w.projections.get(ThreadId.make("t"))!.thread,
              guestShare: {
                id: GuestShareId.make("share"),
                host: "t3.example",
                guestName: "Ana",
                createdAt: iso(local(12)),
                expiresAt: iso(local(48)),
                messages: hours.map((hour) => ({
                  id: GuestMessageId.make(`at-${hour}`),
                  text: "Ship it?",
                  status: "pending" as const,
                  submittedAt: iso(local(hour)),
                })),
              },
            },
          });
        yield* guestsWrote(15);
        yield* server.minutes(61);
        assert.equal(phone.shown.splice(0).length, 2);
        yield* TestClock.setTime(local(23));
        yield* guestsWrote(15, 23);
        yield* TestClock.setTime(local(31, 59));
        yield* server.minutes(3);
        assert.deepEqual(phone.shown, [
          "08:00 1 thread needs you: Thread t: Guest message\nThread t: Guest message",
        ]);
      }),
    ),
  ),
);

it.effect(
  "a need from the night read after its summary still alerts when APNs is down all day",
  () =>
    withDatabase(
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(local(23));
          const w = yield* makeWorld;
          for (const id of ["first", "late"]) yield* emit(w, world.thread(id));
          const phone = yield* makePhone;
          const server = yield* makeServer(w, { awareness: phone.awareness });
          yield* server.emit(yield* asks(w, "first", [{ run: "a" }]));
          yield* TestClock.setTime(local(31, 59));
          yield* server.minutes(2);
          assert.deepEqual(phone.shown.splice(0), [
            "08:00 1 thread needs you: Thread first: Pick a?",
          ]);
          phone.apns.up = false;
          yield* server.emit(yield* asks(w, "late", [{ run: "b", raisedAt: iso(local(31, 59)) }]));
          yield* TestClock.setTime(local(46, 1));
          yield* server.minutes(2);
          phone.apns.up = true;
          yield* TestClock.setTime(local(55, 59));
          yield* server.minutes(3);
          assert.deepEqual(phone.shown, ["08:00 Thread late: Pick b?"]);
        }),
      ),
    ),
);
