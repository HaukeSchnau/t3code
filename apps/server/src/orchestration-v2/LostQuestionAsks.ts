import {
  CommandId,
  ThreadAskId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import {
  THREAD_ASK_OPTION_MAX_LENGTH,
  THREAD_ASK_OPTIONS_MAX,
  THREAD_ASK_QUESTION_MAX_LENGTH,
  THREAD_ASK_TEXT_MAX_LENGTH,
  THREAD_ASK_OPTION_DESCRIPTION_MAX_LENGTH,
} from "@t3tools/contracts/threadAsks";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { forkParked } from "../serverActivation.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const RETRY = Schedule.exponential("1 second").pipe(Schedule.upTo({ times: 5 }));

export const lostQuestionAskId = (requestId: RuntimeRequestId) =>
  ThreadAskId.make(`lost_question:${requestId}`);

const raiseCommandId = (requestId: RuntimeRequestId) =>
  CommandId.make(`thread-ask:lost-question:${requestId}`);

const clip = (text: string, max: number) => {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1).trimEnd()}…`;
};

/** With `descriptionMax` null, the labels alone. */
const optionsLine = (question: OrchestrationV2UserInputQuestion, descriptionMax: number | null) =>
  question.options.length === 0
    ? []
    : [
        `${question.multiSelect === true ? "Options (any number)" : "Options"}: ${question.options
          .map((option) =>
            descriptionMax === null
              ? option.label
              : `${option.label} (${clip(option.description, descriptionMax)})`,
          )
          .join("; ")}`,
      ];

/**
 * Every question with its options. Descriptions shorten to one length, the longest that fits, so
 * the reply still quotes every question and label, and go when not one character of each fits.
 * Only questions and labels too long by themselves lose their end.
 */
function quoteQuestions(questions: ReadonlyArray<OrchestrationV2UserInputQuestion>) {
  const quote = (descriptionMax: number | null) =>
    questions
      .flatMap((question, index) =>
        questions.length === 1
          ? [question.question, ...optionsLine(question, descriptionMax)]
          : [
              `${index + 1}. ${question.header}: ${question.question}`,
              ...optionsLine(question, descriptionMax).map((line) => `   ${line}`),
            ],
      )
      .join("\n");
  const fits = (descriptionMax: number) =>
    quote(descriptionMax).length <= THREAD_ASK_QUESTION_MAX_LENGTH;
  const longest = Math.max(
    0,
    ...questions.flatMap((question) => question.options.map((option) => option.description.length)),
  );
  if (fits(longest)) return quote(longest);
  let low = 0;
  let high = longest;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle;
  }
  return low === 0 ? clip(quote(null), THREAD_ASK_QUESTION_MAX_LENGTH) : quote(low);
}

/**
 * The ask for a question its run took down: the first question as the decision, a single
 * question's choices, and every question with its options for the answer views and the reply.
 */
function lostQuestionAsk(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  requestId: RuntimeRequestId,
  failedAt: DateTime.Utc | null,
) {
  const [first] = questions;
  if (first === undefined) return null;
  // A choice sends its label as the answer, so a shortened one would answer something else.
  const options =
    questions.length === 1 &&
    first.multiSelect !== true &&
    first.options.every((option) => option.label.trim().length <= THREAD_ASK_OPTION_MAX_LENGTH)
      ? first.options.map((option) => ({
          label: option.label.trim(),
          description: clip(option.description, THREAD_ASK_OPTION_DESCRIPTION_MAX_LENGTH),
        }))
      : [];
  return {
    text: clip(first.question, THREAD_ASK_TEXT_MAX_LENGTH),
    ...(options.length >= 2 && options.length <= THREAD_ASK_OPTIONS_MAX ? { options } : {}),
    why:
      questions.length === 1
        ? "The agent's session ended; answer to resume."
        : `The agent's session ended; answer its ${questions.length} questions to resume.`,
    lostQuestion: {
      requestId,
      question: quoteQuestions(questions),
      ...(failedAt === null ? {} : { failedAt: DateTime.formatIso(failedAt) }),
    },
  };
}

export class LostQuestionAsks extends Context.Service<
  LostQuestionAsks,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /**
     * Raises what a crash kept from being raised: failure-closed questions without a raise. Returns
     * the sequence it read them at.
     */
    readonly reconcile: Effect.Effect<
      number,
      ProjectionStore.ProjectionStoreV2Error | CommandReceiptStore.CommandReceiptStoreV2Error
    >;
  }
>()("t3/orchestration-v2/LostQuestionAsks") {}

/**
 * A question a provider failure closed (`closedByFailure`) stays as an ask once its run ends
 * failed, or cancelled by a restart that came before the failure was written. The question's end
 * and the run's end come in either order, so both raise; the start raises what a crash missed.
 */
