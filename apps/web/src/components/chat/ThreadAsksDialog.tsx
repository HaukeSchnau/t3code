import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  askDialogQuestion,
  dialogAsks,
  type DialogDraft,
  hasOpenRecommendations,
  isDialogQuestionAnswered,
  nextUnansweredIndex,
  takeRecommendations,
} from "@t3tools/client-runtime/state/question-dialog";
import { isThreadRunWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { ScopedThreadRef, ThreadAsk } from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { formatShortTimestamp } from "~/timestampFormat";
import { askDialogStore, sendAskAnswers } from "../needsYou/askReply";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { OwnAnswerField } from "./OwnAnswerField";
import { QuestionDialog } from "./QuestionDialog";

const SKIP_UNDO_MS = 7_000;

/**
 * The dialog for everything a thread's agent asked without stopping. It shares its answers with
 * the thread's Needs you card, and sends them as one message.
 */
export function ThreadAsksDialog(props: {
  readonly threadRef: ScopedThreadRef;
  readonly thread: EnvironmentThreadShell;
  /** The thread's asks from its detail, which hold what thread lists leave out. */
  readonly asks: ReadonlyArray<ThreadAsk> | undefined;
  readonly cwd: string | undefined;
  readonly disabled: boolean;
}) {
  const { threadRef, thread, cwd, disabled } = props;
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const state = useSyncExternalStore(askDialogStore.subscribe, askDialogStore.getSnapshot);
  const [dictating, setDictating] = useState(false);
  const [shownId, setShownId] = useState<string | null>(null);
  const dismissAsk = useOrchestrationCommand(threadEnvironment.dismissAsks, {
    reportFailure: false,
  });
  const reopenAsk = useOrchestrationCommand(threadEnvironment.reopenAsk, { reportFailure: false });

  const open = dialogAsks(props.asks);
  const openIds = props.asks === undefined ? null : open.map((ask) => ask.id).join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the store outlives the dialog and forgets asks the server closed
  useEffect(() => {
    if (openIds !== null) askDialogStore.settle(openIds === "" ? [] : openIds.split("\n"));
  }, [openIds]);

  const asks = open.filter((ask) => !(ask.id in state.leaving));
  const questions = asks.map(askDialogQuestion);
  const index = Math.max(
    0,
    questions.findIndex((question) => question.id === shownId),
  );
  const question = questions[index];
  if (question === undefined) return null;

  const draft = state.drafts[question.id];
  const answered = questions.filter((entry) =>
    isDialogQuestionAnswered(entry, state.drafts[entry.id]),
  ).length;
  const count = questions.length;

  const fail = (title: string, error: unknown) =>
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
      }),
    );
  const reported = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) fail(title, squashAtomCommandFailure(result));
    return false;
  };
  const setDraft = (next: DialogDraft) => askDialogStore.setDraft(question.id, next);
  const showNext = () => {
    const { drafts } = askDialogStore.getSnapshot();
    setShownId(questions[nextUnansweredIndex(questions, drafts, index)]?.id ?? null);
  };
  const send = () => {
    void sendAskAnswers(threadRef, thread, asks).catch((error: unknown) =>
      fail(gt`Could not send the answers`, error),
    );
  };
  const skip = () => {
    const ask = asks[index];
    if (ask === undefined) return;
    const input = { threadId: threadRef.threadId, askId: ask.id };
    askDialogStore.leave([ask.id], "skipped");
    const skipped = dismissAsk({ environmentId: threadRef.environmentId, input }).then((result) => {
      if (reported(gt`Could not skip the question`, result)) return true;
      askDialogStore.comeBack([ask.id]);
      return false;
    });
    const toast = toastManager.add(
      stackedThreadToast({
        type: "info",
        title: gt`Skipped "${{ question: question.header ?? question.question }}"`,
        timeout: SKIP_UNDO_MS,
        actionProps: {
          children: gt({ context: "verb" })`Undo`,
          onClick: () => {
            toastManager.close(toast);
            void skipped.then(async (done) => {
              if (!done) return;
              const result = await reopenAsk({ environmentId: threadRef.environmentId, input });
              if (reported(gt`Could not undo the skip`, result)) askDialogStore.comeBack([ask.id]);
            });
          },
        },
      }),
    );
  };

  return (
    <QuestionDialog
      questions={questions}
      drafts={state.drafts}
      questionIndex={index}
      title={gt`${plural({ count }, { one: part`${{ count }} question`, other: part`${{ count }} questions` })}`}
      note={
        isThreadRunWorking(thread)
          ? gt`since ${{ time: formatShortTimestamp(asks[0]!.raisedAt, timestampFormat) }}, the agent keeps working`
          : gt`since ${{ time: formatShortTimestamp(asks[0]!.raisedAt, timestampFormat) }}, the agent's turn has ended`
      }
      cwd={cwd}
      threadRef={threadRef}
      disabled={disabled}
      optionsDisabled={dictating}
      ownAnswer={{
        kind: "field",
        field: (
          <OwnAnswerField
            key={question.id}
            threadRef={threadRef}
            projectId={thread.projectId}
            label={thread.title}
            ownerKey={`ask:${threadRef.environmentId}:${question.id}`}
            readText={() => askDialogStore.getSnapshot().drafts[question.id]?.customAnswer ?? ""}
            text={draft?.customAnswer ?? ""}
            onTextChange={(text) =>
              setDraft(setPendingUserInputCustomAnswer(question, draft, text))
            }
            onDictatingChange={setDictating}
            onSubmit={() => (answered === count ? send() : showNext())}
            disabled={disabled}
          />
        ),
      }}
      actions={
        <>
          <Button
            size="sm"
            variant={draft?.decide === true ? "secondary" : "ghost-muted"}
            aria-pressed={draft?.decide === true}
            disabled={disabled}
            onClick={() => {
              setDraft(draft?.decide === true ? {} : { decide: true });
              if (draft?.decide !== true) showNext();
            }}
          >
            <T context="the user leaves the answer to the agent">You decide</T>
          </Button>
          <Button size="sm" variant="ghost-muted" disabled={disabled} onClick={skip}>
            <T context="verb, skip this question">Skip</T>
          </Button>
          {count > 1 && hasOpenRecommendations(questions, state.drafts) ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={disabled || dictating}
              onClick={() => askDialogStore.setDrafts(takeRecommendations(questions, state.drafts))}
            >
              <T>Take all recommendations</T>
            </Button>
          ) : null}
          {index < count - 1 ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setShownId(questions[index + 1]?.id ?? null)}
            >
              <T context="button that goes to the next question">Next</T>
            </Button>
          ) : null}
        </>
      }
      submit={{
        label:
          answered === 0
            ? gt({ context: "verb" })`Send`
            : gt`${plural({ count: answered }, { one: part`Send ${{ count: answered }} answer`, other: part`Send ${{ count: answered }} answers` })}`,
        disabled: answered === 0 || dictating,
        onSubmit: send,
      }}
      onToggleOption={(_questionId, value) => {
        setDraft(togglePendingUserInputOptionSelection(question, draft, value));
        return true;
      }}
      onAdvance={showNext}
      onShowQuestion={(next) => setShownId(questions[next]?.id ?? null)}
    />
  );
}
