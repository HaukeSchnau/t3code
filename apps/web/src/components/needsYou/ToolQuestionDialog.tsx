import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useState } from "react";

import { derivePendingUserInputProgress, type PendingUserInputProgress } from "~/pendingUserInput";
import {
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "~/questionAttachments";
import type { PendingUserInput } from "~/session-logic";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { OwnAnswerField } from "../chat/OwnAnswerField";

const NO_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};

/**
 * The question its agent stopped for, on the thread's Needs you card. It shares its answers with
 * the thread, where the composer takes the place of the answer field.
 */
export function ToolQuestionDialog(props: {
  readonly threadRef: ScopedThreadRef;
  readonly thread: EnvironmentThreadShell;
  readonly prompt: PendingUserInput;
  readonly cwd: string | undefined;
  readonly disabled: boolean;
  readonly responding: boolean;
  readonly onAnswer: (
    answers: NonNullable<ReturnType<typeof buildPendingUserInputAnswers>>,
  ) => void;
  readonly onDismiss: () => void;
}) {
  const { threadRef, thread, prompt } = props;
  const key = userInputDraftKey(threadRef.environmentId, threadRef.threadId, prompt.requestId);
  const answers = usePendingUserInputAnswers((state) => state[key] ?? NO_ANSWERS);
  const index = usePendingUserInputQuestionIndex((state) => state[key] ?? 0);
  const [dictating, setDictating] = useState(false);
  const progress: PendingUserInputProgress = derivePendingUserInputProgress(
    prompt.questions,
    answers,
    index,
  );
  const question = progress.activeQuestion;
  if (question === null) return null;
  const setAnswer = (questionId: string, answer: PendingUserInputDraftAnswer) =>
    usePendingUserInputAnswers.setState((state) => ({
      [key]: { ...state[key], [questionId]: answer },
    }));
  const show = (next: number) => usePendingUserInputQuestionIndex.setState({ [key]: next });
  const advance = () => {
    const latest = usePendingUserInputAnswers.getState()[key] ?? NO_ANSWERS;
    const now = derivePendingUserInputProgress(prompt.questions, latest, index);
    if (!now.isLastQuestion) {
      if (now.canAdvance) show(now.questionIndex + 1);
      return;
    }
    const all = buildPendingUserInputAnswers(prompt.questions, latest);
    if (all !== null) props.onAnswer(all);
  };
  return (
    <ComposerPendingUserInputPanel
      pendingUserInputs={[prompt]}
      cwd={props.cwd}
      threadRef={threadRef}
      disabled={props.disabled}
      optionsDisabled={dictating}
      respondingRequestIds={props.responding ? [prompt.requestId] : []}
      answers={answers}
      questionIndex={progress.questionIndex}
      onToggleOption={(questionId, value) => {
        const target = prompt.questions.find((entry) => entry.id === questionId);
        if (target === undefined) return false;
        setAnswer(
          questionId,
          togglePendingUserInputOptionSelection(
            target,
            usePendingUserInputAnswers.getState()[key]?.[questionId],
            value,
          ),
        );
        return true;
      }}
      onAdvance={advance}
      onShowQuestion={show}
      onSkip={() => props.onAnswer({})}
      onDismiss={props.onDismiss}
      primaryAction={{
        questionIndex: progress.questionIndex,
        isLastQuestion: progress.isLastQuestion,
        canAdvance: progress.canAdvance && !dictating,
        isComplete: progress.isComplete && !dictating,
        isResponding: props.responding,
      }}
      onSubmit={advance}
      answerField={
        question.allowCustomAnswer === false ? undefined : (
          <OwnAnswerField
            key={question.id}
            threadRef={threadRef}
            projectId={thread.projectId}
            label={thread.title}
            ownerKey={JSON.stringify(["triage-question", key, question.id])}
            text={progress.customAnswer}
            readText={() =>
              usePendingUserInputAnswers.getState()[key]?.[question.id]?.customAnswer ?? ""
            }
            onTextChange={(text) =>
              setAnswer(
                question.id,
                setPendingUserInputCustomAnswer(
                  question,
                  usePendingUserInputAnswers.getState()[key]?.[question.id],
                  text,
                ),
              )
            }
            onDictatingChange={setDictating}
            onSubmit={advance}
            disabled={props.disabled || props.responding}
          />
        )
      }
    />
  );
}
