import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isBoundMessage } from "@t3tools/shared/composerContextReferences";
import { useNavigate } from "@tanstack/react-router";
import {
  CircleAlertIcon,
  CloudUploadIcon,
  PencilIcon,
  RotateCwIcon,
  Trash2Icon,
} from "lucide-react";
import { memo, useEffect, useState } from "react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useComposerDraftStore } from "../../composerDraftStore";
import {
  durableCommandOutbox,
  restoredComposerContent,
  useDurableCommandOutbox,
  useOutboxEntries,
  type DurableComposerEntry,
  type RestoredComposerContent,
} from "../../durableCommandOutbox";
import { appendToThreadDraft } from "../../questionAttachments";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { readThreadShell } from "../../state/entities";
import { selectAgain } from "../../state/pageSelections";
import { buildThreadRouteParams } from "../../threadRoutes";
import { cn, randomUUID } from "~/lib/utils";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ComposerBanner } from "./ComposerBanner";
import { NoticeContent } from "./ComposerBannerStack";
import { presentDurableOutboxEntries, retryCountdownText } from "./durableOutboxPresentation";

/** Delivers saved messages for the whole session and reports rejections wherever the user is. */
export function DurableOutboxDelivery() {
  const navigate = useNavigate();
  const m = useMessages();
  const onRejected = (entry: DurableComposerEntry) => {
    const threadRef = scopeThreadRef(entry.command.environmentId, entry.command.threadId);
    const open = () => {
      const draftId =
        readThreadShell(threadRef) === null
          ? useComposerDraftStore.getState().getDraftIdByRef(threadRef)
          : null;
      void (draftId
        ? navigate({ to: "/draft/$draftId", params: { draftId } })
        : navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          }));
    };
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("A saved message was not delivered")),
        ...(entry.state._tag === "Rejected" ? { description: entry.state.failure.message } : {}),
        actionProps: { children: m(msg({ context: "verb" })`Open`), onClick: open },
      }),
    );
  };
  useDurableCommandOutbox(onRejected);
  return null;
}

/** What the composer gets of a message the user edits. A page's answers are selected again instead. */
function contentToEdit(entry: DurableComposerEntry): RestoredComposerContent | null {
  if (!entry.command.fromPage) return restoredComposerContent(entry);
  const rest = selectAgain(entry.command);
  return rest === "" ? null : { text: rest, images: [], files: [], createsThread: false };
}

interface DurableOutboxStripProps {
  readonly entries: ReadonlyArray<DurableComposerEntry>;
  readonly connected: boolean;
  /** Puts a message taken back from the outbox into the composer. */
  readonly onRestore: (content: RestoredComposerContent) => void;
  readonly className?: string;
}

export const DurableOutboxStrip = memo(function DurableOutboxStrip({
  entries,
  connected,
  onRestore,
  className,
}: DurableOutboxStripProps) {
  const gt = useGT();
  const messages = useMessages();
  const views = presentDurableOutboxEntries(entries, connected, messages);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const countingDown = views.some((view) => view.retryAt !== null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The retry countdown ticks with the wall clock.
  useEffect(() => {
    if (!countingDown) return;
    const interval = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [countingDown]);

  if (views.length === 0) return null;

  const run = async (id: number, action: () => Promise<void>) => {
    setBusyId(id);
    setActionError(null);
    try {
      await action();
    } catch (cause) {
      setActionError(
        cause instanceof Error ? cause.message : gt`The saved message could not change.`,
      );
    }
    setBusyId(null);
  };

  return (
    <div
      data-composer-banner-surface="detached"
      data-durable-outbox-strip="true"
      aria-label={gt`Messages waiting to send (${{ count: views.length }})`}
      className={cn(
        "relative isolate mb-2 rounded-card py-1 before:pointer-events-none before:absolute! before:inset-0 before:-z-1 before:rounded-card before:surface-card",
        className,
      )}
    >
      <ComposerBanner.Scroll>
        {views.map((view) => {
          const { entry } = view;
          const busy = busyId === entry.id;
          const countdown = retryCountdownText(view.retryAt, nowMs, messages);
          return (
            <ComposerBanner.Root
              key={entry.id}
              data-outbox-state={entry.state._tag}
              variant={view.rejected ? "error" : "info"}
            >
              <ComposerBanner.Row>
                <ComposerBanner.Icon>
                  {view.rejected ? <CircleAlertIcon /> : <CloudUploadIcon />}
                </ComposerBanner.Icon>
                <NoticeContent
                  item={{
                    id: String(entry.id),
                    variant: view.rejected ? "error" : "info",
                    icon: null,
                    title: view.pageWords === null ? view.preview : view.status,
                    description: (
                      <>
                        {view.pageWords === null ? view.status : null}
                        {countdown === null ? null : ` ${countdown}.`}
                      </>
                    ),
                  }}
                />
                <ComposerBanner.Actions>
                  {view.retryLabel === null ? null : (
                    <Button
                      type="button"
                      size="xs"
                      variant={view.rejected ? "secondary" : "ghost"}
                      disabled={busy}
                      onClick={() =>
                        void run(entry.id, () =>
                          durableCommandOutbox().retry(entry.id, CommandId.make(randomUUID())),
                        )
                      }
                    >
                      <RotateCwIcon aria-hidden="true" />
                      {view.retryLabel}
                    </Button>
                  )}
                  {view.canTakeBack ? (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onClick={() =>
                          void run(entry.id, async () => {
                            const removed = await durableCommandOutbox().discard(entry.id);
                            const content = removed && contentToEdit(removed);
                            if (content) onRestore(content);
                          })
                        }
                      >
                        <PencilIcon aria-hidden="true" />
                        <T context="verb">Edit</T>
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Discard saved message`}
                        disabled={busy}
                        onClick={() =>
                          void run(entry.id, async () => {
                            await durableCommandOutbox().discard(entry.id);
                          })
                        }
                      >
                        <Trash2Icon aria-hidden="true" />
                      </Button>
                    </>
                  ) : null}
                </ComposerBanner.Actions>
              </ComposerBanner.Row>
              {view.pageWords === null ? null : (
                <ComposerBanner.Children className="whitespace-pre-line text-foreground wrap-anywhere">
                  {view.pageWords}
                </ComposerBanner.Children>
              )}
            </ComposerBanner.Root>
          );
        })}
      </ComposerBanner.Scroll>
      {actionError ? (
        <p className="px-3.5 pb-2.5 text-meta text-destructive-foreground" role="alert">
          {actionError}
        </p>
      ) : null}
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {views.map((view) => `${view.preview}: ${view.status}`).join(" ")}
      </span>
    </div>
  );
});

/**
 * The thread's refused answers, for a place that shows its page or its asks apart from the
 * composer. What Edit gives the composer waits there, in the thread.
 */
export function RefusedAnswers(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onEditInComposer: () => void;
}) {
  const { environmentId, threadId } = props.threadRef;
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const entries = useOutboxEntries().filter(
    ({ command, state }) =>
      state._tag === "Rejected" &&
      command.environmentId === environmentId &&
      command.threadId === threadId &&
      isBoundMessage(command),
  );
  return (
    <DurableOutboxStrip
      entries={entries}
      connected={connected}
      onRestore={({ text }) => {
        appendToThreadDraft(environmentId, threadId, text);
        props.onEditInComposer();
      }}
    />
  );
}
