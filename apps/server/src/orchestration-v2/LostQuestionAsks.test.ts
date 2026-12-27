import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type AskReplyContextRecord,
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadAskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { THREAD_ASK_LIMIT } from "@t3tools/contracts/threadAsks";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { askRepliesMessage, askReplyMessage } from "@t3tools/shared/composerContextReferences";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderAdapterTurnStartError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as LostQuestionAsks from "./LostQuestionAsks.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for lost questions"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerProjections = ProjectionStore.layer.pipe(
  Layer.provide(layerDatabase),
  Layer.provide(NodeCrypto.layerDigest),
);
const layerWith = (provider: ProviderAdapter.ProviderAdapter["Service"]) =>
  Layer.provideMerge(
    LostQuestionAsks.layer,
    Layer.mergeAll(
      layerDatabase,
      layerProjections,
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "lost-questions" },
        ProviderAdapterRegistry.layerFromAdapters([provider]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  );
const layerTest = layerWith(adapter);

const threadId = ThreadId.make("thread:lost-question");
const requestId = RuntimeRequestId.make("request:lost-question");
const nodeId = NodeId.make("node:lost-question");
const sessionId = ProviderSessionId.make("session:lost-question");
const deploy: OrchestrationV2UserInputQuestion = {
  id: "deploy",
  header: "Deploy",
  question: "Deploy the fix to srv-2 now, or wait for tonight's window?",
  options: [
    { label: "Now", description: "Restart T3 on srv-2 at once" },
    { label: "Tonight", description: "Deploy at 22:00" },
  ],
};

const send = (id: string, context?: OrchestrationMessageContext, text = `Message ${id}`) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text,
      ...(context === undefined ? {} : { context }),
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
  });

/** A thread whose run waits on a question-tool question, as a provider records it. */
const askQuestion = (questions: ReadonlyArray<OrchestrationV2UserInputQuestion> = [deploy]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:lost-question"),
      title: "Ship the fix",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* send("start");
    const run = (yield* projections.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    const request: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: sessionId },
      createdAt: now,
      resolvedAt: null,
    };
    for (const event of [
      {
        type: "node.updated",
        nodeId,
        payload: {
          id: nodeId,
          threadId,
          runId: run.id,
          parentNodeId: null,
          rootNodeId: nodeId,
          kind: "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      },
      { type: "runtime-request.updated", nodeId, payload: request },
      {
        type: "turn-item.updated",
        nodeId,
        payload: {
          id: TurnItemId.make("item:lost-question"),
          type: "user_input_request",
          threadId,
          runId: run.id,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          requestId,
          questions: [...questions],
        },
      },
    ]) {
      yield* projections.apply({
        id: EventId.make(`event:${event.type}`),
        threadId,
        occurredAt: now,
        ...event,
      } as OrchestrationV2DomainEvent);
    }
    return { run, request };
  });

type Ending = {
  readonly request: Partial<OrchestrationV2RuntimeRequest>;
  readonly run: OrchestrationV2Run["status"];
  readonly stopRequested?: boolean;
  /** Which committed first; a lost question's end and its run's failure come in either order. */
  readonly runFirst?: boolean;
};

/** Ends the question and its run as each path leaves them, and hands the events to the reactor. */
const end = (asked: Effect.Success<ReturnType<typeof askQuestion>>, ending: Ending) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* LostQuestionAsks.LostQuestionAsks;
    yield* TestClock.adjust("1 minute");
    const now = yield* DateTime.now;
    const requestEvent: OrchestrationV2DomainEvent = {
      id: EventId.make("event:request-ended"),
      type: "runtime-request.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: { ...asked.request, resolvedAt: now, ...ending.request },
    };
    const runEvent: OrchestrationV2DomainEvent = {
      id: EventId.make("event:run-ended"),
      type: "run.updated",
      threadId,
      runId: asked.run.id,
      occurredAt: now,
      payload: { ...asked.run, status: ending.run, completedAt: now },
    };
    const stopEvent: ReadonlyArray<OrchestrationV2DomainEvent> =
      ending.stopRequested === true
        ? [
            {
              id: EventId.make("event:stop"),
              type: "turn-item.updated",
              threadId,
              runId: asked.run.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:stop"),
                type: "run_interrupt_request",
                threadId,
                runId: asked.run.id,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                message: "Stop requested.",
              },
            } as OrchestrationV2DomainEvent,
          ]
        : [];
    for (const event of [
      ...stopEvent,
      ...(ending.runFirst === true ? [runEvent, requestEvent] : [requestEvent, runEvent]),
    ]) {
      yield* projections.apply(event);
      yield* reactor.handle(event);
    }
  });

const threadAsks = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  return (yield* projections.getThread(threadId)).asks ?? [];
});

/** As `ProviderSessionManager` closes a question when its session fails. */
const sessionFailed = {
  status: "expired",
  responseCapability: {
    type: "not_resumable",
    reason: "Provider session failed before this runtime request was resolved.",
  },
  closedByFailure: true,
} as const;
/** As `ProviderEventIngestor` closes a question when its turn fails. */
const turnFailed = { status: "cancelled", closedByFailure: true } as const;

const quote = `${deploy.question}\nOptions: Now (Restart T3 on srv-2 at once); Tonight (Deploy at 22:00)`;

