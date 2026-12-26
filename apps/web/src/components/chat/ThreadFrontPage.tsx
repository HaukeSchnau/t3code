import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  FRONT_PAGE_SETTLE_MS,
  frontPageIsNew,
  type ThreadView,
} from "@t3tools/client-runtime/state/front-page";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadFrontPage as FrontPage } from "@t3tools/contracts/threadFrontPage";
import { HTML_RENDER_MIN_HEIGHT } from "@t3tools/shared/htmlRender";
import { T, useGT } from "gt-react";
import { type ReactNode, useState } from "react";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import type { PendingApproval } from "~/session-logic";
import { createPositionMemory } from "../files/previewPosition";
import { Button } from "../ui/button";
import { StatusDot } from "../ui/status-dot";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { TimelineChildApprovalCard } from "./ChildThreadApprovals";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { TimelineApprovalCard } from "./TimelinePendingApprovalRow";
import { selectPendingCardRequests } from "./threadSelections";
import { useQuietThreadVisibleTurnItemsValue } from "~/state/entities";

/** Switches a thread between the page its agent keeps current and the conversation. */
export function ThreadViewSwitch(props: {
  readonly frontPage: FrontPage;
  readonly view: ThreadView | undefined;
  readonly onViewChange: (view: ThreadView) => void;
}) {
  const gt = useGT();
  const isNew = props.view !== "page" && frontPageIsNew(props.frontPage);
  return (
    <ToggleGroup
      aria-label={gt`Page or chat`}
      value={[props.view ?? "chat"]}
      onValueChange={([next]) => {
        if (next === "page" || next === "chat") props.onViewChange(next);
      }}
    >
      <Toggle value="page" aria-label={isNew ? gt`Page, changed since you last looked` : undefined}>
        <T context="the page a thread's agent keeps current">Page</T>
        {isNew ? <StatusDot tone="info" /> : null}
      </Toggle>
      <Toggle value="chat">
        <T context="a thread's conversation">Chat</T>
      </Toggle>
    </ToggleGroup>
  );
}

/**
 * What the agent stopped for, as the conversation shows it, above a page the agent can't update
 * until the user acts. A question's card is part of the composer, which stays below the page.
 */
