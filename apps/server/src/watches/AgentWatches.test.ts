import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationService from "../orchestration-v2/ProviderContinuationService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentWatches from "./AgentWatches.ts";
import * as WaitWatchdog from "./WaitWatchdog.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const selection = { instanceId, model: "gpt-5.4" } satisfies ModelSelection;
const projectId = ProjectId.make("project:agent-watches");
const watcherId = ThreadId.make("thread:watcher");
const targetId = ThreadId.make("thread:target");

/** Completes every turn, except that a gated thread's turns wait for their gate. */
function makeAdapter(
  gates: Map<ThreadId, Deferred.Deferred<void>>,
): ProviderAdapter.ProviderAdapter["Service"] {
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (session) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = yield* DateTime.now;
        const publish = (batch: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
          PubSub.publishAll(events, batch);
        const unused = () => Effect.die("unused in watch tests");
        return {
          instanceId,
          driver,
          providerSessionId: session.providerSessionId,
          providerSession: {
            id: session.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: session.runtimePolicy.cwd ?? process.cwd(),
            model: session.modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromPubSub(events),
          ensureThread: (thread) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${thread.threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: session.providerSessionId,
              appThreadId: thread.threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `native:${thread.threadId}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            } satisfies OrchestrationV2ProviderThread),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              const at = yield* DateTime.now;
              const gate = gates.get(turn.threadId);
              const providerTurn = {
                id: ProviderTurnId.make(`provider-turn:${turn.threadId}:${turn.runOrdinal}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native-turn:${turn.threadId}:${turn.runOrdinal}`,
                  strength: "strong" as const,
                },
                ordinal: turn.providerTurnOrdinal,
                startedAt: at,
              };
              yield* publish([
                {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: { ...providerTurn, status: "running", completedAt: null },
                },
              ]);
              if (gate !== undefined) yield* Deferred.await(gate);
              yield* publish([
                {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: { ...providerTurn, status: "completed", completedAt: at },
                },
                {
                  type: "turn_item.updated",
                  driver,
                  turnItem: {
                    id: TurnItemId.make(`turn-item:${turn.threadId}:${turn.runOrdinal}`),
                    threadId: turn.threadId,
                    runId: turn.runId,
                    nodeId: turn.rootNodeId,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: providerTurn.id,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turn.runOrdinal * 100 + 1,
                    status: "completed",
                    title: null,
                    startedAt: at,
                    completedAt: at,
                    updatedAt: at,
                    type: "assistant_message",
                    messageId: MessageId.make(`message:${turn.threadId}:${turn.runOrdinal}:reply`),
                    text: "Done.",
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: providerTurn.id,
                  runOrdinal: turn.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ]);
            }),
          steerTurn: () => Effect.void,
          // A gated turn ends when stopped, like a provider that honors Stop.
          interruptTurn: ({ providerThread }) => {
            const gate =
              providerThread.appThreadId === null
                ? undefined
                : gates.get(providerThread.appThreadId);
            return gate === undefined ? Effect.void : Deferred.succeed(gate, undefined);
          },
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: unused,
          rollbackThread: unused,
          forkThread: unused,
        };
      }),
  };
}

const runtimeLayer = (cwd: string, gates: Map<ThreadId, Deferred.Deferred<void>>) => {
  const orchestrator = layerWithRegistry(
    {
      name: "agent-watches",
      runtimePolicyOverride: {
        cwd,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerFromAdapters([makeAdapter(gates)]),
  );
  const threadManagement = ThreadManagementService.layer.pipe(
    Layer.provide(orchestrator),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(CommandReceiptStore.layer),
  );
  return Layer.mergeAll(
    orchestrator,
    threadManagement,
    ProviderContinuationService.layer.pipe(
      Layer.provide(Layer.mergeAll(orchestrator, threadManagement, IdAllocator.layer)),
      Layer.provide(NodeCrypto.layer),
    ),
    ProjectStore.layer,
    NodeServices.layer,
    NodeCrypto.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
};

/** A real orchestrator with a watcher thread and a target thread whose turns wait for `release`. */
const withRuntime = <A, E>(
  body: (input: {
    readonly cwd: string;
    readonly gates: Map<ThreadId, Deferred.Deferred<void>>;
    readonly release: Effect.Effect<void>;
    readonly createThread: (
      threadId: ThreadId,
      title: string,
      runtimeMode?: RuntimeMode,
    ) => Effect.Effect<Orchestrator.OrchestratorV2DispatchResult, Orchestrator.OrchestratorV2Error>;
    readonly send: (
      threadId: ThreadId,
      key: string,
    ) => Effect.Effect<Orchestrator.OrchestratorV2DispatchResult, Orchestrator.OrchestratorV2Error>;
  }) => Effect.Effect<
    A,
    E,
    | Orchestrator.OrchestratorV2
    | ThreadManagementService.ThreadManagementService
    | ProjectStore.ProjectStoreV2
    | SqlClient.SqlClient
    | NodeServices.NodeServices
    | SecureRandom.SecureRandom
    | Scope.Scope
  >,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("agent-watches");
      const gate = yield* Deferred.make<void>();
      const gates = new Map([[targetId, gate]]);
      return yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const createThread = (threadId: ThreadId, title: string, runtimeMode?: RuntimeMode) =>
          orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:${threadId}:create`),
            threadId,
            projectId,
            title,
            modelSelection: selection,
            runtimeMode: runtimeMode ?? "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
        const send = (threadId: ThreadId, key: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:${threadId}:${key}`),
            threadId,
            messageId: MessageId.make(`message:${threadId}:${key}`),
            text: `Work on ${key}.`,
            attachments: [],
            modelSelection: selection,
            dispatchMode: { type: "start_immediately" },
          });
        yield* createThread(watcherId, "Coordinator");
        yield* createThread(targetId, "Fix login");
        return yield* body({
          cwd,
          gates,
          release: Deferred.succeed(gate, undefined).pipe(Effect.asVoid),
          createThread,
          send,
        });
      }).pipe(Effect.provide(runtimeLayer(cwd, gates)));
    }),
  );

type MessageEvent = Extract<OrchestrationV2DomainEvent, { readonly type: "message.updated" }>;

/** Waits for durable notification messages in a thread, in arrival order. */
const awaitNotifications = (threadId: ThreadId, count: number) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const seen = new Set<string>();
    const messages = yield* threads.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
      Stream.map((stored) => stored.event),
      Stream.filter((event): event is MessageEvent => event.type === "message.updated"),
      Stream.map((event) => event.payload),
      Stream.filter((message) => {
        if (message.notification === undefined || seen.has(message.id)) return false;
        seen.add(message.id);
        return true;
      }),
      Stream.take(count),
      Stream.runCollect,
    );
    return Array.from(messages);
  });

const awaitRunFinished = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          ThreadManagementService.isTerminalRunStatus(stored.event.payload.status),
      ),
      Stream.runHead,
    );
  });

const awaitTargetFinished = awaitRunFinished(targetId);

/** The first of the parent's delegated tasks to have its result. */
const awaitTaskEnded = (parentId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return yield* threads
      .streamStoredEventsFrom({
        threadId: parentId,
        afterSequence: 0,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          ({ event }) => event.type === "subagent.updated" && event.payload.result !== null,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
  });

/** Runs `effect` with the wall clock moved forward, so a sweep sees time that has not passed. */
const later =
  (offset: Duration.Input) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const shiftMs = Duration.toMillis(Duration.fromInputUnsafe(offset));
      const shiftNs = BigInt(shiftMs) * 1_000_000n;
      return yield* effect.pipe(
        Effect.provideService(Clock.Clock, {
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + shiftMs,
          currentTimeMillis: Effect.map(clock.currentTimeMillis, (ms) => ms + shiftMs),
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe() + shiftNs,
          currentTimeNanos: Effect.map(clock.currentTimeNanos, (ns) => ns + shiftNs),
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          sleep: (duration) => clock.sleep(duration),
        }),
      );
    });

const notificationMessages = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"]);
    return messages.filter((message) => message.notification !== undefined);
  });

describe("thread watches", () => {
  it.live("wake the watcher once when the watched run finishes", () =>
    withRuntime(({ release, send }) =>
      Effect.gen(function* () {
        const watches = yield* AgentWatches.make;
        yield* watches.start;
        yield* send(targetId, "login");
        const watch = yield* watches.create({
          watcherThreadId: watcherId,
          source: { type: "thread", threadId: targetId },
          label: "Login fix",
        });
        assert.equal(watch.state, "open");

        yield* release;
        const [message] = yield* awaitNotifications(watcherId, 1);
        assert.isDefined(message);
        assert.deepEqual(message.notification, {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: 'Login fix: Thread "Fix login" completed',
        });
        assert.equal(message.createdBy, "agent");
        assert.equal(message.creationSource, "server");
        assert.include(message.text, targetId);

        const [closed] = yield* watches.list({ watcherThreadId: watcherId, includeClosed: true });
        assert.deepInclude(closed, { state: "closed", closeReason: "fired" });
        assert.lengthOf(
          yield* watches.list({ watcherThreadId: watcherId, includeClosed: false }),
          0,
        );
      }),
    ),
  );

  it.live("fire at once when the run finished before the watch arrived", () =>
    withRuntime(({ release, send }) =>
      Effect.gen(function* () {
        const watches = yield* AgentWatches.make;
        yield* release;
        yield* send(targetId, "fast");
        yield* awaitTargetFinished;

        const watch = yield* watches.create({
          watcherThreadId: watcherId,
          source: { type: "thread", threadId: targetId },
        });
        assert.deepInclude(watch, { state: "closed", closeReason: "fired" });
        assert.lengthOf(yield* notificationMessages(watcherId), 1);
      }),
    ),
  );

  it.live("resume after a restart and never deliver twice", () =>
    withRuntime(({ release, send }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* send(targetId, "slow");
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const [run] = (yield* threads.getThreadRecords(targetId, ["runs"])).runs;
        assert.isDefined(run);
        const watch = yield* Effect.scoped(
          Effect.gen(function* () {
            const watches = yield* AgentWatches.make;
            yield* watches.start;
            return yield* watches.create({
              watcherThreadId: watcherId,
              source: { type: "thread", threadId: targetId, runId: run.id },
            });
          }),
        );
        // The target finishes while no watch service runs.
        yield* release;
        yield* awaitTargetFinished;

        const restarted = yield* AgentWatches.make;
        yield* restarted.start;
        assert.lengthOf(yield* notificationMessages(watcherId), 1);

        // A crash after delivery but before the close was stored replays the
        // same wake-up, which the orchestrator receipts absorb.
        yield* sql`
          UPDATE agent_watches SET state = 'open', close_reason = NULL, closed_at = NULL
          WHERE watch_id = ${watch.watchId}
        `;
        const again = yield* AgentWatches.make;
        yield* again.start;
        assert.lengthOf(yield* notificationMessages(watcherId), 1);
      }),
    ),
  );

  it.live(
    "wake once when the deadline passes, and close quietly when the watcher is archived",
    () =>
      withRuntime(({ send, createThread }) =>
        Effect.gen(function* () {
          yield* send(targetId, "long");
          const expired = yield* Effect.gen(function* () {
            const watches = yield* AgentWatches.make;
            const past = DateTime.formatIso(
              DateTime.subtractDuration(yield* DateTime.now, "1 minute"),
            );
            return yield* watches.create({
              watcherThreadId: watcherId,
              source: { type: "thread", threadId: targetId },
              deadline: past,
            });
          }).pipe(Effect.scoped);
          assert.deepInclude(expired, { state: "closed", closeReason: "deadline" });
          const [overdue, ...rest] = yield* notificationMessages(watcherId);
          assert.lengthOf(rest, 0);
          assert.deepInclude(overdue?.notification, { outcome: "failed" });

          const otherWatcher = ThreadId.make("thread:other-watcher");
          yield* createThread(otherWatcher, "Other coordinator");
          const pending = yield* Effect.scoped(
            Effect.gen(function* () {
              const watches = yield* AgentWatches.make;
              const later = yield* watches.create({
                watcherThreadId: otherWatcher,
                source: { type: "thread", threadId: targetId },
                deadline: "30 minutes",
              });
              assert.deepInclude(later, { state: "open" });
              const invalid = yield* watches
                .create({
                  watcherThreadId: otherWatcher,
                  source: { type: "thread", threadId: targetId },
                  deadline: "soon",
                })
                .pipe(Effect.flip);
              assert.equal(invalid._tag, "AgentWatchInputError");
              return later;
            }),
          );

          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("command:other-watcher:archive"),
            threadId: otherWatcher,
          });
          const restarted = yield* AgentWatches.make;
          yield* restarted.start;
          const [archived] = yield* restarted.list({
            watcherThreadId: otherWatcher,
            includeClosed: true,
          });
          assert.deepInclude(archived, {
            watchId: pending.watchId,
            state: "closed",
            closeReason: "watcher_closed",
          });
          assert.lengthOf(yield* notificationMessages(otherWatcher), 0);
        }),
      ),
  );
});

describe("a delegated child's watch", () => {
  it.live.each([
    { ends: "fires", wakes: true },
    { ends: "passes its deadline", wakes: true },
    { ends: "is cancelled", wakes: false },
    { ends: "outlives a restart", wakes: true },
    { ends: "goes with its stopped child", wakes: false },
    { ends: "goes with its archived child", wakes: false },
  ])("holds its task until it $ends", ({ ends, wakes }) =>
    withRuntime(({ gates, send }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        // The target's gated turn delegates; the child waits for the watcher thread's first run.
        yield* send(targetId, "delegate");
        const [parentRun] = (yield* threads.getThreadRecords(targetId, ["runs"])).runs;
        const commandId = CommandId.make(`command:delegate:${ends}`);
        const childId = IdAllocator.derive.delegatedTaskThread({ commandId });
        const childGate = yield* Deferred.make<void>();
        gates.set(childId, childGate);
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: targetId,
          parentRunId: parentRun!.id,
          parentNodeId: parentRun!.rootNodeId!,
          task: "Wait for CI.",
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });

        const taskEnded = awaitTaskEnded(targetId);
        const deadlineAt = yield* Effect.scoped(
          Effect.gen(function* () {
            const watches = yield* AgentWatches.make;
            yield* watches.start;
            const { watchId, deadlineAt } = yield* watches.create({
              watcherThreadId: childId,
              source: { type: "thread", threadId: watcherId },
            });
            if (ends === "is cancelled") {
              yield* watches.cancel({ watcherThreadId: childId, watchId });
            }
            yield* Deferred.succeed(childGate, undefined);
            yield* awaitRunFinished(childId);
            if (ends === "fires") {
              yield* send(watcherId, "ci");
              yield* awaitNotifications(childId, 1);
            }
            if (ends === "goes with its stopped child" || ends === "goes with its archived child") {
              yield* orchestrator.dispatch({
                type: ends === "goes with its stopped child" ? "thread.stop" : "thread.archive",
                commandId: CommandId.make(`command:end:${ends}`),
                threadId: childId,
              });
              yield* taskEnded;
              const [closed] = yield* watches.list({
                watcherThreadId: childId,
                includeClosed: true,
              });
              assert.equal(closed?.state, "closed");
            }
            return deadlineAt;
          }),
        );
        if (ends === "passes its deadline") {
          yield* sql`UPDATE agent_watches SET deadline_at = '2026-01-01T00:00:00.000Z'`;
        }
        if (ends === "outlives a restart") {
          yield* send(watcherId, "ci");
          yield* awaitRunFinished(watcherId);
        }
        const restarted = yield* AgentWatches.make;
        yield* restarted.start;

        const ended = yield* taskEnded;
        const childRuns = yield* threads
          .streamStoredEventsFrom({ threadId: childId, afterSequence: 0, eventType: "run.updated" })
          .pipe(
            Stream.filter(
              ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
            ),
            Stream.take(wakes ? 2 : 1),
            Stream.runCollect,
          );
        assert.isAbove(ended.sequence, Array.from(childRuns).at(-1)!.sequence);
        // Without a deadline of its own, a forgotten watch would hold the parent for good.
        assert.isNotNull(deadlineAt);
      }),
    ),
  );

  it.live("keeps the follow-up it was opened for, after a subagent's answer woke the child", () =>
    withRuntime(({ gates, send }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const watches = yield* AgentWatches.make;
        const runsReach = (threadId: ThreadId, status: "running" | "completed", ordinal: number) =>
          threads
            .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
            .pipe(
              Stream.filterMap(({ event }) =>
                event.type === "run.updated" &&
                event.payload.status === status &&
                event.payload.ordinal === ordinal
                  ? Result.succeed(event.payload)
                  : Result.failVoid,
              ),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
        /** The turn has taken its gate, so the next one can be set. */
        const turnStarts = (threadId: ThreadId, ordinal: number) =>
          threads
            .streamStoredEventsFrom({
              threadId,
              afterSequence: 0,
              eventType: "provider-turn.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-turn.updated" &&
                  event.payload.nativeTurnRef?.nativeId === `native-turn:${threadId}:${ordinal}`,
              ),
              Stream.runHead,
            );
        const gate = Effect.fnUntraced(function* (threadId: ThreadId) {
          const deferred = yield* Deferred.make<void>();
          gates.set(threadId, deferred);
          return Deferred.succeed(deferred, undefined);
        });
        const delegate = Effect.fnUntraced(function* (parentId: ThreadId, ordinal: number) {
          const { id, rootNodeId } = yield* runsReach(parentId, "running", ordinal);
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`command:delegate-from:${parentId}`),
            parentThreadId: parentId,
            parentRunId: id,
            parentNodeId: rootNodeId!,
            task: "Help.",
            modelSelection: selection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
        });
        const childOf = (parentId: ThreadId) =>
          IdAllocator.derive.delegatedTaskThread({
            commandId: CommandId.make(`command:delegate-from:${parentId}`),
          });
        const childId = childOf(targetId);
        const reviewerId = childOf(childId);

        yield* send(targetId, "delegate");
        yield* delegate(targetId, 1);
        yield* awaitTaskEnded(targetId);

        // The follow-up's turn starts a reviewer and ends.
        const endFollowUp = yield* gate(childId);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: targetId,
          commandId: CommandId.make("command:follow-up"),
          threadId: childId,
          messageId: MessageId.make("message:follow-up"),
          text: "Get it reviewed and merged.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const endReview = yield* gate(reviewerId);
        yield* delegate(childId, 2);
        yield* turnStarts(reviewerId, 1);
        yield* turnStarts(childId, 2);
        const endWake = yield* gate(childId);
        yield* endFollowUp;
        yield* runsReach(childId, "completed", 2);

        // The review's answer wakes the child, which then waits for CI.
        yield* endReview;
        yield* runsReach(childId, "running", 3);
        yield* watches.create({
          watcherThreadId: childId,
          source: { type: "thread", threadId: watcherId },
        });
        yield* endWake;
        yield* runsReach(childId, "completed", 3);
        yield* send(watcherId, "ci");
        const woken = yield* runsReach(childId, "completed", 4);

        const { subagents } = yield* threads.getThreadRecords(targetId, ["subagents"]);
        assert.lengthOf(subagents, 2);
        const followUp = subagents.find((task) => task.prompt.startsWith("Get it reviewed"));
        assert.equal(woken.delegatedTaskId, followUp?.id);
      }),
    ),
  );
});

describe("command watches", () => {
  it.live("wake once per output burst and once more on exit", () =>
    withRuntime(({ cwd, createThread }) =>
      Effect.gen(function* () {
        const watches = yield* AgentWatches.make;
        const watch = yield* watches.create({
          watcherThreadId: watcherId,
          source: { type: "command", command: "printf 'one\\ntwo\\n'; exit 3" },
        });
        assert.deepInclude(watch.source, { type: "command", cwd });

        const [output, exit] = yield* awaitNotifications(watcherId, 2);
        assert.deepEqual(output?.notification, {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: `Watch "printf 'one\\ntwo\\n'; exit 3" reported new output`,
          detail: "one\ntwo",
        });
        assert.deepEqual(exit?.notification, {
          source: { kind: "monitor" },
          outcome: "failed",
          summary: `Watch "printf 'one\\ntwo\\n'; exit 3" failed (exit 3)`,
        });
        const [closed] = yield* watches.list({ watcherThreadId: watcherId, includeClosed: true });
        assert.deepInclude(closed, { state: "closed", closeReason: "exited" });

        const supervised = ThreadId.make("thread:supervised");
        yield* createThread(supervised, "Supervised", "approval-required");
        const denied = yield* watches
          .create({ watcherThreadId: supervised, source: { type: "command", command: "true" } })
          .pipe(Effect.flip);
        assert.equal(denied._tag, "AgentWatchDeniedError");
      }),
    ),
  );

  it.live("stop the command when cancelled", () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const watches = yield* AgentWatches.make;
        const watch = yield* watches.create({
          watcherThreadId: watcherId,
          source: { type: "command", command: "echo $$; exec sleep 600" },
          label: "Sleeper",
        });
        const [ready] = yield* awaitNotifications(watcherId, 1);
        assert.isDefined(ready);
        const pid = Number(ready.notification?.detail);

        const cancelled = yield* watches.cancel({
          watcherThreadId: watcherId,
          watchId: watch.watchId,
        });
        assert.deepInclude(cancelled, { state: "closed", closeReason: "cancelled" });
        assert.throws(() => process.kill(pid, 0));
        // A watch belongs to the thread that created it.
        const foreign = yield* watches
          .cancel({ watcherThreadId: targetId, watchId: watch.watchId })
          .pipe(Effect.flip);
        assert.equal(foreign._tag, "AgentWatchNotFoundError");
      }),
    ),
  );
});

describe("wait watchdog", () => {
  it.live("checks in once on a quiet thread whose wait ran past its time", () =>
    withRuntime(({ send }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* send(watcherId, "plan");
        yield* awaitRunFinished(watcherId);
        // A command watch, so no running thread can trip the stall rule during the late sweeps.
        const watch = yield* (yield* AgentWatches.make).create({
          watcherThreadId: watcherId,
          source: { type: "command", command: "sleep 600" },
          label: "Login fix",
        });

        const shell = yield* threads.getThreadShell(watcherId);
        assert.deepInclude(shell?.pendingBackgroundTasks?.[0], {
          taskId: `watch:${watch.watchId}`,
          kind: "monitor",
          awaited: true,
          description: "Login fix",
          startedAt: watch.createdAt,
        });
        const watchdog = yield* WaitWatchdog.make(Effect.succeed(new Map()));
        yield* watchdog.sweep;
        assert.lengthOf(yield* notificationMessages(watcherId), 0);

        yield* watchdog.sweep.pipe(later("31 minutes"));
        const [checkIn] = yield* awaitNotifications(watcherId, 1);
        yield* watchdog.sweep.pipe(later("31 minutes"));
        assert.lengthOf(yield* notificationMessages(watcherId), 1);
        assert.deepInclude(checkIn?.notification, { source: { kind: "system" } });
        assert.include(checkIn?.notification?.summary, "Login fix");
        assert.include(checkIn?.text, `- Login fix (since ${watch.createdAt})`);
      }),
    ),
  );

  it.live("stops a turn that shows no activity and runs the notice queued behind it", () =>
    withRuntime(({ send }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* send(targetId, "long");
        yield* threads.streamStoredEventsFrom({ threadId: targetId, afterSequence: 0 }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" && stored.event.payload.status === "running",
          ),
          Stream.runHead,
        );
        const watchdog = yield* WaitWatchdog.make(Effect.succeed(new Map()));
        yield* watchdog.sweep.pipe(later("19 minutes"));
        assert.lengthOf(yield* notificationMessages(targetId), 0);

        yield* watchdog.sweep.pipe(later("21 minutes"));
        yield* awaitTargetFinished;
        const [notice] = yield* awaitNotifications(targetId, 1);
        assert.deepInclude(notice?.notification, {
          source: { kind: "system" },
          outcome: "failed",
        });
        const { runs } = yield* threads.getThreadRecords(targetId, ["runs"]);
        assert.isTrue(runs.some((run) => run.userMessageId === notice?.id));
      }),
    ),
  );

  it.each([
    ["a quiet run under 20 minutes", 19, null, "wait"],
    ["a run quiet for 20 minutes", 21, null, "stop"],
    ["a run stopped a minute ago", 1, 1, "wait"],
    ["a run that ignored a Stop", 3, 3, "force-stop"],
    ["a busy run that ignored a Stop", 0, 3, "force-stop"],
  ] as const)("acts on %s: %s", (_case, quietMinutes, minutesSinceStop, action) => {
    assert.equal(
      WaitWatchdog.stalledRunAction({
        quietMs: quietMinutes * 60_000,
        sinceStopMs: minutesSinceStop === null ? null : minutesSinceStop * 60_000,
      }),
      action,
    );
  });
});
