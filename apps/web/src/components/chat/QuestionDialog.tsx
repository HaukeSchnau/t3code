import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  isDialogQuestionAnswered,
  type DialogDrafts,
  type DialogOption,
  type DialogQuestion,
} from "@t3tools/client-runtime/state/question-dialog";
import { isPendingUserInputOptionSelected } from "@t3tools/client-runtime/state/pending-user-input";
import { linkBareAddresses } from "@t3tools/shared/bareLinks";
import { CheckIcon, MessageCircleQuestionMarkIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { useStableCallback } from "~/hooks/useStableCallback";
import { isEditableFocused } from "~/lib/editableFocus";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { cn, isMacPlatform } from "~/lib/utils";
import { markdownFieldsDirection, markdownProseDirection, textDirection } from "~/textDirection";
import { useLayoutPaneFocusedRef } from "../../layout/layoutPaneContext";
import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { BackgroundThreadContext } from "./backgroundThread";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerRequestCard, useRequestCardEnterShortcut } from "./ComposerRequestCard";

/** Where the user writes an answer of their own: the composer, or a field in the dialog. */
type OwnAnswer =
  | { readonly kind: "composer"; readonly onWrite: () => void }
  | { readonly kind: "field"; readonly field: ReactNode };

interface QuestionDialogProps {
  readonly questions: ReadonlyArray<DialogQuestion>;
  readonly drafts: DialogDrafts;
  readonly questionIndex: number;
  readonly title: string;
  /** Whether the agent has stopped or keeps working, the only difference between the two kinds. */
  readonly note: string;
  readonly cwd: string | undefined;
  readonly threadRef: ScopedThreadRef;
  readonly disabled: boolean;
  /** The question is being dictated; an option and the coming answer would replace each other. */
  readonly optionsDisabled: boolean;
  readonly ownAnswer: OwnAnswer | null;
  readonly trailing?: ReactNode;
  /** The footer's buttons beside the primary one. */
  readonly actions: ReactNode;
  readonly submit: {
    readonly label: string;
    readonly disabled: boolean;
    readonly onSubmit: () => void;
  } | null;
  /** False when the option could not be taken; the dialog then neither selects nor advances. */
  readonly onToggleOption: (questionId: string, optionValue: string) => boolean;
  /** After an option of a single choice was picked. */
  readonly onAdvance: () => void;
  readonly onShowQuestion: (index: number) => void;
}

/**
 * Draws an agent's questions, one at a time. It holds no answers: its callers do, for a question
 * the agent stopped for (`ComposerPendingUserInputPanel`) and for asks (`ThreadAsksDialog`).
 */
