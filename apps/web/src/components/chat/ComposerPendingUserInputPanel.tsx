import { type RuntimeRequestId, type ScopedThreadRef } from "@t3tools/contracts";
import {
  countPendingUserInputQuestions,
  isOptionalPendingUserInput,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  hasOpenRecommendations,
  takeRecommendations,
  toolDialogQuestion,
} from "@t3tools/client-runtime/state/question-dialog";
import { part, plural, T, useGT } from "gt-react";
import { memo, type ReactNode } from "react";

import { type PendingUserInput } from "../../session-logic";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { OptionalQuestionBadge, OptionalQuestionSkip } from "./OptionalQuestionControls";
import { QuestionDialog } from "./QuestionDialog";

/** Enablement of the card's Answer / Next action, derived by the composer. */
export interface PendingUserInputPrimaryAction {
  questionIndex: number;
  isLastQuestion: boolean;
  canAdvance: boolean;
  isResponding: boolean;
  isComplete: boolean;
}

interface PendingUserInputPanelProps {
  actionsInComposer?: boolean;
  pendingUserInputs: PendingUserInput[];
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled?: boolean;
  /** The question is being dictated; an option and the coming answer would replace each other. */
  optionsDisabled?: boolean;
  respondingRequestIds: RuntimeRequestId[];
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  /** False when the option could not be taken; the panel then neither selects nor advances. */
  onToggleOption: (questionId: string, optionValue: string) => boolean;
  onAdvance: () => void;
  onShowQuestion: (index: number) => void;
  onSkip: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  /** Provider display name for the header, such as "Codex". */
  providerLabel?: string | null;
  /** Answer / Next lives in the card when these are set. */
  primaryAction?: PendingUserInputPrimaryAction | null;
  onSubmit?: () => void;
  /** "Let me write an answer": the composer is the answer field, so this focuses it. */
  onWriteAnswer?: () => void;
  /** The answer box where there is no composer, as on the thread's Needs you card. */
  answerField?: ReactNode;
}

/** The dialog for a question its agent stopped for. The composer is where the user writes. */
export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel({
  actionsInComposer = false,
  pendingUserInputs,
  cwd,
  threadRef,
  disabled = false,
  optionsDisabled = false,
  respondingRequestIds,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onShowQuestion,
  onSkip,
  onDismiss,
  providerLabel = null,
  primaryAction = null,
  onSubmit,
  onWriteAnswer,
  answerField,
}: PendingUserInputPanelProps) {
  const gt = useGT();
  const prompt = pendingUserInputs[0];
  if (!prompt) return null;
  const isResponding = respondingRequestIds.includes(prompt.requestId);
  // Message-mode requests remain answerable after their provider turn ends.
  const responseDisabled =
    disabled || isResponding || prompt.responseCapability === "not_resumable";
  const questions = prompt.questions.map(toolDialogQuestion);
  const count = countPendingUserInputQuestions(pendingUserInputs);
  const agent = providerLabel ?? gt`The agent`;
  const waits = !prompt.dismissible && !isOptionalPendingUserInput(prompt.questions);
  const takeAll = () => {
    const taken = takeRecommendations(questions, answers);
    for (const question of questions) {
      if (taken[question.id] === answers[question.id]) continue;
      for (const value of taken[question.id]?.selectedOptionValues ?? []) {
        onToggleOption(question.id, value);
      }
    }
  };
  const primaryLabel = primaryAction?.isResponding
    ? gt`Submitting…`
    : primaryAction && !primaryAction.isLastQuestion
      ? gt({ context: "button that goes to the next question" })`Next`
      : questions.length > 1
        ? gt`Submit answers`
        : gt({ context: "verb, submits the answer to a question" })`Answer`;

  return (
    <QuestionDialog
      key={prompt.requestId}
      questions={questions}
      drafts={answers}
      questionIndex={questionIndex}
      title={
        count === 1
          ? gt({ context: "heading of a question the agent asks" })`Question`
          : gt`${plural({ count }, { one: part`${{ count }} question`, other: part`${{ count }} questions` })}`
      }
      note={
        waits
          ? gt`${{ provider: agent }} has stopped until you answer`
          : gt`${{ provider: agent }} can go on without an answer`
      }
      cwd={cwd}
      threadRef={threadRef}
      disabled={responseDisabled}
      optionsDisabled={optionsDisabled}
      ownAnswer={
        answerField !== undefined
          ? { kind: "field", field: answerField }
          : onWriteAnswer
            ? { kind: "composer", onWrite: onWriteAnswer }
            : null
      }
      trailing={
        <>
          <OptionalQuestionBadge prompt={prompt} />
          {prompt.dismissible ? (
            <ComposerBanner.Dismiss
              render={<span role="button" tabIndex={0} />}
              aria-label={gt`Dismiss question without answering`}
              title={gt`Dismiss question without answering`}
              disabled={isResponding}
              data-pending-user-input-dismiss
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onDismiss(prompt.requestId);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                onDismiss(prompt.requestId);
              }}
            />
          ) : null}
        </>
      }
      actions={
        <>
          <OptionalQuestionSkip prompt={prompt} disabled={responseDisabled} onSkip={onSkip} />
          {prompt.dismissible ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={isResponding}
              onClick={() => onDismiss(prompt.requestId)}
            >
              <T>Skip</T>
            </Button>
          ) : null}
          {questions.length > 1 && hasOpenRecommendations(questions, answers) ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={responseDisabled || optionsDisabled}
              onClick={takeAll}
            >
              <T>Take all recommendations</T>
            </Button>
          ) : null}
        </>
      }
      submit={
        actionsInComposer || !onSubmit
          ? null
          : {
              label: primaryLabel,
              disabled:
                !primaryAction ||
                primaryAction.isResponding ||
                (primaryAction.isLastQuestion
                  ? !primaryAction.isComplete
                  : !primaryAction.canAdvance),
              onSubmit,
            }
      }
      onToggleOption={onToggleOption}
      onAdvance={onAdvance}
      onShowQuestion={onShowQuestion}
    />
  );
});
