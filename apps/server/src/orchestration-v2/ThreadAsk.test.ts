import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  AskReplyContextRecord,
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadAskId,
  ThreadId,
  ProviderSessionId,
  ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Notification,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  askReplyMessage,
  formatComposerContextReference,
  withAskReply,
  askRepliesMessage,
  projectComposerContextForProvider,
} from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makeProviderSession } from "../../testkit/PersistenceFixtures.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for asks"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layerDigest)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-asks" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const threadId = ThreadId.make("thread:asks");
const isAskReply = Schema.is(AskReplyContextRecord);
const pageSendContext: OrchestrationMessageContext = {
  version: 1,
  records: [
    {
      version: 1,
      contextId: ComposerContextId.make("page-layouts"),
      label: "Layouts",
      kind: "html-render",
      renderId: "render:layout",
      title: "Layouts",
    },
  ],
};

const lostQuestion = {
  requestId: RuntimeRequestId.make("request:hosts"),
  question: "Delete them on those four hosts?",
};

const mentionContext: OrchestrationMessageContext = {
  version: 1,
  records: [
    {
      version: 1,
      contextId: ComposerContextId.make("mention-notes"),
      label: "notes.md",
      kind: "mention",
      path: "notes.md",
    },
  ],
};

const setup = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-asks"),
    threadId,
    projectId: ProjectId.make("project:asks"),
    title: "Pick a layout",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return orchestrator;
});

const raisePageAsk = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: string) =>
  orchestrator.dispatch({
    type: "thread.ask.raise",
    commandId: CommandId.make(`raise:${id}`),
    threadId,
    askId: ThreadAskId.make(id),
    source: { type: "page", renderId: `render:${id}` },
    text: `Pick one of 3 layouts (${id})`,
  });

const send = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: string,
  options: {
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "mcp" | "server" | "provider";
    readonly queued?: boolean;
    readonly text?: string;
    readonly context?: OrchestrationMessageContext;
    readonly scheduledTaskId?: ScheduledTaskId;
    readonly notification?: OrchestrationV2Notification;
  } = {},
) =>
  orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(id),
    text: options.text ?? `Message ${id}`,
    ...(options.context === undefined ? {} : { context: options.context }),
    ...(options.scheduledTaskId === undefined ? {} : { scheduledTaskId: options.scheduledTaskId }),
    ...(options.notification === undefined ? {} : { notification: options.notification }),
    attachments: [],
    dispatchMode: options.queued ? { type: "queue_after_active" } : { type: "defer_start" },
    createdBy: options.createdBy ?? "user",
    creationSource: options.creationSource ?? "web",
  });

const openAskIds = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const full = ProjectionStore.threadShellFromProjection(
    yield* projections.getThreadProjection(threadId),
  );
  const listed = yield* projections.getThreadShell(threadId);
  const candidates = yield* projections.getSettlementCandidates(threadId);
  const ids = (asks: ReadonlyArray<{ readonly id: string }> | undefined) =>
    (asks ?? []).map((ask) => ask.id);
  // Every shell path agrees, so lists, the thread view and auto-settle see the same asks.
  assert.deepEqual(ids(listed?.openAsks), ids(full.openAsks));
  if (candidates.length > 0) assert.deepEqual(ids(candidates[0]?.openAsks), ids(full.openAsks));
  return ids(full.openAsks);
});

/** A reply sent from the ask `raisePageAsk` raised. */
const answerTo = (id: string) =>
  askReplyMessage(
    { id: ThreadAskId.make(id), text: `Pick one of 3 layouts (${id})` },
    "The stepper",
  );