export function QuestionDialog(props: QuestionDialogProps) {
  const { questions, drafts, cwd, threadRef, disabled, ownAnswer, submit } = props;
  const gt = useGT();
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  const questionTextId = useId();
  const advance = useStableCallback(props.onAdvance);
  const [optimisticSingleSelect, setOptimisticSingleSelect] = useState<{
    questionId: string;
    optionValue: string;
  } | null>(null);
  const [collapsedQuestionId, setCollapsedQuestionId] = useState<string | null>(null);
  const questionIndex = Math.max(0, Math.min(props.questionIndex, questions.length - 1));
  const activeQuestion = questions[questionIndex] ?? null;
  const activeDraft = activeQuestion === null ? undefined : drafts[activeQuestion.id];
  const customAnswer = activeDraft?.customAnswer?.trim() ?? "";
  const isSelected = (option: DialogOption) =>
    activeQuestion !== null &&
    isPendingUserInputOptionSelected(activeQuestion, activeDraft, option.value);
  const isCollapsed = collapsedQuestionId !== null && collapsedQuestionId === activeQuestion?.id;

  if (
    optimisticSingleSelect &&
    activeQuestion &&
    (optimisticSingleSelect.questionId !== activeQuestion.id ||
      activeQuestion.options.some(
        (option) => option.value === optimisticSingleSelect.optionValue && isSelected(option),
      ))
  ) {
    setOptimisticSingleSelect(null);
  }

  const writesInComposer =
    ownAnswer?.kind === "composer" && activeQuestion?.allowCustomAnswer !== false;
  const optionsDisabled = disabled || props.optionsDisabled;
  useRequestCardEnterShortcut(
    submit !== null && !submit.disabled && !disabled && !isCollapsed ? submit.onSubmit : null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the auto-advance timer when the question changes, input is disabled, or the panel unmounts
  useEffect(() => {
    if (disabled || activeQuestion?.id === undefined) clearTimer(autoAdvanceTimerRef);
    return () => clearTimer(autoAdvanceTimerRef);
  }, [activeQuestion?.id, disabled]);

  // The panel's own window: a thread pop-out has its own keys and focus.
  const ownerDocument = useOwnerWindow().document;

  const handleOptionSelection = (questionId: string, optionValue: string) => {
    if (optionsDisabled) return;
    if (!props.onToggleOption(questionId, optionValue) || activeQuestion?.multiSelect) return;
    setOptimisticSingleSelect({ questionId, optionValue });
    clearTimer(autoAdvanceTimerRef);
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      const hadFocus = optionsRef.current?.contains(ownerDocument.activeElement) ?? false;
      flushSync(advance);
      // The next question's options replace the focused one, so focus would fall to <body>.
      const options = optionsRef.current;
      if (!hadFocus || !options || options.contains(ownerDocument.activeElement)) return;
      (
        options.querySelector<HTMLElement>('[aria-checked="true"]') ??
        options.querySelector<HTMLElement>("button")
      )?.focus();
    }, 200);
  };

  const selectOptionFromShortcut = useEffectEvent(handleOptionSelection);
  const backgroundThread = use(BackgroundThreadContext);
  const handleWriteAnswer = () => {
    if (disabled) return;
    clearTimer(autoAdvanceTimerRef);
    if (ownAnswer?.kind === "composer") ownAnswer.onWrite();
  };
  const writeAnswerFromShortcut = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (!writesInComposer) return;
    event.preventDefault();
    handleWriteAnswer();
  });
  const shortcutOptionCount =
    activeQuestion && !disabled && !isCollapsed && !backgroundThread
      ? Math.min(activeQuestion.options.length + (writesInComposer ? 1 : 0), 9)
      : 0;
  const answerBoxFocused = useSyncExternalStore(
    (onChange) => subscribeToDocumentFocus(ownerDocument, onChange),
    () => isComposerEditorElement(ownerDocument.activeElement),
  );
  const shortcutPrefix =
    shortcutOptionCount > 0 && answerBoxFocused
      ? isMacPlatform(navigator.platform)
        ? "⌥"
        : "Alt+"
      : "";

  // Only the layout-focused pane's prompt answers number-key shortcuts.
  const paneFocusedRef = useLayoutPaneFocusedRef();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener for digit shortcuts while a question is answerable
  useEffect(() => {
    if (!activeQuestion || shortcutOptionCount === 0) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!paneFocusedRef.current) return;
      const target = event.target;
      if (isInSideChatPane(target)) return;
      // Focus starts in the answer box, where a bare digit types, so a modifier selects there.
      let digit: number;
      if (isComposerEditorElement(target)) {
        digit = answerBoxShortcutDigit(event);
      } else {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (isEditableFocused(target)) return;
        if (
          target instanceof HTMLElement &&
          target.closest(
            '[role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
          )
        ) {
          return;
        }
        digit = Number.parseInt(event.key, 10);
      }
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const optionIndex = digit - 1;
      if (optionIndex === activeQuestion.options.length) {
        writeAnswerFromShortcut(event);
        return;
      }
      if (optionIndex >= activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      event.preventDefault();
      if (event.repeat) return;
      selectOptionFromShortcut(activeQuestion.id, option.value);
    };
    ownerDocument.addEventListener("keydown", handler);
    return () => ownerDocument.removeEventListener("keydown", handler);
  }, [activeQuestion, paneFocusedRef, ownerDocument, shortcutOptionCount]);

  if (!activeQuestion) return null;

  const direction = markdownFieldsDirection(
    questions.flatMap((question) => [
      question.header ?? "",
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );
  const textAlign = direction === "rtl" ? "text-right" : "text-left";
  const markdown = (text: string, className: string) => (
    <ChatMarkdown
      text={linkBareAddresses(text)}
      cwd={cwd}
      threadRef={threadRef}
      lineBreaks
      className={cn(className, textAlign)}
    />
  );

  return (
    <Collapsible
      dir={direction}
      open={!isCollapsed}
      data-pending-user-input-options={shortcutOptionCount > 0 ? shortcutOptionCount : undefined}
      onOpenChange={(open) => setCollapsedQuestionId(open ? null : activeQuestion.id)}
      render={<ComposerRequestCard.Root data-chat-composer-request-card="question" />}
    >
      <ComposerRequestCard.Header
        render={
          <CollapsibleTrigger
            render={<button type="button" />}
            title={
              isCollapsed
                ? gt`Show the question and its options`
                : gt`Hide the question and its options`
            }
            data-pending-user-input-toggle={isCollapsed ? "collapsed" : "expanded"}
          />
        }
        icon={<MessageCircleQuestionMarkIcon className="text-ring" />}
        title={props.title}
        sub={
          isCollapsed ? (
            <span className={textAlign} dir={markdownProseDirection(activeQuestion.question)}>
              {activeQuestion.question}
            </span>
          ) : (
            props.note
          )
        }
        trailing={
          <>
            {props.trailing}
            <ComposerBanner.ToggleIcon expanded={!isCollapsed} />
          </>
        }
      />
      <CollapsiblePanel>
        {questions.length > 1 ? (
          <div
            role="group"
            aria-label={gt`Questions`}
            className="flex min-w-0 flex-wrap gap-1 ps-7.5 pe-3.25 pt-0.5 pb-1"
          >
            {questions.map((question, index) => (
              <Button
                key={question.id}
                size="xs"
                variant={index === questionIndex ? "secondary" : "ghost-muted"}
                aria-current={index === questionIndex}
                onClick={() => props.onShowQuestion(index)}
              >
                {isDialogQuestionAnswered(question, drafts[question.id]) ? <CheckIcon /> : null}
                {question.header ?? gt`Question ${{ number: index + 1 }}`}
              </Button>
            ))}
          </div>
        ) : null}
        {/* A new question starts at the top, not at the previous question's scroll offset. */}
        <ComposerBanner.Scroll key={activeQuestion.id}>
          <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
            <ComposerRequestCard.Body>
              <div id={questionTextId}>{markdown(activeQuestion.question, "text-foreground")}</div>
              {activeQuestion.background === null
                ? null
                : markdown(activeQuestion.background, "pt-1 text-meta text-muted-foreground")}
            </ComposerRequestCard.Body>
            {activeQuestion.options.length > 0 || writesInComposer ? (
              <ComposerRequestCard.Well
                ref={optionsRef}
                role="group"
                aria-labelledby={questionTextId}
                density="options"
              >
                {activeQuestion.options.map((option, index) => (
                  // The preview sits outside the row: a click on a single-select option advances.
                  <div key={`${activeQuestion.id}:${option.value}`}>
                    <QuestionOptionRow
                      textAlign={textAlign}
                      label={option.label}
                      recommended={option.recommended}
                      description={
                        option.description === null
                          ? null
                          : markdown(option.description, "text-caption text-dim-foreground")
                      }
                      multiSelect={activeQuestion.multiSelect === true}
                      selected={
                        isSelected(option) ||
                        (optimisticSingleSelect?.questionId === activeQuestion.id &&
                          optimisticSingleSelect.optionValue === option.value)
                      }
                      shortcutKey={index < 9 ? index + 1 : null}
                      shortcutPrefix={shortcutPrefix}
                      disabled={optionsDisabled}
                      onSelect={() => handleOptionSelection(activeQuestion.id, option.value)}
                    />
                    {option.preview === null
                      ? null
                      : markdown(option.preview, "ps-8.5 pe-2 pb-1.5 text-meta text-foreground/70")}
                  </div>
                ))}
                {writesInComposer ? (
                  <QuestionOptionRow
                    textAlign={textAlign}
                    label={gt`Let me write an answer`}
                    recommended={false}
                    description={
                      customAnswer === "" ? null : (
                        <span
                          className="line-clamp-2 text-caption text-dim-foreground"
                          dir={textDirection(customAnswer)}
                        >
                          {customAnswer}
                        </span>
                      )
                    }
                    multiSelect={activeQuestion.multiSelect === true}
                    selected={customAnswer !== ""}
                    shortcutKey={
                      activeQuestion.options.length < 9 ? activeQuestion.options.length + 1 : null
                    }
                    shortcutPrefix={shortcutPrefix}
                    disabled={disabled}
                    onSelect={handleWriteAnswer}
                  />
                ) : null}
              </ComposerRequestCard.Well>
            ) : null}
            {ownAnswer?.kind === "field" ? (
              <div className="ps-7.5 pe-3.25 pt-1 pb-0.5">{ownAnswer.field}</div>
            ) : null}
          </div>
        </ComposerBanner.Scroll>
        <ComposerRequestCard.Footer>
          {activeQuestion.multiSelect ? (
            <span className="min-w-0 truncate text-dim-foreground">
              <T>Select one or more options.</T>
            </span>
          ) : null}
          <ComposerRequestCard.Spacer />
          {props.actions}
          {submit === null ? null : (
            <Button
              size="sm"
              variant="default"
              disabled={submit.disabled || disabled}
              aria-keyshortcuts="Enter"
              onClick={submit.onSubmit}
            >
              {submit.label}
              <ComposerRequestCard.EnterKey />
            </Button>
          )}
        </ComposerRequestCard.Footer>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function clearTimer(timer: RefObject<number | null>) {
  if (timer.current === null) return;
  window.clearTimeout(timer.current);
  timer.current = null;
}

function QuestionOptionRow(props: {
  readonly textAlign: "text-left" | "text-right";
  readonly label: string;
  readonly recommended: boolean;
  readonly description: ReactNode;
  readonly multiSelect: boolean;
  readonly selected: boolean;
  readonly shortcutKey: number | null;
  readonly shortcutPrefix: string;
  readonly disabled: boolean;
  readonly onSelect: () => void;
}) {
  const { selected, disabled } = props;
  const descriptionId = useId();
  return (
    // The description can hold links, which a button can't, so the row takes the click.
    <div
      role="presentation"
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("a") !== null) return;
        if (!disabled) props.onSelect();
      }}
      className={cn(
        "rounded-row px-2.5 py-2 text-foreground transition-colors duration-150 has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-inset has-[button:focus-visible]:ring-ring",
        selected
          ? "bg-selection-neutral forced-colors:outline-solid forced-colors:outline-2 forced-colors:-outline-offset-2"
          : "bg-transparent hover:surface-ghost-hover",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
      )}
    >
      <button
        type="button"
        role={props.multiSelect ? "checkbox" : "radio"}
        aria-checked={selected}
        aria-describedby={props.description === null ? undefined : descriptionId}
        disabled={disabled}
        className={cn(props.textAlign, "flex w-full cursor-[inherit] items-center outline-none")}
      >
        {props.shortcutKey !== null ? (
          <kbd className="me-2.5 flex h-5 min-w-5 shrink-0 items-center justify-center rounded-kbd surface-raised px-1 text-micro text-muted-foreground tabular-nums">
            {`${props.shortcutPrefix}${props.shortcutKey}`}
          </kbd>
        ) : null}
        <span className="min-w-0 flex-1 text-body" dir={textDirection(props.label)}>
          {props.label}
          {props.recommended ? (
            <>
              {" "}
              <Badge variant="secondary" size="sm">
                <T>Recommended</T>
              </Badge>
            </>
          ) : null}
        </span>
        <span
          aria-hidden
          className={cn(
            "ms-2.5 flex size-4 shrink-0 items-center justify-center",
            props.multiSelect && "rounded-kbd border border-foreground/55",
            props.multiSelect &&
              (selected ? "surface-gloss-on text-primary-foreground" : "surface-well"),
          )}
        >
          {selected ? <CheckIcon className={props.multiSelect ? "size-3" : "size-3.5"} /> : null}
        </span>
      </button>
      {props.description === null ? null : (
        <div id={descriptionId} className={cn("pe-6.5", props.shortcutKey !== null && "ps-7.5")}>
          {props.description}
        </div>
      )}
    </div>
  );
}

