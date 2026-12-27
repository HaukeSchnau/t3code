import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { AskReplyContextRecord } from "@t3tools/contracts/composerContext";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadAskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ApnsProvider from "../agentAwareness/ApnsProvider.ts";
import * as ThreadControl from "./ThreadControl.ts";

const environmentId = EnvironmentId.make("environment:thread-control");
const isAskReply = Schema.is(AskReplyContextRecord);
const projectId = ProjectId.make("project:thread-control");
const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadControl.layer.pipe(
  Layer.provideMerge(ThreadManagementService.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-control" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
      CommandReceiptStore.layer,
      ProjectStore.layer,
      ServerSettings.layerTest(),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      NodeCrypto.layer,
    ),
  ),
  Layer.provideMerge(layerDatabase),
);

const question = (
  id: string,
  overrides: Partial<OrchestrationV2UserInputQuestion> = {},
): OrchestrationV2UserInputQuestion => ({
  id,
  header: "Runner",
  question: "Which test runner?",
  options: [
    { label: "Vitest", description: "Fast", value: "vitest" },
    { label: "Jest", description: "Familiar" },
  ],
  ...overrides,
});

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make(`project:${threadId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(now),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Fork",
        workspaceRoot: "/tmp/thread-control",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    });
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: "Pick a runner",
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const startRun = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`start:${threadId}`),
      threadId,
      messageId: MessageId.make(`start:${threadId}`),
      text: "Set up tests",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
  });

const write = (threadId: ThreadId, events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: events.map(
        (event, index) =>
          ({
            ...event,
            id: EventId.make(
              `seed:${threadId}:${event.type}:${"id" in event.payload ? event.payload.id : index}`,
            ),
          }) as OrchestrationV2DomainEvent,
      ),
    });
  });

/**
 * A running thread with a pending runtime request: a question with its turn item, or an approval.
 * Message-capability questions don't block the run; live ones do but can't be answered here.
 */
const seedPendingRequest = (
  threadId: ThreadId,
  request: { readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion> } | "approval",
  capability: "message" | "live" = "message",
) =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    const run = yield* startRun(threadId);
    const now = yield* DateTime.now;
    const requestId = RuntimeRequestId.make(`request:${threadId}`);
    yield* write(threadId, [
      {
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: request === "approval" ? "command" : "user_input",
          status: "pending",
          responseCapability:
            capability === "message"
              ? { type: "message" }
              : { type: "live", providerSessionId: ProviderSessionId.make("session:unused") },
          createdAt: now,
          resolvedAt: null,
        },
      },
      ...(request === "approval"
        ? []
        : [
            {
              type: "turn-item.updated" as const,
              threadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`item:${threadId}`),
                type: "user_input_request" as const,
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 10,
                status: "running" as const,
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId,
                questions: request.questions,
              },
            },
          ]),
    ]);
    return requestId;
  });

const projection = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.getThreadProjection(threadId),
  );

it.effect("answers a single question with the option the reply names, once per reply id", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const threadId = ThreadId.make("thread:answer");
    const requestId = yield* seedPendingRequest(threadId, {
      questions: [question("runner", { allowCustomAnswer: false })],
    });

    const reply = { threadId, replyId: "reply-1", text: "Vitest please" };
    assert.deepEqual(yield* control.reply(reply), { outcome: "answered" });
    const answered = (yield* projection(threadId)).runtimeRequests.find(
      (request) => request.id === requestId,
    );
    assert.equal(answered?.status, "resolved");
    assert.deepEqual(answered?.answers, { runner: "vitest" });

    // The question is gone now; a retry must not turn the text into a new message.
    const messages = (yield* projection(threadId)).messages.length;
    assert.deepEqual(yield* control.reply(reply), { outcome: "already_delivered" });
    assert.equal((yield* projection(threadId)).messages.length, messages);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects replies the notification can't deliver", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const cases = [
      ["approval", "approval", "approval_pending"],
      [
        "closed-question",
        { questions: [question("runner", { allowCustomAnswer: false })] },
        "no_matching_option",
      ],
      [
        "two-questions",
        { questions: [question("runner"), question("watch", { question: "Watch mode?" })] },
        "question_needs_client",
      ],
    ] as const;
    for (const [name, request, reason] of cases) {
      const threadId = ThreadId.make(`thread:${name}`);
      yield* seedPendingRequest(threadId, request);
      assert.deepEqual(
        yield* control.reply({ threadId, replyId: `reply:${name}`, text: "Mocha" }),
        { outcome: "rejected", reason },
      );
      const shell = yield* Effect.flatMap(ThreadManagementService.ThreadManagementService, (t) =>
        t.getThreadShell(threadId),
      );
      assert.equal(shell?.pendingRuntimeRequest?.id, RuntimeRequestId.make(`request:${threadId}`));
    }
  }).pipe(Effect.provide(layerTest)),
);

// The shell summarizes only the newest pending request; replies must still see the others.
it.effect("rejects a reply while another request waits behind the newest question", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const cases = [
      ["older-approval", "command", "approval_pending"],
      ["second-question", "user_input", "question_needs_client"],
    ] as const;
    for (const [name, kind, reason] of cases) {
      const threadId = ThreadId.make(`thread:${name}`);
      yield* seedPendingRequest(threadId, { questions: [question("runner")] });
      const run = (yield* projection(threadId)).runs.at(-1)!;
      const now = yield* DateTime.now;
      const earlier = DateTime.subtract(now, { minutes: 1 });
      yield* write(threadId, [
        {
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make(`other:${threadId}`),
            nodeId: run.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind,
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: earlier,
            resolvedAt: null,
          },
        },
      ]);
      assert.deepEqual(
        yield* control.reply({ threadId, replyId: `reply:${name}`, text: "Vitest" }),
        { outcome: "rejected", reason },
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("sends a reply to an idle thread as its next message, once per reply id", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const threadId = ThreadId.make("thread:sent");
    yield* createThread(threadId);

    const reply = { threadId, replyId: "reply-2", text: "Run the tests first" };
    assert.deepEqual(yield* control.reply(reply), { outcome: "sent" });
    assert.deepEqual(yield* control.reply(reply), { outcome: "already_delivered" });
    const { messages, runs } = yield* projection(threadId);
    assert.deepEqual(
      messages.map((message) => [message.role, message.text, message.creationSource]),
      [["user", "Run the tests first", "mobile"]],
    );
    assert.equal(runs.length, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("delivers a reply from each alert that took the thread's one notification", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:one-notification");
    yield* createThread(threadId);
    const askId = ThreadAskId.make("page:render-1");
    yield* orchestrator.dispatch({
      type: "thread.ask.raise",
      commandId: CommandId.make("raise"),
      threadId,
      askId,
      source: { type: "page", renderId: "render-1" },
      text: "Approve the npm release?",
    });
    // The phone names a reply by its notification, which all of a thread's alerts share.
    const from = (subjectId: string) => {
      const { askId: token } = ApnsProvider.makeNotificationPayload({
        title: "",
        body: "",
        environmentId: "environment",
        threadId,
        deepLink: "/",
        subjectId,
      });
      return { threadId, replyId: "thread-notification", text: "Go on", askId: token };
    };
    for (const subjectId of ["run:one", "run:two", `remind:ask:${askId}`]) {
      assert.deepEqual(yield* control.reply(from(subjectId)), { outcome: "sent" });
      assert.deepEqual(yield* control.reply(from(subjectId)), { outcome: "already_delivered" });
    }
    const { messages, thread } = yield* projection(threadId);
    assert.sameDeepMembers(
      messages.map((message) => (message.context?.records ?? []).map((record) => record.kind)),
      [[], [], ["ask"]],
    );
    assert.deepEqual(
      thread.asks?.map((ask) => ask.status),
      ["answered"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a reply from a notification never answers a question it was not about", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    // Each notification's subject, then whether the phone hears that it had ended.
    const cases = [
      ["request:replaced", true],
      ["remind:request:replaced", true],
      ["run:done", false],
      ["guest:hello", false],
    ] as const;
    for (const [subjectId, ended] of cases) {
      const threadId = ThreadId.make(`thread:${subjectId}`);
      const current = yield* seedPendingRequest(threadId, { questions: [question("runner")] });
      const { askId } = ApnsProvider.makeNotificationPayload({
        title: "",
        body: "",
        environmentId: "environment",
        threadId,
        deepLink: "/",
        subjectId,
      });
      const reply = { threadId, replyId: "thread-notification", text: "Vitest", askId };
      assert.deepEqual(yield* control.reply(reply), {
        outcome: "sent",
        ...(ended ? { olderAsk: true } : {}),
      });
      const { runtimeRequests, messages } = yield* projection(threadId);
      assert.equal(runtimeRequests.find(({ id }) => id === current)?.status, "pending");
      assert.include(messages.at(-1)?.text, "Vitest");
      assert.equal(messages.at(-1)?.text === "Vitest", !ended);
    }
    // From the question's own notification it is the answer.
    const threadId = ThreadId.make("thread:own-question");
    const own = yield* seedPendingRequest(threadId, { questions: [question("runner")] });
    const answer = { threadId, replyId: "own", text: "Vitest", askId: `alert:request:${own}` };
    assert.deepEqual(yield* control.reply(answer), { outcome: "answered" });
    assert.deepEqual(yield* control.reply(answer), { outcome: "already_delivered" });
    // A side chat's question alerts on its parent; the answer goes to the side chat.
    const parentId = ThreadId.make("thread:parent-of-side-chat");
    yield* createThread(parentId);
    const chatId = ThreadId.make("thread:side-chat");
    const asked = yield* seedPendingRequest(chatId, { questions: [question("runner")] });
    assert.deepEqual(
      yield* control.reply({
        threadId: parentId,
        replyId: "parent",
        text: "Vitest",
        askId: `alert:request:${asked}`,
      }),
      { outcome: "answered" },
    );
    const { runtimeRequests } = yield* projection(chatId);
    assert.deepEqual(runtimeRequests[0]?.answers, { runner: "vitest" });
    assert.lengthOf((yield* projection(parentId)).messages, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a reply to a Done or a guest leaves the lost questions that came up since open", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    for (const subjectId of ["run:done", "guest:hello", "run:failed@1000"]) {
      const threadId = ThreadId.make(`thread:lost:${subjectId}`);
      yield* createThread(threadId);
      const { thread } = yield* projection(threadId);
      const now = yield* DateTime.now;
      const lost = (id: string, failedAt: number) => ({
        id: ThreadAskId.make(`lost_question:${id}`),
        source: { type: "turn_end" as const, runId: RunId.make("failed") },
        text: `Decide ${id}?`,
        raisedAt: DateTime.formatIso(now),
        status: "open" as const,
        lostQuestion: {
          requestId: RuntimeRequestId.make(id),
          question: `Decide ${id}?`,
          failedAt: DateTime.formatIso(DateTime.makeUnsafe(failedAt)),
        },
      });
      yield* write(threadId, [
        {
          type: "thread.asks-updated",
          threadId,
          occurredAt: now,
          // The failure's own notification stood for the first.
          payload: { ...thread, asks: [lost("q1", 1_000), lost("q2", 2_000)] },
        },
      ]);
      const failed = subjectId.startsWith("run:failed");
      const reply = { threadId, replyId: "n", text: "Yes", askId: `alert:${subjectId}` };
      assert.deepEqual(yield* control.reply(reply), {
        outcome: "sent",
        ...(failed ? {} : { olderAsk: true }),
      });
      assert.deepEqual(
        (yield* projection(threadId)).thread.asks?.map((ask) => ask.status),
        [failed ? "answered" : "open", "open"],
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a reply to a secret card never reaches the chat", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const threadId = ThreadId.make("thread:secret-card");
    yield* createThread(threadId);
    const run = yield* startRun(threadId);
    const now = yield* DateTime.now;
    yield* write(threadId, [
      {
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("card"),
          type: "secret_request",
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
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
          label: "Token",
          reason: "Testing",
          secretStatus: "pending",
        },
      },
    ]);
    // Named by its alert, and by the digest an older server's alert had.
    for (const reply of [
      { replyId: "thread-notification", askId: "alert:request:card" },
      { replyId: ApnsProvider.apnsCollapseId("request:card") },
    ]) {
      assert.deepEqual(yield* control.reply({ threadId, text: "hunter2", ...reply }), {
        outcome: "rejected",
        reason: "question_needs_client",
      });
    }
    assert.deepEqual(
      (yield* projection(threadId)).messages.map((message) => message.text),
      ["Set up tests"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a reply from before alerts named themselves answers only the one thing it showed", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const cases = [
      ["the question it showed", "own", false, "answered"],
      ["one that came up since", "request:earlier", false, "sent"],
      ["one beside another ask", "own", true, "sent"],
    ] as const;
    for (const [name, shown, besideAsk, outcome] of cases) {
      const threadId = ThreadId.make(`thread:${name}`);
      const requestId = yield* seedPendingRequest(threadId, { questions: [question("runner")] });
      if (besideAsk) {
        yield* orchestrator.dispatch({
          type: "thread.ask.raise",
          commandId: CommandId.make("raise:beside"),
          threadId,
          askId: ThreadAskId.make("page:beside"),
          source: { type: "page", renderId: "beside" },
          text: "Release it?",
        });
      }
      const replyId = ApnsProvider.apnsCollapseId(shown === "own" ? `request:${requestId}` : shown);
      const result = yield* control.reply({ threadId, replyId, text: "Vitest" });
      assert.equal(result.outcome, outcome, name);
      const { runtimeRequests } = yield* projection(threadId);
      assert.equal(runtimeRequests[0]?.status, outcome === "answered" ? "resolved" : "pending");
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("binds a reply from an ask's notification to that ask, also once it ended", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:ask-reply");
    yield* createThread(threadId);
    const askId = ThreadAskId.make("page:render-1");
    for (const [index, renderId] of ["render-1", "render-2"].entries()) {
      yield* orchestrator.dispatch({
        type: "thread.ask.raise",
        commandId: CommandId.make(`raise:${index}`),
        threadId,
        askId: ThreadAskId.make(`page:${renderId}`),
        source: { type: "page", renderId },
        text: renderId === "render-1" ? "Approve the npm release?" : "Pick a look",
      });
    }
    yield* orchestrator.dispatch({
      type: "thread.ask.dismiss",
      commandId: CommandId.make("dismiss:1"),
      threadId,
      askId,
    });

    assert.deepEqual(
      yield* control.reply({ threadId, replyId: "reply-ask", text: "Yes, approve", askId }),
      { outcome: "sent", olderAsk: true },
    );
    const { messages, thread } = yield* projection(threadId);
    assert.match(
      messages[0]?.text ?? "",
      /^\[Answer to: Approve the npm release\?\]\(t3-context:\/\/v1\/ask\/.+\) Yes, approve$/,
    );
    const records = messages[0]?.context?.records ?? [];
    assert.equal(records.length, 1);
    const bound = records.find((record) => record.kind === "ask");
    assert.deepEqual(bound === undefined ? undefined : { ...bound, contextId: "" }, {
      version: 1,
      kind: "ask",
      contextId: "",
      label: "Answer to: Approve the npm release?",
      askId,
      text: "Approve the npm release?",
      question: "Approve the npm release?",
      status: "dismissed",
    });
    // It answers the older ask only, so the newer one still waits.
    assert.deepEqual(
      thread.asks?.map((ask) => [ask.id, ask.status]),
      [
        [askId, "dismissed"],
        [ThreadAskId.make("page:render-2"), "open"],
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("sends a reply from an ask's notification to that ask, not to a newer question", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:ask-over-question");
    const requestId = yield* seedPendingRequest(threadId, { questions: [question("runner")] });
    const askId = ThreadAskId.make("page:render-1");
    yield* orchestrator.dispatch({
      type: "thread.ask.raise",
      commandId: CommandId.make("raise:question"),
      threadId,
      askId,
      source: { type: "page", renderId: "render-1" },
      text: "Approve the npm release?",
    });

    assert.deepEqual(
      yield* control.reply({ threadId, replyId: "reply-over-question", text: "Vitest", askId }),
      { outcome: "sent" },
    );
    const { runtimeRequests, messages } = yield* projection(threadId);
    assert.equal(runtimeRequests.find((request) => request.id === requestId)?.status, "pending");
    assert.match(messages.at(-1)?.text ?? "", /Vitest$/);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("answers a page's ask only with the whole question the notification showed", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:ask-line-changed");
    yield* createThread(threadId);
    // The page's first version raised it.
    const askId = ThreadAskId.make("page:v0");
    const about = "The checks have passed and the team signed off on the new deployment. ".repeat(
      2,
    );
    const [staging, production] = [`${about}Release to staging?`, `${about}Release to production?`];
    // The page changes its ask's end after the notification went out; the ask keeps its id.
    for (const [index, text] of [staging, production].entries()) {
      yield* orchestrator.dispatch({
        type: "thread.ask.raise",
        commandId: CommandId.make(`raise:line-${index}`),
        threadId,
        askId: ThreadAskId.make(`page:v${index}`),
        source: { type: "page", renderId: "render-1" },
        text,
      });
    }
    // Both notifications had the thread's one place, and so one reply id.
    const reply = {
      threadId,
      replyId: "thread-notification",
      text: "Yes, approve",
      askId: `alert:ask:${askId}`,
      askText: staging,
    };

    assert.deepEqual(yield* control.reply(reply), {
      outcome: "sent",
      olderAsk: true,
    });
    const { messages, thread } = yield* projection(threadId);
    const bound = messages.at(-1)?.context?.records.find(isAskReply);
    assert.deepEqual([bound?.question, bound?.status], [staging, "replaced"]);
    assert.deepEqual(
      thread.asks?.map((ask) => [ask.id, ask.status]),
      [[askId, "open"]],
    );
    // The line it shows now answers it.
    yield* control.reply({ ...reply, askText: production });
    assert.deepEqual(
      (yield* projection(threadId)).thread.asks?.map((ask) => [ask.id, ask.status]),
      [[askId, "answered"]],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("binds a reply to an ask the thread no longer keeps, and says so on a retry", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const threadId = ThreadId.make("thread:ask-gone");
    yield* createThread(threadId);
    const reply = {
      threadId,
      replyId: "reply-gone",
      text: "Yes",
      askId: ThreadAskId.make("turn_end:run-gone"),
      askText: "Rotate the registry token?",
    };

    assert.deepEqual(yield* control.reply(reply), { outcome: "sent", olderAsk: true });
    const bound = (yield* projection(threadId)).messages.at(-1)?.context?.records.find(isAskReply);
    assert.deepEqual(bound === undefined ? undefined : [bound.text, bound.status], [
      "Rotate the registry token?",
      "missing",
    ]);
    // A retry after a lost response reports the same older ask.
    assert.deepEqual(yield* control.reply(reply), {
      outcome: "already_delivered",
      olderAsk: true,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stops a running thread and reports a missing one", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const threadId = ThreadId.make("thread:stop");
    yield* createThread(threadId);
    yield* startRun(threadId);

    yield* control.stop(threadId);
    assert.deepEqual(
      (yield* projection(threadId)).runs.map((run) => run.status),
      ["interrupted"],
    );

    const missing = yield* Effect.flip(control.stop(ThreadId.make("thread:missing")));
    assert.equal(missing._tag, "ThreadControlThreadNotFoundError");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("summarizes one thread with its question and the agent's latest words", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const threadId = ThreadId.make("thread:glance");
    yield* seedPendingRequest(threadId, { questions: [question("runner")] }, "live");
    const run = (yield* projection(threadId)).runs.at(-1)!;
    const now = yield* DateTime.now;
    yield* write(threadId, [
      {
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: MessageId.make("message:agent"),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          role: "assistant",
          text: "## Plan\n\nI'll add **Vitest** and a `test` script.\n\n```sh\npnpm add vitest\n```",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        },
      },
    ]);

    const glance = yield* control.getGlance(threadId);
    assert.deepInclude(glance, {
      environmentId,
      threadId,
      projectTitle: "Fork",
      threadTitle: "Pick a runner",
      modelTitle: "gpt-5.4",
      phase: "waiting_for_input",
      excerpt: "Plan I'll add Vitest and a test script.",
      question: { text: "Which test runner?", options: ["Vitest", "Jest"], allowsFreeText: true },
      canStop: true,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("shows a subagent's approval as its parent's wait, as the list does", () =>
  Effect.gen(function* () {
    const control = yield* ThreadControl.ThreadControl;
    const parentId = ThreadId.make("thread:parent");
    const childId = ThreadId.make("thread:subagent");
    yield* createThread(parentId);
    const parent = (yield* projection(parentId)).thread;
    yield* write(childId, [
      {
        type: "thread.created",
        threadId: childId,
        occurredAt: parent.createdAt,
        payload: {
          ...parent,
          id: childId,
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        },
      },
    ]);
    const run = yield* startRun(childId);
    const now = yield* DateTime.now;
    yield* write(childId, [
      {
        type: "runtime-request.updated",
        threadId: childId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:subagent"),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      },
    ]);

    // Not a free-text reply, which would message the parent and leave the approval waiting.
    assert.equal((yield* control.getGlance(parentId)).phase, "waiting_for_approval");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lists threads that need the user or work, then the last day's unsettled results", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:list-base");
    yield* createThread(threadId);
    const base = (yield* Effect.flatMap(ThreadManagementService.ThreadManagementService, (t) =>
      t.getThreadShell(threadId),
    ))!;
    const now = DateTime.makeUnsafe("2026-10-26T12:00:00.000Z");
    const hoursAgo = (hours: number) => DateTime.subtract(now, { hours });
    const shell = (
      id: string,
      hours: number,
      overrides: Partial<OrchestrationV2ThreadShell>,
    ): OrchestrationV2ThreadShell => ({
      ...base,
      id: ThreadId.make(id),
      title: id,
      updatedAt: hoursAgo(hours),
      ...overrides,
    });
    const pending = (kind: "user_input" | "command") => ({
      id: RuntimeRequestId.make(`request:${kind}`),
      kind,
      createdAt: now,
    });

    const list = ThreadControl.buildThreadGlanceList({
      environmentId,
      projects: [{ id: projectId, title: "Fork" }],
      nowMs: DateTime.toEpochMillis(now),
      threads: [
        shell("done-recently", 2, { status: "completed" }),
        shell("running", 1, { status: "running" }),
        shell("failed", 3, { status: "failed" }),
        shell("asks", 5, { status: "running", pendingRuntimeRequest: pending("user_input") }),
        shell("approval", 0, { status: "running", pendingRuntimeRequest: pending("command") }),
        shell("done-yesterday", 30, { status: "completed" }),
        shell("settled", 1, { status: "completed", settledOverride: "settled" }),
        shell("archived", 1, { status: "running", archivedAt: hoursAgo(1) }),
        shell("idle", 1, { status: "idle" }),
        shell("other-project", 1, { status: "running", projectId: ProjectId.make("gone") }),
        // A subagent's approval waits on its listed parent, and a guest's message waits alone.
        shell("parent", 1, { status: "running" }),
        shell("subagent", 1, {
          status: "running",
          activityRunStatus: "running",
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          },
          pendingRuntimeRequest: pending("command"),
        }),
        shell("guest", 1, {
          status: "idle",
          pendingGuestMessageCount: 1,
          pendingGuestMessageAt: DateTime.formatIso(hoursAgo(1)),
        }),
        // Snoozed with its ask, like the app icon count: back after the snooze.
        shell("snoozed-ask", 1, {
          status: "completed",
          openAsks: [
            {
              id: ThreadAskId.make("ask:snoozed"),
              source: { type: "page", renderId: "render:snoozed" },
              text: "Pick a layout",
              raisedAt: DateTime.formatIso(hoursAgo(3)),
            },
          ],
          snoozedAt: hoursAgo(2),
          snoozedUntil: DateTime.add(now, { hours: 1 }),
        }),
      ],
    });
    assert.deepEqual(
      list.threads.map((row) => [row.threadTitle, row.phase]),
      [
        ["approval", "waiting_for_approval"],
        ["parent", "waiting_for_approval"],
        ["guest", "waiting_for_input"],
        ["asks", "waiting_for_input"],
        ["failed", "failed"],
        ["running", "running"],
        ["done-recently", "completed"],
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

it("matches dictated replies to a question's options", () => {
  const runner = question("runner");
  const closed = question("runner", { allowCustomAnswer: false });
  const multi = question("runner", { multiSelect: true });
  assert.deepEqual(
    [
      ThreadControl.matchUserInputAnswer(runner, "jest."),
      ThreadControl.matchUserInputAnswer(runner, "Option 1"),
      ThreadControl.matchUserInputAnswer(runner, "two"),
      ThreadControl.matchUserInputAnswer(runner, "let's go with jest then"),
      ThreadControl.matchUserInputAnswer(runner, " Whatever is fastest "),
      ThreadControl.matchUserInputAnswer(closed, "Whatever is fastest"),
      ThreadControl.matchUserInputAnswer(multi, "vitest"),
    ],
    ["Jest", "vitest", "Jest", "Jest", "Whatever is fastest", null, ["vitest"]],
  );
});