it.effect.each([
  { name: "its provider session died", ending: { request: sessionFailed, run: "failed" } },
  {
    name: "its transport broke and the turn failed",
    ending: { request: turnFailed, run: "failed" },
  },
  {
    name: "its run failed before the question ended",
    ending: { request: turnFailed, run: "failed", runFirst: true },
  },
  {
    name: "a restart cancelled its run before the failure was written",
    ending: { request: sessionFailed, run: "cancelled" },
  },
] satisfies ReadonlyArray<{ name: string; ending: Ending }>)(
  "a question stays as an ask when $name",
  ({ ending }) =>
    Effect.gen(function* () {
      const asked = yield* askQuestion();
      yield* end(asked, ending);
      const asks = yield* threadAsks;
      const run = (yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(threadId))
        .runs[0]!;
      assert.lengthOf(asks, 1);
      // Old clients know this source: the ask reads as the run's question.
      assert.deepInclude(asks[0], {
        id: LostQuestionAsks.lostQuestionAskId(requestId),
        source: { type: "turn_end", runId: asked.run.id },
        text: deploy.question,
        options: ["Now", "Tonight"],
        why: "The agent's session ended; answer to resume.",
        lostQuestion: {
          requestId,
          question: quote,
          // Only a failed run has a Failed alert for the ask to take the place of.
          ...(ending.run === "failed" ? { failedAt: DateTime.formatIso(run.completedAt!) } : {}),
        },
        status: "open",
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  {
    name: "the user stopped the run",
    ending: {
      request: {
        status: "cancelled",
        responseCapability: { type: "not_resumable", reason: "The run was interrupted." },
      },
      run: "interrupted",
      stopRequested: true,
      runFirst: true,
    },
  },
  {
    name: "the user stopped a run that then failed",
    ending: { request: turnFailed, run: "failed", stopRequested: true, runFirst: true },
  },
  {
    name: "the agent withdrew it and its run completed",
    ending: { request: { status: "cancelled" }, run: "completed", runFirst: true },
  },
  {
    name: "the agent withdrew it and an unrelated failure ended its run later",
    ending: { request: { status: "cancelled" }, run: "failed" },
  },
  {
    name: "its turn failed and the run went on to complete",
    ending: { request: turnFailed, run: "completed" },
  },
  {
    name: "the user answered it before the run failed",
    ending: { request: { status: "resolved", answers: { deploy: "Now" } }, run: "failed" },
  },
  {
    name: "a restart kept it pending for an answer by message",
    ending: {
      request: { status: "pending", resolvedAt: null, responseCapability: { type: "message" } },
      run: "cancelled",
    },
  },
] satisfies ReadonlyArray<{ name: string; ending: Ending }>)("no ask when $name", ({ ending }) =>
  Effect.gen(function* () {
    yield* end(yield* askQuestion(), ending);
    assert.deepEqual(yield* threadAsks, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("no ask once the user wrote after the run failed, and none again after dismissing", () =>
  Effect.gen(function* () {
    const reactor = yield* LostQuestionAsks.LostQuestionAsks;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const asked = yield* askQuestion();
    yield* end(asked, { request: sessionFailed, run: "failed" });
    yield* orchestrator.dispatch({
      type: "thread.ask.dismiss",
      commandId: CommandId.make("dismiss"),
      threadId,
      askId: LostQuestionAsks.lostQuestionAskId(requestId),
    });
    const failed = (yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(threadId))
      .runs[0]!;
    yield* reactor.handle({
      id: EventId.make("event:run-ended-again"),
      type: "run.updated",
      threadId,
      runId: failed.id,
      occurredAt: yield* DateTime.now,
      payload: failed,
    });
    assert.deepEqual(
      (yield* threadAsks).map((ask) => ask.status),
      ["dismissed"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a reply the user wrote after the run failed keeps the ask from landing", () =>
  Effect.gen(function* () {
    const reactor = yield* LostQuestionAsks.LostQuestionAsks;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const asked = yield* askQuestion();
    yield* TestClock.adjust("1 minute");
    const failedAt = yield* DateTime.now;
    const failed: OrchestrationV2DomainEvent = {
      id: EventId.make("event:run-failed"),
      type: "run.updated",
      threadId,
      runId: asked.run.id,
      occurredAt: failedAt,
      payload: { ...asked.run, status: "failed", completedAt: failedAt },
    };
    yield* projections.apply(failed);
    yield* projections.apply({
      id: EventId.make("event:request-lost"),
      type: "runtime-request.updated",
      threadId,
      nodeId,
      occurredAt: failedAt,
      payload: { ...asked.request, ...sessionFailed, resolvedAt: failedAt },
    });
    yield* TestClock.adjust("1 minute");
    yield* send("moved-on");
    // The reactor reads the failure late, after the user already wrote.
    yield* reactor.handle(failed);
    assert.deepEqual(yield* threadAsks, []);
  }).pipe(Effect.provide(layerTest)),
);

const runOf = (messageId: string) =>
  Effect.gen(function* () {
    const { runs } = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
      threadId,
    );
    return runs.find((run) => run.userMessageId === MessageId.make(messageId))!;
  });

/**
 * The question's run fails while the run of `ahead` goes on, so the user's replies queue behind
 * it. Only the projection hears of the failure; the test hands it to the reactor. "next" is sent
 * before the failure; "/compact" after it, as a client sends one ahead of the reply.
 */
const failBehind = (ahead: "next" | "/compact" = "next") =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const asked = yield* askQuestion();
    if (ahead === "next") yield* send("next");
    yield* TestClock.adjust("1 minute");
    const failedAt = yield* DateTime.now;
    const failed: OrchestrationV2DomainEvent = {
      id: EventId.make("event:run-failed"),
      type: "run.updated",
      threadId,
      runId: asked.run.id,
      occurredAt: failedAt,
      payload: { ...asked.run, status: "failed", completedAt: failedAt },
    };
    yield* projections.apply(failed);
    yield* projections.apply({
      id: EventId.make("event:request-lost"),
      type: "runtime-request.updated",
      threadId,
      nodeId,
      occurredAt: failedAt,
      payload: { ...asked.request, ...sessionFailed, resolvedAt: failedAt },
    });
    if (ahead === "/compact") {
      yield* TestClock.adjust("1 minute");
      yield* send("compact", undefined, "/compact");
    }
    const startedAt = yield* DateTime.now;
    const running = {
      ...(yield* runOf(ahead === "next" ? "next" : "compact")),
      status: "running" as const,
      queuePosition: null,
      startedAt,
    };
    yield* projections.apply({
      id: EventId.make("event:ahead-started"),
      type: "run.updated",
      threadId,
      runId: running.id,
      occurredAt: startedAt,
      payload: running,
    });
    return { failed, running };
  });

/** A reply the user sends while the run ahead goes on, so it queues. */
const queueReply = (id: string, context?: OrchestrationMessageContext, text = "Tonight, please") =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 minute");
    yield* send(id, context, text);
    const run = yield* runOf(id);
    assert.equal(run.status, "queued");
    return run;
  });

const queueReplyBehind = (ahead: "next" | "/compact", replyContext?: OrchestrationMessageContext) =>
  Effect.gen(function* () {
    const { failed, running } = yield* failBehind(ahead);
    const reply = yield* queueReply("reply", replyContext);
    return { failed, running, reply };
  });

const messageOf = (messageId: string) =>
  Effect.gen(function* () {
    const { messages } = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
      threadId,
    );
    return messages.find((message) => message.id === MessageId.make(messageId))!;
  });

const cancel = (run: OrchestrationV2Run) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`cancel:${run.id}`),
      threadId,
      runId: run.id,
    });
  });