function isComposerEditorElement(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    !isInSideChatPane(target) &&
    target.closest('[data-testid="composer-editor"]') !== null
  );
}

function subscribeToDocumentFocus(doc: Document, onChange: () => void) {
  doc.addEventListener("focusin", onChange);
  doc.addEventListener("focusout", onChange);
  return () => {
    doc.removeEventListener("focusin", onChange);
    doc.removeEventListener("focusout", onChange);
  };
}

// Option+digit, plus Control+digit on macOS; the digit comes from event.code. Numpad is excluded
// (Alt+numpad enters character codes on Windows). On macOS, Option+digit that types printable
// ASCII (UK `#`, German `[`) keeps typing; AZERTY Alt+Digit1 reports `&` off macOS and still picks.
function answerBoxShortcutDigit(event: globalThis.KeyboardEvent): number {
  if (event.metaKey || event.shiftKey) return Number.NaN;
  const isMac = isMacPlatform(navigator.platform);
  const optionDigit = event.altKey && !event.ctrlKey;
  const controlDigit = event.ctrlKey && !event.altKey && isMac;
  if (!optionDigit && !controlDigit) return Number.NaN;
  if (optionDigit && isMac && /^[!-/:-~]$/.test(event.key)) return Number.NaN;
  const match = /^Digit([1-9])$/.exec(event.code);
  return match ? Number(match[1]) : Number.NaN;
}