it.effect("only a reply that names an ask answers it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* raisePageAsk(orchestrator, "layout");
    assert.deepEqual(yield* openAskIds, ["layout"]);

    yield* send(orchestrator, "from-agent", { createdBy: "agent", creationSource: "mcp" });
    yield* send(orchestrator, "unrelated", { text: "What five questions?" });
    yield* send(orchestrator, "mention", { text: "", context: mentionContext });
    assert.deepEqual(yield* openAskIds, ["layout"]);

    yield* send(orchestrator, "from-user", answerTo("layout"));
    assert.deepEqual(yield* openAskIds, []);
    const ask = (yield* projections.getThread(threadId)).asks?.[0];
    assert.equal(ask?.status, "answered");
    assert.equal(ask?.answeredBy, MessageId.make("from-user"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a page's send answers its ask only with the line its version showed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    // The page tool records each version's ask before anyone sees the version.
    const version = (renderId: string, attachmentId: string, ask?: string) =>
      orchestrator.dispatch({
        type: "thread.ask.page-version",
        commandId: CommandId.make(`version:${attachmentId}`),
        threadId,
        renderId,
        attachmentId,
        ...(ask === undefined ? {} : { ask }),
      });
    // The layouts page: v1 asks for a layout, v2 keeps that ask, v3 asks for a color instead.
    yield* version("layouts", "layouts", "Pick a layout");
    yield* version("other", "other", "Approve the other page?");
    yield* version("layouts", "v2");
    yield* version("layouts", "v3", "Pick a color");
    assert.deepEqual(yield* openAskIds, ["page:layouts", "page:other"]);

    // What each client path sends: the page record with the version shown, and maybe an ask.
    const fromPage = (version: string, named?: { readonly id: string; readonly text: string }) => {
      const record = {
        version: 1 as const,
        contextId: ComposerContextId.make("html-render_layouts"),
        label: "From Layouts",
        kind: "html-render" as const,
        renderId: "layouts",
        title: "Layouts",
        versionId: version,
      };
      const page = {
        text: `${formatComposerContextReference(record)} The stepper`,
        context: { version: 1 as const, records: [record] },
      };
      return named === undefined
        ? page
        : withAskReply(page, { id: ThreadAskId.make(named.id), text: named.text });
    };
    const stamped = (id: string) =>
      Effect.gen(function* () {
        const message = (yield* projections.getThreadProjection(threadId)).messages.find(
          (candidate) => candidate.id === MessageId.make(id),
        );
        const record = message?.context?.records.find(isAskReply);
        return record && [String(record.askId), record.text, String(record.status)];
      });

    // No ask named (the timeline's page, a full-screen page): v2 showed v1's line, which v3
    // changed, so it answers that earlier decision and the ask keeps waiting.
    yield* send(orchestrator, "from-v2", fromPage("v2"));
    assert.deepEqual(yield* stamped("from-v2"), ["page:layouts", "Pick a layout", "replaced"]);
    // A wrong ask named: the current line, or another page's ask.
    yield* send(
      orchestrator,
      "from-v1",
      fromPage("layouts", { id: "page:layouts", text: "Pick a color" }),
    );
    assert.deepEqual(yield* stamped("from-v1"), ["page:layouts", "Pick a layout", "replaced"]);
    yield* send(
      orchestrator,
      "from-v1-other",
      fromPage("layouts", { id: "page:other", text: "Approve the other page?" }),
    );
    assert.deepEqual(yield* stamped("from-v1-other"), [
      "page:layouts",
      "Pick a layout",
      "replaced",
    ]);
    assert.deepEqual(yield* openAskIds, ["page:layouts", "page:other"]);

    // From v3, it answers the page's ask and leaves the other page's waiting.
    yield* send(orchestrator, "from-v3", fromPage("v3"));
    assert.deepEqual(yield* stamped("from-v3"), ["page:layouts", "Pick a color", "open"]);
    assert.deepEqual(yield* openAskIds, ["page:other"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a page version on an archived thread", () =>
  Effect.gen(function* () {
    // S56: the page tool fails the publish, so no version shows without its ask recorded.
    const orchestrator = yield* setup;
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId,
    });
    const refused = yield* Effect.exit(
      orchestrator.dispatch({
        type: "thread.ask.page-version",
        commandId: CommandId.make("version:layouts"),
        threadId,
        renderId: "layouts",
        attachmentId: "layouts",
        ask: "Pick a layout",
      }),
    );
    assert.isTrue(Exit.isFailure(refused));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an answer queues while the running turn has no live provider session", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* send(orchestrator, "first");
    yield* raisePageAsk(orchestrator, "layout");
    // As after a restart, until recovery ends the turn the last server left running.
    const now = yield* DateTime.now;
    const { runs, attempts, providerThreads } = yield* projections.getThreadProjection(threadId);
    const run = runs[0]!;
    const providerSessionId = ProviderSessionId.make("session:gone");
    const providerThread = providerThreads.find((row) => row.id === run.providerThreadId)!;
    const scope = { threadId, runId: run.id, providerInstanceId: instanceId, occurredAt: now };
    yield* projections.apply({
      ...scope,
      id: EventId.make("event:session"),
      type: "provider-session.attached",
      payload: makeProviderSession(providerSessionId, now),
    });
    yield* projections.apply({
      ...scope,
      id: EventId.make("event:provider-thread"),
      type: "provider-thread.updated",
      payload: { ...providerThread, providerSessionId },
    });
    yield* projections.apply({
      ...scope,
      id: EventId.make("event:run"),
      type: "run.updated",
      payload: { ...run, status: "running", startedAt: now },
    });
    yield* projections.apply({
      ...scope,
      id: EventId.make("event:turn"),
      type: "provider-turn.updated",
      payload: {
        id: ProviderTurnId.make("turn:cut"),
        providerThreadId: providerThread.id,
        nodeId: run.rootNodeId!,
        runAttemptId: attempts[0]!.id,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    yield* send(orchestrator, "reply", { queued: true, ...answerTo("layout") });
    const after = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      after.runs.map(({ status }) => status),
      ["running", "queued"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancelling the queued reply that answered an ask opens it again", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* send(orchestrator, "first");
    yield* raisePageAsk(orchestrator, "layout");
    yield* send(orchestrator, "queued-reply", { queued: true, ...answerTo("layout") });
    assert.deepEqual(yield* openAskIds, []);

    const queued = (yield* projections.getThreadProjection(threadId)).runs.find(
      (run) => run.status === "queued",
    );
    assert.isDefined(queued);
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel"),
      threadId,
      runId: queued.id,
    });
    assert.deepEqual(yield* openAskIds, ["layout"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancelling the reply that answered an ask restamps the queued reply that takes it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* send(orchestrator, "first");
    yield* raisePageAsk(orchestrator, "layout");
    yield* TestClock.adjust("1 minute");
    yield* send(orchestrator, "queued-reply", { queued: true, ...answerTo("layout") });
    // A second reply, sent to the same ask from its card after the first had answered it.
    const bound = answerTo("layout");
    yield* send(orchestrator, "bound-reply", {
      queued: true,
      text: bound.text,
      context: bound.context,
    });
    const stamp = Effect.gen(function* () {
      const message = (yield* projections.getThreadProjection(threadId)).messages.find(
        (candidate) => candidate.id === MessageId.make("bound-reply"),
      );
      return message?.context?.records.find(isAskReply);
    });
    assert.equal((yield* stamp)?.status, "answered");

    const first = (yield* projections.getThreadProjection(threadId)).runs.find(
      (run) => run.userMessageId === MessageId.make("queued-reply"),
    );
    assert.isDefined(first);
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel-first"),
      threadId,
      runId: first.id,
    });
    // The bound reply now answers the ask, so the agent reads it as the answer, not a late one.
    assert.equal(
      (yield* projections.getThread(threadId)).asks?.[0]?.answeredBy,
      MessageId.make("bound-reply"),
    );
    assert.equal((yield* stamp)?.status, "open");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a lost question lands past a cancelled queued reply, an agent's message or retry", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* send(orchestrator, "first");
    const run = (yield* projections.getThreadProjection(threadId)).runs[0];
    assert.isDefined(run);
    yield* TestClock.adjust("1 minute");
    const completedAt = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:first-completed"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: completedAt,
      payload: { ...run, status: "completed", completedAt },
    });
    yield* TestClock.adjust("1 minute");
    // An agent's message starts the next run, and the user's reply queues behind it.
    yield* send(orchestrator, "from-agent", { createdBy: "agent", creationSource: "mcp" });
    yield* send(orchestrator, "queued-reply", { queued: true });
    const queued = (yield* projections.getThreadProjection(threadId)).runs.find(
      (candidate) => candidate.status === "queued",
    );
    assert.isDefined(queued);
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel"),
      threadId,
      runId: queued.id,
    });
    const userMessage = (
      id: string,
      content: Partial<
        Pick<OrchestrationV2ConversationMessage, "text" | "attachments" | "context">
      >,
    ) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("1 second");
        const at = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make(`event:${id}`),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: MessageId.make(id),
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "",
            attachments: [],
            ...content,
            streaming: false,
            createdBy: "user",
            creationSource: "server",
            createdAt: at,
            updatedAt: at,
          },
        });
      });
    // Codex's automatic retry and its Resume store a user message with no content.
    yield* userMessage("codex-overload-retry", {});
    // Blank by JavaScript's trim, like `isUserReply` reads it.
    yield* userMessage("no-break-space", { text: " " });

    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    yield* orchestrator
      .dispatch({
        type: "thread.ask.raise",
        commandId: CommandId.make("raise:turn"),
        threadId,
        askId: ThreadAskId.make("turn"),
        source: { type: "turn_end", runId: run.id },
        text: "Delete them on those four hosts?",
        lostQuestion,
      })
      .pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
    assert.deepEqual(yield* openAskIds, ["turn"]);
    // Under the command lock, the reply read starts where the run ended, not at the transcript's end.
    const replyRead = statements.find(([query]) => query.includes("'$.createdBy') = 'user'"));
    assert.isDefined(replyRead);
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${replyRead[0]}`,
      replyRead[1],
    );
    assert.isTrue(
      plan.some((row) => /thread_created_idx \(thread_id=\? AND created_at>\?\)/.test(row.detail)),
      JSON.stringify(plan),
    );

    // A reply with only attachments or only context records still counts.
    yield* userMessage("attachment-only", {
      attachments: [
        {
          type: "file",
          id: ChatAttachmentId.make("notes"),
          name: "notes.md",
          mimeType: "text/markdown",
          sizeBytes: 12,
        },
      ],
    });
    assert.equal(
      (yield* projections.getLatestUserReply(threadId, completedAt))?.id,
      "attachment-only",
    );
    yield* userMessage("context-only", { context: mentionContext });
    assert.equal(
      (yield* projections.getLatestUserReply(threadId, completedAt))?.id,
      "context-only",
    );
    // A page's send that names its version answers at most the page's ask, so it is no reply
    // that moves past others.
    yield* userMessage("page-send", {
      context: {
        ...pageSendContext,
        records: pageSendContext.records.map((record) => ({
          ...record,
          versionId: "render:layout",
        })),
      },
    });
    assert.equal(
      (yield* projections.getLatestUserReply(threadId, completedAt))?.id,
      "context-only",
    );
    // One from an app before versions names no version, so it counts as a reply.
    yield* userMessage("old-app-page-send", { context: pageSendContext });
    assert.equal(
      (yield* projections.getLatestUserReply(threadId, completedAt))?.id,
      "old-app-page-send",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a command the user sent after the run ended lets its lost question land", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* send(orchestrator, "first");
    const run = (yield* projections.getThreadProjection(threadId)).runs[0]!;
    yield* TestClock.adjust("1 minute");
    const completedAt = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:first-completed"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: completedAt,
      payload: { ...run, status: "completed", completedAt },
    });
    yield* TestClock.adjust("1 minute");
    yield* send(orchestrator, "compact", { text: "/compact keep the host list" });
    yield* orchestrator.dispatch({
      type: "thread.ask.raise",
      commandId: CommandId.make("raise:turn"),
      threadId,
      askId: ThreadAskId.make("turn"),
      source: { type: "turn_end", runId: run.id },
      text: "Delete them on those four hosts?",
      lostQuestion,
    });
    assert.deepEqual(yield* openAskIds, ["turn"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("No reply needed and settling end asks; a new ask unsettles the thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* raisePageAsk(orchestrator, "one");
    yield* raisePageAsk(orchestrator, "two");
    yield* orchestrator.dispatch({
      type: "thread.ask.dismiss",
      commandId: CommandId.make("dismiss-one"),
      threadId,
      askId: ThreadAskId.make("one"),
    });
    assert.deepEqual(yield* openAskIds, ["two"]);
    // A second device's dismiss of the same ask is not an error.
    yield* orchestrator.dispatch({
      type: "thread.ask.dismiss",
      commandId: CommandId.make("dismiss-one-again"),
      threadId,
      askId: ThreadAskId.make("one"),
    });

    // Automatic settlement checked a snapshot taken in the millisecond the ask came in.
    const autoSettle = yield* Effect.exit(
      orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("auto-settle"),
        threadId,
        snapshotAt: yield* DateTime.now,
      }),
    );
    assert.isTrue(Exit.isFailure(autoSettle));
    assert.deepEqual(yield* openAskIds, ["two"]);

    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle"),
      threadId,
    });
    assert.deepEqual(yield* openAskIds, []);

    yield* raisePageAsk(orchestrator, "three");
    const thread = yield* projections.getThread(threadId);
    assert.isNull(thread.settledOverride);
    assert.deepEqual(yield* openAskIds, ["three"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a run the user started, or a failure, returns the thread; other work brings a settled thread back quietly",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* setup;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const end = (
        messageId: string,
        status: "completed" | "failed",
        options: { readonly settledBeforeReturn?: boolean } = {},
      ) =>
        Effect.gen(function* () {
          const run = (yield* projections.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.userMessageId === messageId,
          );
          assert.isDefined(run);
          yield* TestClock.adjust("1 minute");
          const completedAt = yield* DateTime.now;
          yield* projections.apply({
            id: EventId.make(`event:${messageId}-ended`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: completedAt,
            payload: { ...run, status, completedAt },
          });
          if (options.settledBeforeReturn === true) {
            yield* TestClock.adjust("1 minute");
            yield* orchestrator.dispatch({
              type: "thread.settle",
              commandId: CommandId.make(`settle-before-return:${messageId}`),
              threadId,
            });
          }
          yield* orchestrator.dispatch({
            type: "thread.return",
            commandId: CommandId.make(`return:${messageId}`),
            threadId,
            runId: run.id,
          });
          return DateTime.formatIso(completedAt);
        });
      const thread = projections.getThread(threadId);

      yield* send(orchestrator, "mine");
      const mine = yield* end("mine", "completed");
      assert.equal((yield* thread).returnedAt, mine);
      assert.equal((yield* projections.getThreadShell(threadId))?.returnedAt, mine);

      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle"),
        threadId,
      });
      // A wake or another agent's message brings a settled thread back, but its run does not
      // return it to the top of the inbox.
      yield* send(orchestrator, "wake", { createdBy: "agent", creationSource: "mcp" });
      assert.isNull((yield* thread).settledOverride);
      yield* end("wake", "completed");
      assert.equal((yield* thread).returnedAt, mine);

      for (const [id, origin] of [
        [
          "scheduled",
          {
            createdBy: "user",
            creationSource: "web",
            scheduledTaskId: ScheduledTaskId.make("task:nightly"),
          },
        ],
        [
          "background",
          {
            createdBy: "agent",
            creationSource: "server",
            queued: true,
            notification: {
              source: { kind: "background_task" },
              outcome: "completed",
              summary: "Build finished",
            },
          },
        ],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`settle-before:${id}`),
          threadId,
        });
        yield* send(orchestrator, id, origin);
        assert.isNull((yield* thread).settledOverride, id);
        yield* end(id, "completed");
        assert.equal((yield* thread).returnedAt, mine, id);
      }

      // T3's own compaction that lands after a settle leaves the thread settled.
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-before:compact"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("compact"),
        threadId,
        messageId: MessageId.make("compact"),
        text: IDLE_COMPACTION_TEXT,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "beforeCacheExpires",
        dispatchMode: { type: "start_immediately" },
      });
      assert.equal((yield* thread).settledOverride, "settled");

      yield* send(orchestrator, "watcher", { createdBy: "agent", creationSource: "mcp" });
      const failed = yield* end("watcher", "failed");
      const afterFailure = yield* thread;
      assert.equal(afterFailure.returnedAt, failed);
      assert.isNull(afterFailure.settledOverride);

      // The return of a failure arrives after the user settled the thread: it stays settled.
      yield* send(orchestrator, "late", { createdBy: "agent", creationSource: "mcp" });
      yield* end("late", "failed", { settledBeforeReturn: true });
      assert.equal((yield* thread).settledOverride, "settled");
    }).pipe(Effect.provide(layerTest)),
);

const cancelQueued = (orchestrator: Orchestrator.OrchestratorV2["Service"], messageId: string) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const queued = (yield* projections.getThreadProjection(threadId)).runs.find(
      (run) => run.userMessageId === MessageId.make(messageId),
    );
    assert.isDefined(queued);
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`cancel:${messageId}`),
      threadId,
      runId: queued.id,
    });
  });

it.effect("a thread has one front page, which each version makes new until someone sees it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const version = (renderId: string, attachmentId: string, headline?: string) =>
      orchestrator.dispatch({
        type: "thread.ask.page-version",
        commandId: CommandId.make(`version:${attachmentId}`),
        threadId,
        renderId,
        attachmentId,
        ...(headline === undefined ? {} : { headline, title: `${renderId} page` }),
      });
    const seen = (attachmentId: string) =>
      orchestrator.dispatch({
        type: "thread.front-page.seen",
        commandId: CommandId.make(`seen:${attachmentId}`),
        threadId,
        attachmentId,
      });
    const frontPage = Effect.gen(function* () {
      const listed = (yield* projections.getThreadShell(threadId))?.frontPage;
      const full = ProjectionStore.threadShellFromProjection(
        yield* projections.getThreadProjection(threadId),
      ).frontPage;
      // Lists and the open thread read the same page.
      assert.deepEqual(listed, full);
      return listed && [listed.attachmentId, listed.headline, listed.seenAt !== null];
    });

    yield* version("chart", "chart");
    assert.isUndefined(yield* frontPage);
    yield* version("status", "status", "Two changes wait for your yes.");
    assert.deepEqual(yield* frontPage, ["status", "Two changes wait for your yes.", false]);

    const activeAt = (yield* projections.getThread(threadId)).updatedAt;
    yield* TestClock.adjust("1 minute");
    yield* seen("status");
    assert.deepEqual(yield* frontPage, ["status", "Two changes wait for your yes.", true]);
    // Looking at the page is no activity.
    assert.deepEqual((yield* projections.getThread(threadId)).updatedAt, activeAt);

    // `html_render_update` names no headline: the page keeps it and is new again.
    yield* version("status", "v2");
    yield* version("chart", "chart-2");
    yield* seen("status");
    assert.deepEqual(yield* frontPage, ["v2", "Two changes wait for your yes.", false]);
    yield* version("other", "other", "All done.");
    assert.deepEqual(yield* frontPage, ["other", "All done.", false]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an answered ask keeps what the user picked until its message is cancelled", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const answers = Effect.map(projections.getThread(threadId), (thread) =>
      (thread.asks ?? []).map((ask) => [String(ask.id), ask.status, ask.answer] as const),
    );
    yield* send(orchestrator, "first");
    yield* raisePageAsk(orchestrator, "layout");
    yield* raisePageAsk(orchestrator, "color");
    const ask = (id: string) => ({
      id: ThreadAskId.make(id),
      text: `Pick one of 3 layouts (${id})`,
    });
    // One message can answer several asks.
    yield* send(orchestrator, "picked", {
      queued: true,
      ...askRepliesMessage([
        { ask: ask("layout"), text: "Timeline", choiceIds: ["3"] },
        { ask: ask("color"), text: "You decide", decide: true },
      ]),
    });
    assert.deepEqual(yield* answers, [
      ["layout", "answered", { choiceIds: ["3"] }],
      ["color", "answered", { decide: true }],
    ]);
    yield* cancelQueued(orchestrator, "picked");
    assert.deepEqual(yield* answers, [
      ["layout", "open", undefined],
      ["color", "open", undefined],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an objection stays with its decision, answers no ask and goes with its message", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const objections = Effect.map(projections.getThread(threadId), (thread) => thread.objections);
    yield* send(orchestrator, "first");
    yield* orchestrator.dispatch({
      type: "thread.ask.page-version",
      commandId: CommandId.make("version:status"),
      threadId,
      renderId: "status",
      attachmentId: "status",
      ask: "Merge tonight?",
      headline: "Two changes wait for your yes.",
    });
    const objecting = {
      version: 1 as const,
      contextId: ComposerContextId.make("html-render_status"),
      label: "From Status",
      kind: "html-render" as const,
      renderId: "status",
      title: "Status",
      versionId: "status",
      objectsTo: "Merged the phone fix by hand",
    };
    yield* send(orchestrator, "object", {
      queued: true,
      text: `${formatComposerContextReference(objecting)} I object to this.`,
      context: { version: 1, records: [objecting] },
    });
    assert.deepEqual(yield* objections, [
      { decision: "Merged the phone fix by hand", messageId: MessageId.make("object") },
    ]);
    // The server delivers a stored message again under another command, such as an unread steer.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send:object:again"),
      threadId,
      messageId: MessageId.make("object"),
      text: "I object to this.",
      context: { version: 1, records: [objecting] },
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "queue_after_active" },
    });
    assert.equal((yield* objections)?.length, 1);
    // The page's own ask would otherwise take this send as its answer.
    assert.deepEqual(yield* openAskIds, ["page:status"]);
    yield* cancelQueued(orchestrator, "object");
    assert.deepEqual(yield* objections, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a queued message whose words the user edits answers and objects to nothing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const thread = projections.getThread(threadId);
    const answers = Effect.map(thread, ({ asks }) => asks?.map((ask) => [ask.status, ask.answer]));
    const edit = (messageId: string, change: (text: string) => string, revision = "1") =>
      Effect.gen(function* () {
        const { messages } = yield* projections.getThreadProjection(threadId);
        const message = messages.find(({ id }) => id === messageId)!;
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`edit:${messageId}:${revision}`),
          threadId,
          runId: message.runId!,
          text: change(message.text),
          ...(message.context === undefined ? {} : { context: message.context }),
        });
        const edited = (yield* projections.getThreadProjection(threadId)).messages.find(
          ({ id }) => id === messageId,
        )!;
        return projectComposerContextForProvider({
          text: edited.text,
          records: edited.context?.records ?? [],
        });
      });
    yield* send(orchestrator, "first");
    yield* raisePageAsk(orchestrator, "layout");
    yield* raisePageAsk(orchestrator, "color");
    const ask = (id: string) => ({
      id: ThreadAskId.make(id),
      text: `Pick one of 3 layouts (${id})`,
    });
    yield* send(orchestrator, "picked", {
      queued: true,
      ...askRepliesMessage([
        { ask: ask("layout"), text: "Timeline", choiceIds: ["option:Timeline"] },
        { ask: ask("color"), text: "You decide", decide: true },
      ]),
    });
    // Saving it as it was, or with another model, leaves the answers alone.
    yield* edit("picked", (text) => text);
    assert.deepEqual(yield* answers, [
      ["answered", { choiceIds: ["option:Timeline"] }],
      ["answered", { decide: true }],
    ]);
    const prompt = yield* edit("picked", (text) => text.replace("You decide", "Blue"), "2");
    assert.equal(
      prompt,
      "Answer to: Pick one of 3 layouts (layout) Timeline\n\nAnswer to: Pick one of 3 layouts (color) Blue",
    );
    assert.deepEqual(yield* answers, [
      ["open", undefined],
      ["open", undefined],
    ]);

    const objecting = {
      version: 1 as const,
      contextId: ComposerContextId.make("html-render_status"),
      label: "From Status",
      kind: "html-render" as const,
      renderId: "status",
      title: "Status",
      versionId: "status",
      objectsTo: "Merged the phone fix by hand",
    };
    yield* send(orchestrator, "object", {
      queued: true,
      text: `${formatComposerContextReference(objecting)} I object to this.`,
      context: { version: 1, records: [objecting] },
    });
    assert.equal((yield* thread).objections?.length, 1);
    assert.equal(
      yield* edit("object", (text) => text.replace("I object to this.", "Good, go ahead.")),
      "From Status Good, go ahead.",
    );
    assert.deepEqual((yield* thread).objections, []);
  }).pipe(Effect.provide(layerTest)),
);