const editQueued = (run: OrchestrationV2Run, text: string, context?: OrchestrationMessageContext) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make(`edit:${run.id}:${text}`),
      threadId,
      runId: run.id,
      text,
      ...(context === undefined ? {} : { context }),
    });
  });

const askStates = Effect.map(threadAsks, (asks) =>
  asks.map((ask) => [ask.status, ask.answeredBy] as const),
);

/** Runs `test` against an agent that records the text of every turn it gets. */
const withAgent = <A, E>(
  test: (
    turns: Effect.Effect<ReadonlyArray<string>>,
  ) => Effect.Effect<A, E, Layer.Success<typeof layerTest>>,
) =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    return yield* test(
      Effect.map(Ref.get(captured), (turns) => turns.map((turn) => turn.text)),
    ).pipe(
      Effect.provide(
        layerWith(
          makeCapturingCodexAdapter(captured, {
            response: "Deploying tonight.",
            modelSelection: { instanceId, model: "gpt-5.1-codex" },
          }),
        ),
      ),
    );
  });

/** Ends the runs ahead and starts the queued run of `messageId`, so the agent gets that message. */
const deliver = (messageId: string) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const endedAt = yield* DateTime.now;
    for (const run of (yield* projections.getThreadProjection(threadId)).runs) {
      if (run.status !== "running" && run.status !== "starting") continue;
      yield* projections.apply({
        id: EventId.make(`event:ended:${run.id}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: endedAt,
        payload: { ...run, status: "completed", completedAt: endedAt },
      });
    }
    // After a cancel, the run-end reaction to it may start the next queued run first.
    yield* orchestrator
      .dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`start:${messageId}`),
        threadId,
        runId: (yield* runOf(messageId)).id,
      })
      .pipe(
        Effect.catchTags({
          OrchestratorDispatchError: (error) =>
            Effect.flatMap(runOf(messageId), (run) =>
              run.status === "starting" ? Effect.void : Effect.fail(error),
            ),
        }),
      );
    yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
  });

const askId = LostQuestionAsks.lostQuestionAskId(requestId);
/** What the agent reads with a reply the user wrote elsewhere. */
const quotedElsewhere = [
  `Your question ${JSON.stringify(deploy.question)} (${askId}) was still open when the user wrote this; it may answer it.`,
  "You asked it with your question tool before your run ended, and the tool call never got its answer. The question in full:",
  `${quote}\n`,
].join("\n");
/** What the agent reads with a reply sent from the lost question's ask. */
const quotedFromAsk = `this message is the answer. You asked:\n${quote}\n`;

it.effect.each([
  { name: "live", restarted: false },
  { name: "by a restart", restarted: true },
])(
  "a queued reply answers a question raised $name until the user cancels the reply",
  ({ restarted }) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const { failed, reply } = yield* queueReplyBehind("next");
      yield* restarted ? reactor.reconcile : reactor.handle(failed);
      assert.deepEqual(yield* askStates, [["answered", MessageId.make("reply")]]);
      // A restart before the cancel finds the raise recorded.
      yield* reactor.reconcile;
      yield* cancel(reply);
      assert.deepEqual(
        (yield* threadAsks).map((ask) => [ask.id, ask.status]),
        [[askId, "open"]],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("the queued reply a question lands on runs with the question, and keeps its words", () =>
  withAgent((turns) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const { failed } = yield* queueReplyBehind("next");
      yield* reactor.handle(failed);
      const reply = yield* messageOf("reply");
      assert.equal(reply.text, "Tonight, please");
      assert.isUndefined(reply.context);
      yield* deliver("reply");
      const [turn, ...rest] = yield* turns;
      assert.deepEqual(rest, []);
      assert.include(turn, "Tonight, please");
      assert.include(turn, quotedElsewhere);
    }),
  ),
);

it.effect.each([
  { name: "runs ahead of the queued reply", ahead: "/compact" as const },
  { name: "queues after the reply", ahead: "next" as const },
])("a compaction that $name leaves the reply to answer", ({ ahead }) =>
  Effect.gen(function* () {
    const reactor = yield* LostQuestionAsks.LostQuestionAsks;
    const { failed, reply } = yield* queueReplyBehind(ahead);
    if (ahead === "next") {
      yield* TestClock.adjust("1 minute");
      yield* send("compact", undefined, "/compact");
    }
    yield* reactor.handle(failed);
    assert.deepEqual(yield* askStates, [["answered", MessageId.make("reply")]]);
    yield* cancel(reply);
    assert.deepEqual(
      (yield* threadAsks).map((ask) => ask.status),
      ["open"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["/compact keep the API notes", "/goal ship the fix", "/review:security"])(
  "a command queued after the reply (%s) stays a command and leaves the reply to answer",
  (text) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const { failed } = yield* queueReplyBehind("next");
      yield* TestClock.adjust("1 minute");
      yield* send("command", undefined, text);
      yield* reactor.handle(failed);
      assert.deepEqual(yield* askStates, [["answered", MessageId.make("reply")]]);
      const command = yield* messageOf("command");
      assert.equal(command.text, text);
      assert.isUndefined(command.context);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a question waiting on its queued reply outlasts any number of newer settled asks", () =>
  withAgent((turns) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { failed } = yield* queueReplyBehind("next");
      yield* reactor.handle(failed);
      for (const index of Array.from({ length: THREAD_ASK_LIMIT }, (_, index) => index)) {
        const pageAsk = ThreadAskId.make(`page-${index}`);
        yield* orchestrator.dispatch({
          type: "thread.ask.raise",
          commandId: CommandId.make(`raise:${pageAsk}`),
          threadId,
          askId: pageAsk,
          source: { type: "page", renderId: `render-${index}` },
          text: `Pick a color ${index}`,
        });
        yield* orchestrator.dispatch({
          type: "thread.ask.dismiss",
          commandId: CommandId.make(`dismiss:${pageAsk}`),
          threadId,
          askId: pageAsk,
        });
      }
      assert.deepEqual((yield* askStates)[0], ["answered", MessageId.make("reply")]);
      yield* deliver("reply");
      const [turn] = yield* turns;
      assert.include(turn, quotedElsewhere);
    }),
  ),
);

it.effect("cancelling the reply a question landed on hands the question to the next reply", () =>
  withAgent((turns) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const { failed, reply } = yield* queueReplyBehind("next");
      yield* reactor.handle(failed);
      yield* queueReply("later", undefined, "Actually, deploy now");
      assert.deepEqual(yield* askStates, [["answered", MessageId.make("reply")]]);
      yield* cancel(reply);
      assert.deepEqual(yield* askStates, [["answered", MessageId.make("later")]]);
      yield* deliver("later");
      const [turn, ...rest] = yield* turns;
      assert.deepEqual(rest, []);
      assert.include(turn, "Actually, deploy now");
      assert.include(turn, quotedElsewhere);
    }),
  ),
);

it.effect(
  "cancelling that reply hands the question to a reply sent from its ask, as its answer",
  () =>
    withAgent((turns) =>
      Effect.gen(function* () {
        const reactor = yield* LostQuestionAsks.LostQuestionAsks;
        const { failed, reply } = yield* queueReplyBehind("next");
        yield* reactor.handle(failed);
        const [ask] = yield* threadAsks;
        const fromAsk = askReplyMessage(ask!, "Tonight at 22:00");
        yield* queueReply("from-ask", fromAsk.context, fromAsk.text);
        const [record] = fromAsk.context.records as ReadonlyArray<AskReplyContextRecord>;
        // Sent while the other reply answered the ask, so it reads as an answer to an ended ask.
        assert.deepEqual((yield* messageOf("from-ask")).context?.records, [
          { ...record!, status: "answered" },
        ]);
        yield* cancel(reply);
        assert.deepEqual(yield* askStates, [["answered", MessageId.make("from-ask")]]);
        assert.deepEqual((yield* messageOf("from-ask")).context?.records, [
          { ...record!, status: "open" },
        ]);
        yield* deliver("from-ask");
        const [turn] = yield* turns;
        assert.include(turn, quotedFromAsk);
        assert.notInclude(turn, "was still open when the user wrote this");
      }),
    ),
);

it.effect(
  "an edit saved with the stamp from before the hand-over never quotes the question as its answer",
  () =>
    withAgent((turns) =>
      Effect.gen(function* () {
        const reactor = yield* LostQuestionAsks.LostQuestionAsks;
        const { failed, reply } = yield* queueReplyBehind("next");
        yield* reactor.handle(failed);
        const [ask] = yield* threadAsks;
        const fromAsk = askRepliesMessage([
          { ask: ask!, text: "Tonight at 22:00", choiceIds: [ask!.choices![1]!.id] },
        ]);
        const sent = yield* queueReply("from-ask", fromAsk.context, fromAsk.text);
        // The user opened the edit while the other reply answered the ask.
        const editing = (yield* messageOf("from-ask")).context!;
        yield* cancel(reply);
        assert.deepEqual(yield* askStates, [["answered", MessageId.make("from-ask")]]);
        assert.isDefined((yield* threadAsks)[0]?.answer);
        yield* editQueued(sent, fromAsk.text.replace("22:00", "22:30"), editing);
        assert.deepEqual((yield* messageOf("from-ask")).context?.records, []);
        // It still answers the question, but no longer with the option it picked.
        assert.deepEqual(yield* askStates, [["answered", MessageId.make("from-ask")]]);
        assert.isUndefined((yield* threadAsks)[0]?.answer);
        yield* deliver("from-ask");
        const [turn] = yield* turns;
        assert.include(turn, "Tonight at 22:30");
        assert.include(turn, quotedElsewhere);
        assert.notInclude(turn, "this message is the answer");
        // One marker for the ask: "Answer to" is part of the user's words after the edit.
        assert.notInclude(turn, "[Ask: Answer to:");
        assert.include(turn, "[Ask: Open question:");
      }),
    ),
);

it.effect(
  "a reply moved ahead that already built its turn leaves a cancelled answer's question open",
  () =>
    Effect.gen(function* () {
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const built = yield* Deferred.make<void>();
      const loaded = yield* Deferred.make<void>();
      const capturing = makeCapturingCodexAdapter(captured, {
        response: "Deploying now.",
        modelSelection: { instanceId, model: "gpt-5.1-codex" },
      });
      // A turn start builds its input before it loads the provider thread, and starts running after.
      const holdLoad = <A, E>(load: Effect.Effect<A, E>) =>
        Deferred.succeed(built, undefined).pipe(
          Effect.andThen(Deferred.await(loaded)),
          Effect.andThen(load),
        );
      const slowThreads: ProviderAdapter.ProviderAdapter["Service"] = {
        ...capturing,
        openSession: (input) =>
          Effect.map(capturing.openSession(input), (session) => ({
            ...session,
            ensureThread: (thread) => holdLoad(session.ensureThread(thread)),
            resumeThread: (thread) => holdLoad(session.resumeThread(thread)),
          })),
      };
      yield* Effect.gen(function* () {
        const reactor = yield* LostQuestionAsks.LostQuestionAsks;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { failed, reply, running } = yield* queueReplyBehind("next");
        yield* reactor.handle(failed);
        const later = yield* queueReply("later", undefined, "Actually, deploy now");
        yield* orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make("reorder"),
          threadId,
          runId: later.id,
          beforeRunId: reply.id,
        });
        const endedAt = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make("event:ahead-ended"),
          type: "run.updated",
          threadId,
          runId: running.id,
          occurredAt: endedAt,
          payload: { ...running, status: "completed", completedAt: endedAt },
        });
        yield* orchestrator.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make("start:later"),
          threadId,
          runId: later.id,
        });
        const worker = yield* Effect.forkChild(
          (yield* EffectWorker.OrchestrationEffectWorkerV2).drain(),
        );
        yield* Deferred.await(built);
        const starting = yield* runOf("later");
        assert.deepEqual([starting.status, starting.startedAt], ["starting", null]);
        yield* cancel(reply);
        assert.deepEqual(yield* askStates, [["open", undefined]]);
        yield* Deferred.succeed(loaded, undefined);
        yield* Fiber.join(worker);
        const [turn, ...rest] = (yield* Ref.get(captured)).map((captured) => captured.text);
        assert.deepEqual(rest, []);
        assert.include(turn, "Actually, deploy now");
        assert.notInclude(turn, deploy.question);
      }).pipe(Effect.provide(layerWith(slowThreads)));
    }),
);

it.effect(
  "a reply whose turn failed to start reaches the next turn with the question it answers",
  () =>
    Effect.gen(function* () {
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const capturing = makeCapturingCodexAdapter(captured, {
        response: "Deploying tonight.",
        modelSelection: { instanceId, model: "gpt-5.1-codex" },
      });
      let refuse = true;
      const failsOnce: ProviderAdapter.ProviderAdapter["Service"] = {
        ...capturing,
        openSession: (input) =>
          Effect.map(capturing.openSession(input), (session) => ({
            ...session,
            startTurn: (turn) => {
              if (!refuse) return session.startTurn(turn);
              refuse = false;
              return Effect.fail(
                new ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: turn.threadId,
                  providerThreadId: turn.providerThread.id,
                  runId: turn.runId,
                  refusedBeforePrompt: true,
                }),
              );
            },
          })),
      };
      yield* Effect.gen(function* () {
        const reactor = yield* LostQuestionAsks.LostQuestionAsks;
        const { failed } = yield* queueReplyBehind("next");
        yield* reactor.handle(failed);
        yield* queueReply("later", undefined, "And tell the testers");
        yield* deliver("reply");
        assert.equal((yield* runOf("reply")).status, "failed");
        yield* deliver("later");
        const [turn, ...rest] = (yield* Ref.get(captured)).map((captured) => captured.text);
        assert.deepEqual(rest, []);
        assert.include(turn, "Tonight, please");
        assert.include(turn, "And tell the testers");
        // Once, with the missed reply, and not with the reply this turn sends.
        assert.equal(turn?.split(quotedElsewhere).length, 2);
        assert.notInclude(turn?.slice(turn.indexOf("User message:")), deploy.question);
      }).pipe(Effect.provide(layerWith(failsOnce)));
    }),
);

const mentions = Array.from({ length: 200 }, (_, index) => ({
  version: 1 as const,
  kind: "mention" as const,
  contextId: ComposerContextId.make(`mention_${index}`),
  label: `file-${index}.ts`,
  path: `src/file-${index}.ts`,
}));

it.effect.each([
  { name: "text alone", context: undefined },
  { name: "its own context", context: { version: 1 as const, records: [] } },
  { name: "200 context records", context: { version: 1 as const, records: mentions } },
])("an edited reply runs with the question it answers ($name)", ({ context }) =>
  withAgent((turns) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const { failed, reply } = yield* queueReplyBehind("next");
      yield* reactor.handle(failed);
      yield* editQueued(reply, "Tonight at 22:00, please", context);
      const edited = yield* messageOf("reply");
      assert.equal(edited.text, "Tonight at 22:00, please");
      assert.deepEqual(edited.context, context);
      assert.deepEqual(yield* askStates, [["answered", MessageId.make("reply")]]);
      yield* deliver("reply");
      const [turn] = yield* turns;
      assert.include(turn, "Tonight at 22:00, please");
      assert.include(turn, quotedElsewhere);
    }),
  ),
);

it.effect.each([
  { name: "passes the question to the next reply", later: true },
  { name: "opens the question again without one", later: false },
])("editing the answering reply into a command $name", ({ later }) =>
  withAgent((turns) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const { failed, reply } = yield* queueReplyBehind("next");
      yield* reactor.handle(failed);
      if (later) yield* queueReply("later", undefined, "Actually, deploy now");
      yield* editQueued(reply, "/goal ship the fix");
      const command = yield* messageOf("reply");
      assert.equal(command.text, "/goal ship the fix");
      assert.isUndefined(command.context);
      if (!later) {
        assert.deepEqual(yield* askStates, [["open", undefined]]);
        return;
      }
      assert.deepEqual(yield* askStates, [["answered", MessageId.make("later")]]);
      yield* deliver("later");
      const [turn] = yield* turns;
      assert.include(turn, "Actually, deploy now");
      assert.include(turn, quotedElsewhere);
    }),
  ),
);

it.effect.each([
  { name: "written while the question was open", late: false },
  { name: "queued before the question landed", late: true },
])("a reply with 200 context records, $name, runs with the question", ({ late }) =>
  withAgent((turns) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const { failed } = yield* failBehind();
      if (!late) yield* reactor.handle(failed);
      yield* queueReply("reply", { version: 1, records: mentions });
      if (late) yield* reactor.handle(failed);
      assert.deepEqual(yield* askStates, [["answered", MessageId.make("reply")]]);
      const reply = yield* messageOf("reply");
      assert.equal(reply.text, "Tonight, please");
      assert.deepEqual(reply.context?.records, mentions);
      yield* deliver("reply");
      const [turn] = yield* turns;
      assert.include(turn, quotedElsewhere);
    }),
  ),
);

it.effect.each([
  { name: "late", question: "late" as const },
  { name: "already raised", question: "open" as const },
])("only the reply that answers the question ($name) brings it to the agent", ({ question }) =>
  withAgent((turns) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const { failed } = yield* failBehind();
      if (question === "open") yield* reactor.handle(failed);
      yield* queueReply("reply");
      if (question === "late") yield* reactor.handle(failed);
      yield* queueReply("after", undefined, "And tell the testers");
      assert.deepEqual(yield* askStates, [["answered", MessageId.make("reply")]]);
      yield* deliver("reply");
      yield* deliver("after");
      const [first, second, ...rest] = yield* turns;
      assert.deepEqual(rest, []);
      assert.include(first, quotedElsewhere);
      assert.include(second, "And tell the testers");
      assert.notInclude(second, deploy.question);
    }),
  ),
);

it.effect("a reply sent from the lost question's ask runs as its answer, with the question", () =>
  withAgent((turns) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const { failed } = yield* failBehind();
      yield* reactor.handle(failed);
      const [ask] = yield* threadAsks;
      const reply = askReplyMessage(ask!, "Now");
      yield* queueReply("option", reply.context, reply.text);
      const message = yield* messageOf("option");
      assert.equal(message.text, reply.text);
      const [record] = reply.context.records as ReadonlyArray<AskReplyContextRecord>;
      assert.deepEqual(message.context?.records, [{ ...record!, status: "open" }]);
      yield* deliver("option");
      const [turn] = yield* turns;
      assert.include(turn, quotedFromAsk);
      assert.notInclude(turn, "was still open when the user wrote this");
    }),
  ),
);

const lastMessage = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  return (yield* projections.getThreadProjection(threadId)).messages.at(-1);
});

it.effect(
  "a reply typed into the thread answers the lost question alone and stays as the user wrote it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* end(yield* askQuestion(), { request: sessionFailed, run: "failed" });
      yield* orchestrator.dispatch({
        type: "thread.ask.raise",
        commandId: CommandId.make("raise-page"),
        threadId,
        askId: ThreadAskId.make("page"),
        source: { type: "page", renderId: "render-1" },
        text: "Pick a layout",
      });
      yield* TestClock.adjust("1 minute");
      yield* send("reply", undefined, "Tonight, please");
      const message = yield* lastMessage;
      assert.equal(message?.text, "Tonight, please");
      assert.isUndefined(message?.context);
      assert.deepEqual(
        (yield* threadAsks).map((ask) => [ask.id, ask.status, ask.answeredBy]),
        [
          [askId, "answered", MessageId.make("reply")],
          [ThreadAskId.make("page"), "open", undefined],
        ],
      );
      // It binds to no ask, so it is the user's latest word.
      assert.equal((yield* projections.getLatestUserReply(threadId))?.id, MessageId.make("reply"));
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a compaction sent ahead of the reply stays a command and leaves the reply to answer",
  () =>
    Effect.gen(function* () {
      yield* end(yield* askQuestion(), { request: sessionFailed, run: "failed" });
      yield* TestClock.adjust("1 minute");
      yield* send("compact", undefined, "/compact");
      const compact = yield* lastMessage;
      assert.equal(compact?.text, "/compact");
      assert.isUndefined(compact?.context);
      assert.deepEqual(yield* askStates, [["open", undefined]]);
      yield* send("reply", undefined, "Tonight, please");
      assert.isUndefined((yield* lastMessage)?.context);
      assert.deepEqual(yield* askStates, [["answered", MessageId.make("reply")]]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("several questions ask as one, and the reply quotes them all", () =>
  Effect.gen(function* () {
    const second: OrchestrationV2UserInputQuestion = {
      id: "notify",
      header: "Notify",
      question: "Tell the beta testers?",
      options: [
        { label: "Yes", description: "Post in the beta channel" },
        { label: "No", description: "Stay quiet" },
      ],
      multiSelect: true,
    };
    yield* end(yield* askQuestion([deploy, second]), { request: sessionFailed, run: "failed" });
    const [ask] = yield* threadAsks;
    assert.equal(ask?.text, deploy.question);
    assert.isUndefined(ask?.options);
    assert.equal(ask?.why, "The agent's session ended; answer its 2 questions to resume.");
    assert.equal(
      ask?.lostQuestion?.question,
      [
        `1. Deploy: ${deploy.question}`,
        "   Options: Now (Restart T3 on srv-2 at once); Tonight (Deploy at 22:00)",
        "2. Notify: Tell the beta testers?",
        "   Options (any number): Yes (Post in the beta channel); No (Stay quiet)",
      ].join("\n"),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a long description shortens, and every question and choice stays whole", () =>
  Effect.gen(function* () {
    const essay = "Restart T3 on srv-2 at once. ".padEnd(4_000, "It drops every open session. ");
    const second: OrchestrationV2UserInputQuestion = {
      id: "notify",
      header: "Notify",
      question: "Tell the beta testers?",
      options: [
        { label: "Yes", description: "Post in the beta channel" },
        { label: "No", description: "Stay quiet" },
      ],
    };
    const restart = { ...deploy, options: [{ label: "Now", description: essay }] };
    yield* end(yield* askQuestion([restart, second]), { request: sessionFailed, run: "failed" });
    const quote = (yield* threadAsks)[0]?.lostQuestion?.question ?? "";
    // Only as much as the limit needs.
    assert.isAtLeast(quote.length, 3_990);
    assert.isAtMost(quote.length, 4_000);
    assert.match(
      quote,
      /^1\. Deploy: .+\n {3}Options: Now \(Restart T3 on srv-2 at once\. .+…\)\n/,
    );
    assert.isTrue(
      quote.endsWith(
        [
          "2. Notify: Tell the beta testers?",
          "   Options: Yes (Post in the beta channel); No (Stay quiet)",
        ].join("\n"),
      ),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "descriptions go when not one character of each fits, and every question stays whole",
  () =>
    Effect.gen(function* () {
      const notify: OrchestrationV2UserInputQuestion = {
        id: "notify",
        header: "Notify",
        question: "Tell the beta testers?",
        options: [
          { label: "Yes", description: "Post in the beta channel" },
          { label: "No", description: "Stay quiet" },
        ],
      };
      const rest = [
        "   Options: Now; Tonight",
        "2. Notify: Tell the beta testers?",
        "   Options: Yes; No",
      ].join("\n");
      // Questions and labels alone take 3,995 characters, so even "(…)" for each choice is too many.
      const question = deploy.question.padEnd(
        3_995 - "1. Deploy: ".length - "\n".length - rest.length,
        " Every open session drops.",
      );
      yield* end(yield* askQuestion([{ ...deploy, question }, notify]), {
        request: sessionFailed,
        run: "failed",
      });
      const quote = (yield* threadAsks)[0]?.lostQuestion?.question;
      assert.equal(quote, `1. Deploy: ${question}\n${rest}`);
      assert.lengthOf(quote!, 3_995);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a choice too long to send whole leaves the ask without choices", () =>
  Effect.gen(function* () {
    const shared = "Restart T3 on srv-2 at once and tell the beta testers in the channel";
    const restart: OrchestrationV2UserInputQuestion = {
      ...deploy,
      options: [
        { label: `${shared} first`, description: "Announce, then restart" },
        { label: `${shared} afterwards`, description: "Restart, then announce" },
      ],
    };
    yield* end(yield* askQuestion([restart]), { request: sessionFailed, run: "failed" });
    const [ask] = yield* threadAsks;
    assert.isUndefined(ask?.options);
    assert.include(ask?.lostQuestion?.question, `${shared} afterwards (Restart, then announce)`);
  }).pipe(Effect.provide(layerTest)),
);
it.effect("a reply to an ask the thread no longer keeps gets no lost question's quote", () =>
  Effect.gen(function* () {
    yield* end(yield* askQuestion(), { request: sessionFailed, run: "failed" });
    const gone = askReplyMessage({ id: ThreadAskId.make("pruned"), text: "Merge it?" }, "Yes");
    yield* TestClock.adjust("1 minute");
    yield* send("to-pruned", gone.context, gone.text);
    const message = yield* lastMessage;
    assert.equal(message?.text, gone.text);
    const [record] = gone.context.records as ReadonlyArray<AskReplyContextRecord>;
    assert.deepEqual(message?.context?.records, [{ ...record!, status: "missing" }]);
    assert.deepEqual(
      (yield* threadAsks).map((ask) => ask.status),
      ["open"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("answering one of two lost questions from its ask leaves the other open", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const asked = yield* askQuestion();
    yield* end(asked, { request: sessionFailed, run: "failed" });
    const otherRequest = RuntimeRequestId.make("request:other-question");
    const otherAsk = LostQuestionAsks.lostQuestionAskId(otherRequest);
    yield* orchestrator.dispatch({
      type: "thread.ask.raise",
      commandId: CommandId.make("raise-other"),
      threadId,
      askId: otherAsk,
      source: { type: "turn_end", runId: asked.run.id },
      text: "Tell the beta testers?",
      lostQuestion: { requestId: otherRequest, question: "Tell the beta testers?" },
    });
    const [ask] = yield* threadAsks;
    const reply = askReplyMessage(ask!, "Now");
    yield* TestClock.adjust("1 minute");
    yield* send("option", reply.context, reply.text);
    const records = (yield* lastMessage)?.context?.records ?? [];
    assert.deepEqual(
      records.map((record) => (record as { readonly askId?: string }).askId),
      [ask!.id],
    );
    assert.deepEqual(
      (yield* threadAsks).map((ask) => [ask.id, ask.status]),
      [
        [ask!.id, "answered"],
        [otherAsk, "open"],
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an archived thread's lost question stays away after unarchiving and a restart", () =>
  Effect.gen(function* () {
    const reactor = yield* LostQuestionAsks.LostQuestionAsks;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const asked = yield* askQuestion();
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId,
    });
    yield* end(asked, { request: sessionFailed, run: "failed" });
    yield* reactor.reconcile;
    yield* orchestrator.dispatch({
      type: "thread.unarchive",
      commandId: CommandId.make("unarchive"),
      threadId,
    });
    yield* reactor.reconcile;
    assert.deepEqual(yield* threadAsks, []);
  }).pipe(Effect.provide(layerTest)),
);
/** The question and its run end as `ending` leaves them, and the server dies before the raise. */
const crashBeforeRaise = (ending: Ending) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const asked = yield* askQuestion();
    yield* TestClock.adjust("1 minute");
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:request-ended"),
      type: "runtime-request.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: { ...asked.request, resolvedAt: now, ...ending.request },
    });
    yield* projections.apply({
      id: EventId.make("event:run-ended"),
      type: "run.updated",
      threadId,
      runId: asked.run.id,
      occurredAt: now,
      payload: { ...asked.run, status: ending.run, completedAt: now },
    });
  });

it.effect.each([
  { name: "after its run failed", ending: { request: sessionFailed, run: "failed" } },
  // The restart's recovery cancels the run the failure never reached.
  { name: "before its run failed", ending: { request: turnFailed, run: "cancelled" } },
] satisfies ReadonlyArray<{ name: string; ending: Ending }>)(
  "a restart raises a question a crash lost $name, once",
  ({ ending }) =>
    Effect.gen(function* () {
      const reactor = yield* LostQuestionAsks.LostQuestionAsks;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* crashBeforeRaise(ending);
      assert.deepEqual(yield* threadAsks, []);
      yield* reactor.reconcile;
      assert.deepEqual(
        (yield* threadAsks).map((ask) => [ask.id, ask.status]),
        [[LostQuestionAsks.lostQuestionAskId(requestId), "open"]],
      );
      yield* orchestrator.dispatch({
        type: "thread.ask.dismiss",
        commandId: CommandId.make("dismiss"),
        threadId,
      });
      yield* reactor.reconcile;
      assert.deepEqual(
        (yield* threadAsks).map((ask) => ask.status),
        ["dismissed"],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a restart raises nothing for a question the agent withdrew", () =>
  Effect.gen(function* () {
    const reactor = yield* LostQuestionAsks.LostQuestionAsks;
    yield* crashBeforeRaise({ request: { status: "cancelled" }, run: "failed" });
    yield* reactor.reconcile;
    assert.deepEqual(yield* threadAsks, []);
  }).pipe(Effect.provide(layerTest)),
);
