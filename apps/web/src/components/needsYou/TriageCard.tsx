import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  needsYouAnswers,
  needsYouAnswerSent,
  needsYouCard,
  needsYouPageFrame,
  needsYouPageFromIndex,
  needsYouEarlierAsk,
  needsYouDraftTakes,
  needsYouDraftTarget,
  needsYouReplyTarget,
  type NeedsYouDraftAsk,
  type NeedsYouDraftTarget,
  TRIAGE_SNOOZE_MS,
} from "@t3tools/client-runtime/state/needs-you-triage";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { useNavigate } from "@tanstack/react-router";
import { AlarmClockIcon, ArrowUpRightIcon, SendIcon, SkipForwardIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef } from "react";
import { T, useGT, useMessages } from "gt-react";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useThreadActions } from "~/hooks/useThreadActions";
import { DictatedFieldMic, DictatedTextarea, useDictatedField } from "~/speech/useTextFieldSpeech";
import { useProject, useQuietThreadProjection, useThreadVisibleTurnItems } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { useIsAnswered } from "~/state/pageSelections";
import { htmlRenderEnvironment } from "~/state/htmlRender";
import { useEnvironmentQuery } from "~/state/query";
import { appendToThreadDraft } from "~/questionAttachments";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import {
  formatRelativeElapsed,
  relativeTimeElapsedMs,
} from "@t3tools/client-runtime/relative-time";
import { threadNeedKindLabel } from "@t3tools/client-runtime/state/thread-inbox";
import { buildThreadRouteParams } from "~/threadRoutes";
import ChatMarkdown from "../ChatMarkdown";
import { HtmlRenderFrame } from "../chat/HtmlRenderFrame";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { queuePageMessage, replyToAsk } from "./askReply";
import { isTriageEscape, triageKeyAction, triageKeyTarget, triageReplySends } from "./triageKeys";
import { RefusedAnswers } from "../chat/DurableOutboxStrip";
import { PageSelectionBar } from "../chat/PageSelectionBar";
import { LinkedText } from "../LinkedText";
import { AskOptionText } from "./AskOptionText";

const snoozedUntil = () => new Date(Date.now() + TRIAGE_SNOOZE_MS).toISOString();