export function FrontPageRequests(props: {
  readonly threadRef: ScopedThreadRef;
  readonly approvals: ReadonlyArray<PendingApproval>;
  readonly childApprovals: ReadonlyArray<ChildThreadApproval>;
  readonly detailRef: ScopedThreadRef | null;
  readonly workspaceRoot: string | undefined;
  readonly canOperateThread: boolean;
  readonly respondingRequestIds: ReadonlyArray<RuntimeRequestId>;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const { environmentId } = props.threadRef;
  const items = useQuietThreadVisibleTurnItemsValue(props.detailRef, selectPendingCardRequests);
  return (
    <div className="flex flex-col gap-3 not-empty:mb-4">
      {props.approvals.map((approval) => (
        <TimelineApprovalCard
          key={approval.requestId}
          environmentId={environmentId}
          approval={approval}
          workspaceRoot={props.workspaceRoot}
          disabled={!props.canOperateThread}
          isResponding={props.respondingRequestIds.includes(approval.requestId)}
          enableShortcuts={approval === props.approvals[0]}
          onRespond={props.onRespond}
        />
      ))}
      {props.childApprovals.map((entry) => (
        <TimelineChildApprovalCard
          key={entry.approval.requestId}
          entry={entry}
          onOpenThread={() => props.onOpenThread(entry.thread.threadId)}
        />
      ))}
      {items.map(({ item, visibility }) => {
        const card = { environmentId, visibility };
        if (item.type === "secret_request" && item.secretStatus === "pending") {
          return <SecretRequestCard key={item.id} {...card} item={item} />;
        }
        return item.type === "link_request" && item.linkStatus === "pending" ? (
          <LinkRequestCard key={item.id} {...card} item={item} />
        ) : null;
      })}
    </div>
  );
}

const readerPlaces = createPositionMemory<number>();

function keepReaderPlace(threadKey: string, scroller: HTMLElement, content: HTMLElement) {
  let place = readerPlaces.get(threadKey) ?? 0;
  const onScroll = () => {
    const placeOnShortPage = Math.min(place, scroller.scrollHeight - scroller.clientHeight);
    const movedByReader = Math.abs(scroller.scrollTop - placeOnShortPage) > 1;
    if (!movedByReader) return;
    place = scroller.scrollTop;
    readerPlaces.set(threadKey, place);
  };
  const stopResize = observeResize(content, () => {
    scroller.scrollTop = place;
  });
  scroller.addEventListener("scroll", onScroll);
  return () => {
    stopResize();
    scroller.removeEventListener("scroll", onScroll);
  };
}

/**
 * The page a thread's agent keeps current, in place of the conversation. A new version loads behind
 * the one on screen and takes its place once drawn, so the reader keeps their scroll position and
 * never sees a blank page.
 */
export function ThreadFrontPage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly frontPage: FrontPage;
  /** Room for the composer, which lies over the end of the page. */
  readonly bottomInset: number;
  readonly requests: ReactNode;
  readonly onAsksShown: (askIds: ReadonlyArray<string>) => void;
  readonly onSendMessage:
    | ((text: string, context: OrchestrationMessageContext) => Promise<void>)
    | undefined;
}) {
  const { frontPage } = props;
  const threadKey = scopedThreadKey(props.threadRef);
  const [shown, setShown] = useState(frontPage);
  const [settled, setSettled] = useState<string | null>(null);
  const isNext = shown.attachmentId !== frontPage.attachmentId;
  if (isNext && settled === frontPage.attachmentId) setShown(frontPage);
  // Loads again after the reader changed the page on screen meanwhile: once behind it, then in its
  // place, since a page that saves all the time would otherwise never make way.
  const [reloads, setReloads] = useState<Readonly<Record<string, number>>>({});
  const reloadsOf = (version: string) => reloads[version] ?? 0;
  const takeOver = (version: string, isLatest: () => boolean) =>
    setTimeout(() => {
      const count = reloadsOf(version);
      if (!isLatest()) setReloads((current) => ({ ...current, [version]: count + 1 }));
      if (isLatest() || count > 0) setSettled(version);
    }, FRONT_PAGE_SETTLE_MS);
  const [failure, setFailure] = useState<{ version: string; retry: () => void } | null>(null);
  const failed = isNext && failure?.version === frontPage.attachmentId ? failure : null;
  const followFailure = (version: string) => (retry: (() => void) | null) =>
    setFailure(retry === null ? null : { version, retry });
  return (
    <div
      className="scrollbar-gutter-both absolute inset-0 overflow-x-hidden overflow-y-auto overscroll-y-contain [overflow-anchor:none]"
      style={{ paddingBottom: props.bottomInset, scrollPaddingBottom: props.bottomInset }}
    >
      <div className="h-[var(--timeline-top-inset,0px)]" />
      <div
        ref={(content: HTMLDivElement) =>
          keepReaderPlace(threadKey, content.parentElement!, content)
        }
        className="chat-composer-lane pt-4"
      >
        <div className="mx-auto w-full max-w-(--chat-content-max-width)">
          {props.requests}
          {failed === null ? null : (
            <div
              role="status"
              className="mb-3 flex items-center gap-2 text-meta text-muted-foreground"
            >
              <T>The newest version of this page could not load.</T>
              <Button size="xs" variant="secondary" onClick={failed.retry}>
                <T context="verb">Retry</T>
              </Button>
            </div>
          )}
          <div className="relative">
            {(isNext ? [shown, frontPage] : [frontPage]).map((version) => {
              const waits = isNext && version === frontPage;
              const htmlRender = {
                attachmentId: version.attachmentId,
                title: version.title,
                height: HTML_RENDER_MIN_HEIGHT,
              };
              return (
                <div
                  key={`${version.attachmentId}:${reloadsOf(version.attachmentId)}`}
                  className={cn(waits && "invisible absolute inset-x-0 top-0")}
                  inert={waits}
                >
                  <HtmlRenderFrame
                    environmentId={props.threadRef.environmentId}
                    htmlRender={{ ...htmlRender, attachmentId: version.renderId }}
                    versions={[{ itemId: version.attachmentId, htmlRender }]}
                    threadRef={props.threadRef}
                    behind={waits}
                    onPageShown={
                      waits ? (isLatest) => takeOver(version.attachmentId, isLatest) : undefined
                    }
                    onUnavailable={waits ? followFailure(version.attachmentId) : undefined}
                    onAsksShown={waits ? undefined : props.onAsksShown}
                    onSendMessage={props.onSendMessage}
                  />
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