const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const threads = yield* KeyedLock.makeRunner<ThreadId>();

  const raiseForRun = Effect.fn("LostQuestionAsks.raiseForRun")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const shell = yield* projections.getThreadShell(threadId);
    // As for declared asks: subagents and delegated children ask through their parent. An
    // archived thread's question still goes to the decider, which drops it and records the raise,
    // so a restart after unarchiving never brings it back.
    if (
      shell === null ||
      shell.deletedAt !== null ||
      shell.move?.state === "moving" ||
      shell.move?.state === "moved" ||
      !isListedThreadLineage(shell.lineage) ||
      isDelegatedAppThread(shell)
    ) {
      return;
    }
    const { runs, turnItems } = yield* projections.getThreadRecords(
      threadId,
      ["runs", "turnItems"],
      {
        runIds: [runId],
        turnItemRunIds: [runId],
        turnItemTypes: ["user_input_request", "run_interrupt_request"],
      },
    );
    const run = runs[0];
    if (
      run === undefined ||
      run.completedAt === null ||
      (run.status !== "failed" && run.status !== "cancelled") ||
      turnItems.some((item) => item.type === "run_interrupt_request")
    ) {
      return;
    }
    for (const item of turnItems) {
      if (item.type !== "user_input_request") continue;
      const request = yield* projections.getRuntimeRequest(threadId, item.requestId);
      if (request?.kind !== "user_input" || request.closedByFailure !== true) continue;
      const ask = lostQuestionAsk(
        item.questions,
        request.id,
        run.status === "failed" ? run.completedAt : null,
      );
      if (ask === null) continue;
      yield* engine.dispatch({
        type: "thread.ask.raise",
        commandId: raiseCommandId(request.id),
        threadId,
        askId: lostQuestionAskId(request.id),
        source: { type: "turn_end", runId },
        ...ask,
      });
    }
  });

  const runOf = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (event.type === "run.updated") {
      const run = event.payload;
      return run.completedAt !== null && (run.status === "failed" || run.status === "cancelled")
        ? run.id
        : null;
    }
    if (
      event.type !== "runtime-request.updated" ||
      event.payload.kind !== "user_input" ||
      event.payload.closedByFailure !== true
    ) {
      return null;
    }
    const { nodes } = yield* projections.getThreadRecords(event.threadId, ["nodes"], {
      nodeIds: [event.payload.nodeId],
    });
    return nodes[0]?.runId ?? null;
  });

  const handle: LostQuestionAsks["Service"]["handle"] = (event) =>
    runOf(event).pipe(
      Effect.flatMap((runId) =>
        runId === null ? Effect.void : raiseForRun(event.threadId, runId),
      ),
      Effect.retry(RETRY),
      Effect.catchCause((cause) =>
        Effect.logWarning("raising an ask for a lost question failed", {
          threadId: event.threadId,
          cause,
        }),
      ),
    );

  const reconcile: LostQuestionAsks["Service"]["reconcile"] = Effect.gen(function* () {
    const { snapshotSequence, questions } = yield* projections.getFailureClosedQuestions();
    const runs = new Map<string, { readonly threadId: ThreadId; readonly runId: RunId }>();
    for (const closed of questions) {
      if (Option.isSome(yield* receipts.getByCommandId(raiseCommandId(closed.requestId)))) {
        continue;
      }
      runs.set(`${closed.threadId}\u0000${closed.runId}`, closed);
    }
    for (const { threadId, runId } of runs.values()) {
      yield* threads.run(
        threadId,
        raiseForRun(threadId, runId).pipe(
          Effect.retry(RETRY),
          Effect.catchCause((cause) =>
            Effect.logWarning("raising an ask for a question lost before a restart failed", {
              threadId,
              cause,
            }),
          ),
        ),
      );
    }
    return snapshotSequence;
  }).pipe(Effect.retry(RETRY), Effect.withSpan("LostQuestionAsks.reconcile"));

  const start: LostQuestionAsks["Service"]["start"] = Effect.fn("LostQuestionAsks.start")(
    function* () {
      yield* forkParked(
        Effect.gen(function* () {
          // The stream starts where the reconcile read, so no change falls between them.
          const after = yield* reconcile.pipe(
            Effect.asSome,
            Effect.catchCause((cause) =>
              Effect.logWarning("raising asks for questions lost before a restart failed", {
                cause,
              }).pipe(Effect.as(Option.none<number>())),
            ),
          );
          const events = Option.match(after, {
            onNone: () => engine.streamDomainEvents,
            onSome: (sequence) =>
              engine.streamDomainEventsAfter(sequence).pipe(
                // A row this build can't read, and the caught-up mark, carry no event to act on.
                Stream.filter((item): item is OrchestrationV2StoredEvent => "event" in item),
                Stream.map(({ event }) => event),
              ),
          });
          yield* Stream.runForEach(events, (event) =>
            event.type === "run.updated" || event.type === "runtime-request.updated"
              ? threads.run(event.threadId, handle(event))
              : Effect.void,
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("lost question event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle, reconcile } satisfies LostQuestionAsks["Service"];
});

export const layer = Layer.effect(LostQuestionAsks, make);