/** One thread that needs you: what it asks, what the agent said last, and the ways to answer. */
export function TriageCard(props: {
  readonly thread: EnvironmentThreadShell;
  readonly threadRef: ScopedThreadRef;
  readonly draft: string;
  /** The stored draft, for a dictation that finishes after the card is gone. */
  /** Brings this card back to the front of the deck. */
  readonly onOpen: () => void;
  readonly readDraft: () => {
    readonly text: string;
    readonly target: NeedsYouDraftTarget | undefined;
  };
  /** The ask the draft was started for; absent while there is no draft. */
  readonly draftTarget: NeedsYouDraftTarget | undefined;
  /** The thread's reply or answer is on its way, also one from before triage or the app closed. */
  readonly sending: boolean;
  /** `ask` is the card's ask, which a draft started now answers. */
  readonly onDraftChange: (text: string, start: NeedsYouDraftTarget | null) => void;
  /** Sends unless one is on its way; a send that went out with `text` clears that draft. */
  readonly send: (deliver: () => Promise<boolean>, text?: string) => Promise<boolean>;
  /** The same for the page's sends, refused while one is on its way. */
  readonly sendFromPage: (deliver: () => Promise<boolean>) => Promise<void>;
  readonly onStep: (delta: 1 | -1) => void;
}) {
  const { thread, threadRef, sending } = props;
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const nowMinute = useNowMinute();
  const project = useProject(scopeProjectRef(thread.environmentId, thread.projectId));
  const rows = useThreadVisibleTurnItems(threadRef);
  const structure = useQuietThreadProjection(threadRef);
  const connected = useConnectedEnvironmentIds().includes(threadRef.environmentId);
  const { snoozeThread, dismissThreadAsks } = useThreadActions();
  const respondToUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });

  const {
    need,
    ask,
    askOptions,
    lostQuestion,
    latest,
    page,
    question,
    waitingOn,
    replyMode,
    answersHere,
  } = needsYouCard({
    thread,
    rows,
    requests: structure === null ? null : derivePendingThreadRequests(structure.projection),
    asks: structure?.projection.thread.asks,
  });
  // A page further back than the loaded timeline comes from the thread's page index.
  const indexedPages = useEnvironmentQuery(
    page !== null && needsYouPageFromIndex(page)
      ? htmlRenderEnvironment.pages({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, renderId: page.renderId, filter: "all", limit: 1 },
        })
      : null,
  );
  const pageFrame =
    page === null ? null : needsYouPageFrame(page, indexedPages.data?.pages ?? null);
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const snoozable = canSnooze(thread, { now: `${nowMinute}:00.000Z` });
  const cwd =
    project === null
      ? undefined
      : projectScriptCwd({
          project: { cwd: project.workspaceRoot },
          worktreePath: thread.worktreePath,
        });

  const fail = (title: string, error: unknown) =>
    toastManager.add({
      type: "error",
      title,
      description: error instanceof Error ? error.message : undefined,
    });

  // A reply names the card's ask, so it answers that ask alone. It is on its way until the
  // outbox delivers or drops it.
  const queueReply = (text: string, to: NeedsYouDraftAsk) =>
    replyToAsk(threadRef, thread, to, text).catch((error: unknown) => {
      fail("Could not send the reply", error);
      return false;
    });
  // A typed reply answers the ask it was started for, even once a newer ask or a question of the
  // agent took its place.
  const replyCard = { replyMode, ask, question };
  const target = needsYouReplyTarget(replyCard, props.draftTarget);
  const draftAsk = target?.kind === "message" ? target.ask : null;
  const earlierAsk = needsYouEarlierAsk(draftAsk, ask);

  const answer = async (reply: Parameters<typeof needsYouAnswers>[1]) => {
    const answers = question === null ? null : needsYouAnswers(question, reply);
    if (question === null || answers === null) return false;
    const result = await respondToUserInput({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, requestId: question.requestId, answers },
    });
    return needsYouAnswerSent(result, (error) => fail("Could not send the answer", error));
  };

  const submitReply = (draft: string) => {
    if (sending || draft.trim().length === 0 || target === null || target.kind === "ended") return;
    void props.send(
      () =>
        target.kind === "answer" ? answer({ text: draft }) : queueReply(draft.trim(), target.ask),
      draft,
    );
  };
  // The draft's target names the dictation, so a transcript lands on the ask it was spoken for
  // even when a newer one took the card meanwhile.
  const startTarget = needsYouDraftTarget(replyCard);
  const dictationTarget = props.draftTarget ?? startTarget;
  const setDraft = (text: string) => props.onDraftChange(text, startTarget);
  const takesTranscript = () =>
    needsYouDraftTakes(
      dictationTarget,
      props.readDraft().target,
      appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(threadRef)),
    );
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const reply = useDictatedField({
    environmentId: threadRef.environmentId,
    projectId: thread.projectId,
    ownerKey: JSON.stringify([
      "triage",
      threadRef.environmentId,
      threadRef.threadId,
      dictationTarget?.kind === "message"
        ? [dictationTarget.ask.id, dictationTarget.ask.text]
        : (dictationTarget?.requestId ?? null),
      // An ended question leaves its recording to the stored draft, which sends it to the thread.
      dictationTarget?.kind === "question" && target?.kind !== "answer",
    ]),
    label: thread.title,
    persistentDraft: {
      readStoredText: () => (takesTranscript() ? props.readDraft().text : ""),
      commitStoredText: (text) => {
        if (takesTranscript()) props.onDraftChange(text, dictationTarget);
        else appendToThreadDraft(threadRef.environmentId, threadRef.threadId, text);
      },
      open: () => {
        props.onOpen();
        void navigate({ to: "/triage" });
      },
    },
    text: props.draft,
    textareaRef: replyRef,
    onTextChange: setDraft,
    onSubmit: submitReply,
    presented: target !== null,
    disabled: target?.kind === "ended",
  });
  const optionsDisabled = sending || reply.speech.blocksSubmission;

  const pickOption = (option: string) => {
    if (!sending) void props.send(() => answer({ option }));
  };
  // Also once it went out, until the thread's lists hear that the ask is closed.
  const answered = useIsAnswered(threadRef, structure?.projection.thread.asks, ask);
  const pickAskOption = (option: string) => {
    if (!sending && !answered && ask !== null) void props.send(() => queueReply(option, ask));
  };

  const openThread = () =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  const snooze = () => {
    if (!snoozable) return;
    void snoozeThread(threadRef, snoozedUntil());
  };
  const dismiss = () => {
    if (ask !== null) void dismissThreadAsks(threadRef, ask.id);
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const action = triageKeyAction(event, triageKeyTarget(event.target));
    if (action === null) return;
    event.preventDefault();
    if (action === "next") props.onStep(1);
    else if (action === "previous") props.onStep(-1);
    else if (action === "open") openThread();
    else if (action === "snooze") snooze();
    else dismiss();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the deck's letter keys listen on the window while the card is shown
  useEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (need === null) return null;
  const kindLabel = threadNeedKindLabel(need);
  const waitedMs = need.since === null ? null : relativeTimeElapsedMs(need.since, nowMs);
  const waited = waitedMs === null ? null : formatRelativeElapsed(waitedMs, m);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="triage-card">
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-5 py-6 wrap-anywhere [--inline-button-text-align:start] [--inline-button-white-space:normal]">
          <div className="flex min-w-0 flex-col gap-1">
            <p className="flex min-w-0 items-center gap-2 text-meta text-muted-foreground">
              <span className="min-w-0 truncate">
                {project?.isScratch ? gt`No project` : (project?.title ?? gt`Project`)}
              </span>
              <span className="shrink-0">{kindLabel}</span>
              {waited === null ? null : (
                <span className="shrink-0 tabular-nums">
                  {waited.suffix === null
                    ? gt`just now`
                    : gt`waiting ${{ duration: waited.value }}`}
                </span>
              )}
            </p>
            <h2 className="text-title">{thread.title}</h2>
          </div>
          {need.text !== null ? (
            <div className="flex flex-col gap-1 rounded-card surface-card px-4 py-3">
              <p className="text-label">
                <LinkedText text={need.text} />
              </p>
              {lostQuestion === null ? null : (
                <p className="whitespace-pre-wrap wrap-anywhere text-body">
                  <LinkedText text={lostQuestion} />
                </p>
              )}
              {ask?.why === undefined ? null : (
                <p className="text-body text-muted-foreground">
                  <LinkedText text={ask.why} />
                </p>
              )}
            </div>
          ) : null}
          {askOptions.length === 0 ? null : (
            <section className="flex flex-col gap-1.5" aria-label={gt`Options`}>
              {askOptions.map((option) => (
                <Button
                  key={option.label}
                  className="w-full justify-start"
                  size="multiline"
                  variant="secondary"
                  disabled={optionsDisabled || answered}
                  onClick={() => pickAskOption(option.label)}
                >
                  <AskOptionText option={option} />
                </Button>
              ))}
            </section>
          )}
          {need.kind === "page" ? (
            pageFrame !== null ? (
              <HtmlRenderFrame
                // The page's render id: the thread's next page starts at its newest version.
                key={pageFrame.render.attachmentId}
                environmentId={threadRef.environmentId}
                htmlRender={pageFrame.render}
                versions={pageFrame.versions}
                threadRef={threadRef}
                onSendMessage={(text, context) =>
                  props.sendFromPage(() => queuePageMessage(threadRef, thread, { text, context }))
                }
              />
            ) : page?.attachmentId === undefined ||
              (structure !== null && (indexedPages.isSuccess || indexedPages.error !== null)) ? (
              // No version showed the ask's current line yet, or neither the timeline nor the
              // page index holds the one that did.
              <p className="text-body text-muted-foreground">
                <T>The page is further back in the thread. Open the thread to see it.</T>
              </p>
            ) : (
              <Skeleton className="h-40 w-full" />
            )
          ) : null}
          {question !== null ? (
            <section className="flex flex-col gap-2" aria-label={gt`Question`}>
              <p className="text-label">
                <LinkedText text={question.question} />
              </p>
              <div className="flex flex-col gap-1.5">
                {question.options.map((option) => (
                  <Button
                    key={option.value ?? option.label}
                    className="w-full justify-start"
                    size="multiline"
                    variant="secondary"
                    disabled={optionsDisabled}
                    onClick={() => pickOption(option.value ?? option.label)}
                  >
                    <span className="flex min-w-0 flex-col items-start text-start">
                      <span className="text-body">{option.label}</span>
                      <span className="text-caption text-dim-foreground">{option.description}</span>
                    </span>
                  </Button>
                ))}
              </div>
            </section>
          ) : null}
          {waitingOn.length > 0 ? (
            <ul className="flex flex-col gap-1.5 rounded-card surface-card px-4 py-3 text-label">
              {waitingOn.map((text) => (
                <li key={text}>
                  <LinkedText text={text} />
                </li>
              ))}
            </ul>
          ) : null}
          <section className="flex min-w-0 flex-col gap-2" aria-label={gt`Last message`}>
            <h3 className="text-meta text-muted-foreground">
              <T>Last message</T>
            </h3>
            {latest !== null ? (
              <div className="min-w-0 rounded-card surface-card px-4 py-3">
                <ChatMarkdown
                  text={latest.text}
                  cwd={cwd}
                  threadRef={threadRef}
                  isStreaming={latest.streaming}
                  lineBreaks={shouldPreserveAssistantLineBreaks(latest.text)}
                />
              </div>
            ) : structure !== null ? (
              <p className="text-body text-muted-foreground">
                <T>The agent has not written yet.</T>
              </p>
            ) : connected ? (
              <Skeleton className="h-24 w-full" />
            ) : (
              <p className="text-body text-muted-foreground">
                <T>Its environment is not connected.</T>
              </p>
            )}
          </section>
        </div>
      </div>
      <footer className="shrink-0 border-t border-divider px-5 py-3">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
          <RefusedAnswers threadRef={threadRef} onEditInComposer={openThread} />
          <PageSelectionBar threadRef={threadRef} />
          {target?.kind === "ended" ? (
            <p className="text-meta text-muted-foreground">
              {gt`The question this answer was for has ended. Clear it to reply to what waits now.`}
            </p>
          ) : null}
          {target !== null && earlierAsk !== null ? (
            <p className="text-meta text-muted-foreground">
              {gt`Your reply answers an earlier ask: ${{ ask: earlierAsk.text }}`}
            </p>
          ) : null}
          {target !== null ? (
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <DictatedTextarea
                  speech={reply.speech}
                  textareaRef={replyRef}
                  aria-label={
                    target.kind === "answer" ? gt`Your answer` : gt({ context: "noun" })`Reply`
                  }
                  placeholder={
                    target.kind === "answer" ? gt`Or type your answer` : gt`Reply to the agent`
                  }
                  rows={2}
                  value={props.draft}
                  onValueChange={setDraft}
                  onKeyDown={(event) => {
                    // Esc leaves the box; the next Esc closes triage.
                    if (isTriageEscape(event.nativeEvent)) event.currentTarget.blur();
                    if (!triageReplySends(event.nativeEvent)) return;
                    event.preventDefault();
                    reply.submit();
                  }}
                />
              </div>
              <DictatedFieldMic
                speech={reply.speech}
                disabled={sending || target.kind === "ended"}
              />
              <Button
                aria-label={gt({ context: "verb" })`Send`}
                size="icon"
                disabled={
                  sending ||
                  reply.speech.preparing ||
                  (props.draft.trim().length === 0 && !reply.speech.blocksSubmission) ||
                  target.kind === "ended"
                }
                onClick={() => reply.submit()}
              >
                <SendIcon />
              </Button>
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="standard"
              variant={answersHere ? "ghost" : "default"}
              onClick={openThread}
            >
              <ArrowUpRightIcon />
              {answersHere ? gt`Open thread` : gt`Open thread to answer`}
              <Kbd>O</Kbd>
            </Button>
            <Button size="standard" variant="ghost" disabled={!snoozable} onClick={snooze}>
              <AlarmClockIcon />
              <T>Snooze 1 h</T>
              <Kbd>S</Kbd>
            </Button>
            {ask !== null ? (
              <Button size="standard" variant="ghost" onClick={dismiss}>
                <SkipForwardIcon />
                <T context="verb, skip the agent's question">Skip</T>
                <Kbd>X</Kbd>
              </Button>
            ) : null}
          </div>
        </div>
      </footer>
    </div>
  );
}
