import { CircleAlertIcon, RefreshCwIcon } from "lucide-react";
import {
  createContext,
  use,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { threadErrorText, type ThreadSyncError } from "@t3tools/client-runtime/state/threads";
import { observeResize } from "~/lib/observeResize";
import { threadSyncLabel, type ThreadSyncPhase } from "../../threadSync";
import {
  ComposerBanner,
  composerBannerDetailClassName,
  composerBannerTitleClassName,
} from "./ComposerBanner";
import { useGT, useMessages } from "gt-react";

const FADE_IN =
  "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none";

interface ThreadNowDisclosureState {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly panelId: string;
}

const ThreadNowDisclosureContext = createContext<ThreadNowDisclosureState | null>(null);

export function useThreadNowDisclosure(): ThreadNowDisclosureState {
  const ctx = use(ThreadNowDisclosureContext);
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const fallbackPanelId = useId();
  return ctx ?? { open: fallbackOpen, setOpen: setFallbackOpen, panelId: fallbackPanelId };
}

/** A line of thread state above the composer. */
export interface ThreadNowItem {
  readonly id: string;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly details?: ReactNode;
  /** A row under the line, such as an ask's options. */
  readonly children?: ReactNode;
}

/** One line of thread state above the composer: icon, title, detail, then actions. */
function ThreadNowLine({
  item,
  announce = false,
}: {
  readonly item: ThreadNowItem;
  /** Announces the line when it appears; only for something that needs the user. */
  readonly announce?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const textRef = useRef<HTMLSpanElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only layout knows whether the text fits, and new text can overflow without a resize; actions that only repeat the text show when it does not fit
  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return;
    const measure = () =>
      text
        .closest("[data-thread-now-line]")
        ?.toggleAttribute("data-text-cut-off", text.scrollWidth > text.clientWidth);
    measure();
    return observeResize(text, measure);
  });
  return (
    <ThreadNowDisclosureContext value={{ open, setOpen, panelId }}>
      <ComposerBanner.Root className={FADE_IN} data-thread-now-line="true">
        <ComposerBanner.Row>
          <ComposerBanner.Icon>{item.icon}</ComposerBanner.Icon>
          {/* Actions stay outside the alert: their timer would be announced every second. */}
          <ComposerBanner.Content role={announce ? "alert" : undefined}>
            <span ref={textRef} dir="auto" className={composerBannerTitleClassName}>
              {item.title}
            </span>
            {item.description ? (
              <span dir="auto" className={composerBannerDetailClassName}>
                {item.description}
              </span>
            ) : null}
          </ComposerBanner.Content>
          {item.actions ? (
            <ComposerBanner.Actions className="text-dim-foreground tabular-nums">
              {item.actions}
            </ComposerBanner.Actions>
          ) : null}
        </ComposerBanner.Row>
        {item.details}
        {item.children ? <ComposerBanner.Children>{item.children}</ComposerBanner.Children> : null}
      </ComposerBanner.Root>
    </ThreadNowDisclosureContext>
  );
}

function ThreadSyncLine({
  phase,
  loadError,
}: {
  readonly phase: ThreadSyncPhase;
  /** Why the thread has no messages to show; null once any have loaded. */
  readonly loadError: ThreadSyncError | null;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <ComposerBanner.Root
      className={FADE_IN}
      role={phase === "failed" ? "alert" : "status"}
      data-composer-sync-status={phase}
    >
      <ComposerBanner.Row>
        <ComposerBanner.Icon>
          {phase === "failed" ? <CircleAlertIcon /> : <RefreshCwIcon />}
        </ComposerBanner.Icon>
        <ComposerBanner.Content>
          {loadError === null ? (
            <span className={composerBannerTitleClassName}>{threadSyncLabel(phase, m)}</span>
          ) : (
            <span dir="auto" className="min-w-0 wrap-break-word">
              <span className={composerBannerTitleClassName}>
                {gt`Could not load conversation`}
              </span>{" "}
              <span className="ms-0.5 text-muted-foreground">{threadErrorText(loadError, m)}</span>
            </span>
          )}
        </ComposerBanner.Content>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

/**
 * What the thread is doing now, above the composer: what needs you, background work, the sync
 * status while messages load, then the goal.
 */
export function ThreadNow({
  attention,
  work,
  syncPhase,
  loadError = null,
  goal,
}: {
  /** Something that needs you elsewhere, such as a subagent's question. */
  readonly attention: ThreadNowItem | null;
  readonly work: ThreadNowItem | null;
  readonly syncPhase?: ThreadSyncPhase | null;
  /** Why the thread has no messages to show; null once any have loaded. */
  readonly loadError?: ThreadSyncError | null;
  readonly goal: ThreadNowItem | null;
}): ReactNode {
  return (
    <>
      {attention ? <ThreadNowLine item={attention} announce /> : null}
      {work ? <ThreadNowLine item={work} /> : null}
      {syncPhase ? <ThreadSyncLine phase={syncPhase} loadError={loadError} /> : null}
      {goal ? <ThreadNowLine item={goal} /> : null}
    </>
  );
}
