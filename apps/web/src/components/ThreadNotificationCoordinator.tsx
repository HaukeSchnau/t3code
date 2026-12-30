import { getMessages, msg, mSource, part, plural } from "gt-react";
import {
  keepHours,
  nightSummary,
  summaryCovers,
  toldSummary,
  type WaitingNeed,
} from "@t3tools/shared/nightSummary";
import { machineTimeZone } from "@t3tools/shared/quietHours";
import type { NightRecord } from "@t3tools/contracts/quietHours";
import type { MessageResolver } from "../i18n/messages";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopThreadNotification,
  DesktopThreadNotificationTarget,
} from "@t3tools/contracts/ipc";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";
import {
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "../hooks/useSettings";
import { resolveThreadOpenRoute } from "../lib/sideChatPane";
import { isWindowsPlatform, randomUUID } from "../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { environmentSummaries, environmentUnreachableAtom } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import {
  activeNotificationMode,
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  setNotificationBadge,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import {
  claimedNeedsYouSubject,
  claimNeedsYouSubject,
  cursorToKeep,
  NEEDS_YOU_CLAIMS_LOCK,
  needsYouSource,
  newSubjects,
  presentationChannel,
  readNeedsYouCursor,
  readNight,
  shellAlerts,
  WEB_ALERT_FRESH_MS,
  writeNeedsYouCursor,
  writeNight,
  type NeedsYouSource,
  type PresentationChannel,
  type ShellAlertsSeen,
} from "./ThreadNotificationCoordinator.logic";
import { isThreadPoppedOut, isThreadPopoutFocused, revealThreadPopout } from "../threadPopoutStore";
import { toastManager } from "./ui/toast";
import { hasUnseenPermissionDenial } from "@t3tools/client-runtime/state/thread-settled";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  threadNeedKindLabel,
  threadsNeedingYou,
  threadWaitingNeeds,
} from "@t3tools/client-runtime/state/thread-inbox";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { NeedsYouSubject } from "@t3tools/contracts/needsYou";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScope,
} from "../sidebarProjectGrouping";
import { useUiStateStore } from "../uiStateStore";
import { environmentProjects } from "../state/projects";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { needsYouSubjectsAtom } from "../state/needsYou";
import { resolveSidebarThreadStatus } from "./Sidebar.logic";
import { selectVisibleLayoutTabs } from "../layout/layoutModel";
import { useLayoutStore } from "../layout/layoutStore";
import { followLayoutCompanions } from "../layout/openRules";

/** Threads in Needs you across every environment, which the tab title and badges show. */
export const needsYouCountAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-needs-you-count"),
);

const SUBJECTS_INPUT = { keepsQuietHours: true };
/**
 * The summary's place among notifications and toasts: it covers every environment. The desktop app
 * takes only 16 hex digits.
 */
const SUMMARY_TAG = "0000000000d16e57";
const needsYouTitle = (count: number) =>
  msg`${plural({ count }, { one: part`${{ count }} thread needs you`, other: part`${{ count }} threads need you` })}`;
const moreWaits = (count: number) =>
  msg({
    context: "last line of a notification that lists questions and approvals",
  })`and ${{ count }} more`;

/** Runs `claim` while this tab alone holds the claims, so two tabs never claim the same subject. */
function withClaimsLock(claim: () => Promise<void>): void {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks === undefined) {
    void claim();
    return;
  }
  void locks.request(NEEDS_YOU_CLAIMS_LOCK, () => claim()).catch(() => undefined);
}

/** Browser storage for claims and cursors, or null where it is blocked. */
function needsYouStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

type ToastId = ReturnType<typeof toastManager.add>;
/** A shown notification; on Windows desktop it lives in the main process and has no events here. */
type PendingNotification = Pick<Notification, "close"> &
  Partial<Pick<Notification, "addEventListener">> & { nativeId?: string };
type ThreadNotification = Omit<DesktopThreadNotification, "id"> & {
  readonly subjectId: string | null;
  readonly several: boolean;
};

/**
 * Presents what each connected environment alerts about (its needs-you subjects) as sounds,
 * in-app toasts and system notifications, once per browser, and keeps the tab title, favicon and
 * dock badge at the number of threads that need the user.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pending = new Map<
    string,
    {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      /** What the thread's notification is about now; null when a reload lost it. */
      subjectId: string | null;
      /** It names several threads, so what happens to one of them does not close it. */
      several: boolean;
      notification: PendingNotification;
      /** Read past this, a finished turn's native notification closes; null for what needs the user. */
      visitedAtMs: number | null;
      /** The window gained focus since it was shown; set only where focus leaves it on screen. */
      focusedSince: boolean;
    }
  >();
  const macDesktop = window.desktopBridge?.getClientPlatform() === "darwin";
  const watched = new Map<
    EnvironmentId,
    { readonly unsubscribe: () => void; readonly retry: () => void }
  >();
  const windowsDesktop = window.desktopBridge?.getClientPlatform() === "win32";
  const nativeNotifications = windowsDesktop
    ? window.desktopBridge?.threadNotifications
    : undefined;
  let notificationSequence = 0;
  let excludedEnvironmentIds: ReadonlySet<EnvironmentId> = new Set();
  let scopedProjectKeys: ReadonlySet<string> | null = null;
  const inSidebarScope = (
    environmentId: EnvironmentId,
    thread: Pick<EnvironmentThreadShell, "projectId">,
  ) =>
    !excludedEnvironmentIds.has(environmentId) &&
    (scopedProjectKeys === null || scopedProjectKeys.has(`${environmentId}:${thread.projectId}`));
  const shellThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const shell = registry.get(environmentShell.stateValueAtom(environmentId));
    return Option.isSome(shell.snapshot)
      ? shell.snapshot.value.threads.find((thread) => thread.id === threadId)
      : undefined;
  };
  const shellIsLive = (environmentId: EnvironmentId) => {
    const shell = registry.get(environmentShell.stateValueAtom(environmentId));
    return shell.status === "live" && Option.isSome(shell.snapshot);
  };
  /**
   * Calls back on shell events that can change the threads. Cursor and project events keep the
   * live thread list; a disconnect clears the comparison, so a reconnect calls back again.
   */
  const subscribeShellThreads = (
    environmentId: EnvironmentId,
    onChange: () => void,
    options?: { readonly immediate?: boolean },
  ) => {
    let last: ReadonlyArray<unknown> | null = null;
    return registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        const live =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (live !== null && live === last) return;
        last = live;
        onChange();
      },
      options,
    );
  };
  const forgetNotification = (tag: string, notification: PendingNotification) => {
    if (pending.get(tag)?.notification === notification) pending.delete(tag);
  };

  // Toasts by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<
    string,
    Array<{ readonly id: ToastId; readonly tag: string; readonly subjectId: string }>
  >();
  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((toast) => toast.id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };
  const closeToasts = (shouldClose: (key: string) => boolean) => {
    for (const [key, toasts] of openToasts) {
      if (!shouldClose(key)) continue;
      for (const toast of toasts) toastManager.close(toast.id);
      openToasts.delete(key);
    }
  };
  const closeMatchingNotifications = (shouldClose: (key: string) => boolean) => {
    closeToasts((key) => key !== SUMMARY_TAG && shouldClose(key));
    for (const [tag, entry] of pending) {
      if (entry.several || !shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
    }
  };
  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
      draftId?: string;
    };
  /** The tabs the panes show, while a chat is open. */
  const onScreenTabs = () => {
    const active = activeThread();
    if (active.threadId === undefined && active.draftId === undefined) return [];
    const { layout, scrolledOffTabIds } = useLayoutStore.getState();
    return selectVisibleLayoutTabs(layout).filter((tab) => !scrolledOffTabIds.has(tab.id));
  };
  /** A pane shows the thread, also one the route does not name. */
  const threadShown = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const active = activeThread();
    if (active.environmentId === environmentId && active.threadId === threadId) return true;
    return onScreenTabs().some(
      ({ content }) =>
        content.kind === "chat" &&
        content.target.kind === "server" &&
        content.target.threadRef.environmentId === environmentId &&
        content.target.threadRef.threadId === threadId,
    );
  };
  /** The side chats and subagents whose tab a pane shows. */
  const onScreenPanelThreads = () =>
    onScreenTabs().flatMap(({ content }) => {
      if (content.kind !== "surface" || isThreadPoppedOut(content.threadRef)) return [];
      const { byThreadKey } = useRightPanelStore.getState();
      const surface = selectThreadRightPanelState(byThreadKey, content.threadRef).surfaces.find(
        ({ id }) => id === content.surfaceId,
      );
      return surface?.kind === "thread"
        ? [{ environmentId: content.threadRef.environmentId, threadId: surface.threadId }]
        : [];
    });
  /** Whether the main window shows the thread: in a chat pane, or a side chat in its own tab. */
  const isOnScreen = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) =>
    threadShown(environmentId, thread.id) ||
    (thread.lineage.sideChat === true &&
      onScreenPanelThreads().some(
        (shown) => shown.environmentId === environmentId && shown.threadId === thread.id,
      ));
  const trackNotification = (
    {
      tag,
      environmentId,
      threadId,
      visitedAtMs,
      subjectId,
      several,
    }: Pick<
      ThreadNotification,
      "tag" | "environmentId" | "threadId" | "visitedAtMs" | "several"
    > & {
      readonly subjectId: string | null;
    },
    notification: PendingNotification,
  ) => {
    pending.get(tag)?.notification.close();
    pending.set(tag, {
      environmentId,
      threadId,
      subjectId,
      several,
      notification,
      visitedAtMs,
      focusedSince: false,
    });
    if (macDesktop) {
      notification.addEventListener?.("close", () => forgetNotification(tag, notification));
    }
  };
  const closeThreadNotifications = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
    for (const [tag, entry] of pending) {
      if (!entry.focusedSince || entry.several || threadKey(entry) !== opened) continue;
      entry.notification.close();
      pending.delete(tag);
    }
  };
  let shownPanelThreadKeys: ReadonlySet<string> = new Set();
  /** Closes the notifications of each side chat or subagent whose tab just came on screen. */
  const closePanelThreadNotifications = () => {
    const shown = onScreenPanelThreads();
    const previous = shownPanelThreadKeys;
    shownPanelThreadKeys = new Set(shown.map(threadKey));
    for (const ref of shown) {
      if (!previous.has(threadKey(ref))) closeThreadNotifications(ref.environmentId, ref.threadId);
    }
  };
  const closeOpenedThreadNotifications = () => {
    const { environmentId, threadId } = activeThread();
    closePanelThreadNotifications();
    if (environmentId === undefined || threadId === undefined) return;
    closeThreadNotifications(environmentId, threadId);
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => {
      if (hidden.has(key)) return true;
      const ref = parseThreadKey(key);
      if (excludedEnvironmentIds.has(ref.environmentId)) return true;
      // Restored Windows notifications can precede both discovery and the first live snapshot.
      if (
        nativeNotifications &&
        (!watched.has(ref.environmentId) || !shellIsLive(ref.environmentId))
      ) {
        return false;
      }
      const thread =
        scopedProjectKeys === null ? undefined : shellThread(ref.environmentId, ref.threadId);
      return (
        (live !== null && !live.has(key)) ||
        (scopedProjectKeys !== null && (!thread || !inSidebarScope(ref.environmentId, thread)))
      );
    };
    closeMatchingNotifications(shouldClose);
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
  };
  // macOS can focus T3 before Notification Center finishes delivery. Withdrawing then
  // leaves an empty banner with no click target. Let the user open or dismiss it.
  const clearOnFocus = macDesktop
    ? () => {
        for (const entry of pending.values()) entry.focusedSince = true;
      }
    : clearPending;
  /** A resolved subject takes the notification and toast with it that still show it. */
  const closeResolved = (tag: string, subjectId: string) => {
    for (const toasts of openToasts.values()) {
      for (const toast of toasts) {
        if (toast.tag === tag && toast.subjectId === subjectId) toastManager.close(toast.id);
      }
    }
    const shown = pending.get(tag);
    if (shown && (shown.subjectId === null || shown.subjectId === subjectId)) {
      shown.notification.close();
      pending.delete(tag);
    }
  };

  const openTarget = (
    { environmentId, threadId, sideChatParentId }: Omit<DesktopThreadNotificationTarget, "id">,
    several: boolean,
    revealWindow?: () => void,
  ) => {
    const threadRef = scopeThreadRef(environmentId, threadId);
    if (!several && revealThreadPopout(threadRef)) return;
    revealWindow?.();
    if (several) {
      void router.navigate({ to: "/triage", search: { all: true } });
      return;
    }
    followLayoutCompanions(() =>
      useLayoutStore.getState().focusChat({ kind: "server", threadRef }),
    );
    // A notification can launch the app before this environment connects.
    const thread =
      shellThread(environmentId, threadId) ??
      (sideChatParentId ? { lineage: { sideChat: true, parentThreadId: sideChatParentId } } : null);
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: resolveThreadOpenRoute(threadRef, thread, false),
    });
  };
  const openNotification = (
    target: Omit<DesktopThreadNotificationTarget, "id">,
    several: boolean,
    focusBrowser: boolean,
  ) =>
    openTarget(target, several, () => {
      if (focusBrowser) window.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
    });
  /** False when the browser rejected it. */
  const presentBrowserNotification = (input: ThreadNotification): boolean => {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
    const { tag } = input;
    try {
      const notification = new Notification(input.title, {
        body: input.body,
        // Windows closes a toast that reuses a tag as soon as it shows, so its click never fires.
        // On macOS, closing the previous banner would withdraw a replacement with the same native ID.
        tag:
          isWindowsPlatform(navigator.platform) || macDesktop
            ? `${tag}-${(notificationSequence += 1)}`
            : tag,
        silent: true,
        // Electron on Windows drops clicks after a toast moves into Notification Center.
        requireInteraction: input.completion && windowsDesktop,
      });
      trackNotification(input, notification);
      notification.addEventListener("click", () => {
        notification.close();
        forgetNotification(tag, notification);
        openNotification(input, input.several, true);
      });
      return true;
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
      return false;
    }
  };
  const fallback = (input: DesktopThreadNotification) => {
    const current = pending.get(input.tag);
    if (current?.notification.nativeId !== input.id) return;
    const { subjectId, several } = current;
    presentBrowserNotification({ ...input, subjectId, several });
    forgetNotification(input.tag, current.notification);
  };
  const nativeHandle = (nativeId: string) => ({
    nativeId,
    close: () => {
      void nativeNotifications?.close(nativeId).catch(() => undefined);
    },
  });
  /** Closes the environment's native notifications whose thread went away while none could tell. */
  const reconcileNativeNotifications = (environmentId: EnvironmentId) => {
    if (!nativeNotifications || !shellIsLive(environmentId)) return;
    for (const [tag, item] of pending) {
      if (!item.notification.nativeId || item.several || item.environmentId !== environmentId) {
        continue;
      }
      const thread = shellThread(environmentId, item.threadId);
      if (
        thread &&
        !thread.archivedAt &&
        inSidebarScope(environmentId, thread) &&
        (item.visitedAtMs === null ||
          (thread.lastVisitedAt?.epochMilliseconds ?? -Infinity) <= item.visitedAtMs)
      ) {
        continue;
      }
      item.notification.close();
      forgetNotification(tag, item.notification);
    }
  };
  const stopNativeEvents = nativeNotifications?.onEvent((event) => {
    if (event.type === "failed") return fallback(event.notification);
    if (event.type === "restore") {
      const hydrated = isClientSettingsHydrated();
      const disabled = hydrated && !hasDesktopNotifications(getClientSettings().notificationMode);
      for (const input of event.notifications) {
        if (pending.has(input.tag)) continue;
        const notification = nativeHandle(input.id);
        if (disabled) {
          notification.close();
          continue;
        }
        trackNotification(
          { ...input, subjectId: null, several: input.tag === SUMMARY_TAG },
          notification,
        );
      }
      if (!hydrated) return;
      pruneRemovedEnvironments();
      for (const environmentId of watched.keys()) reconcileNativeNotifications(environmentId);
      closeHiddenPending();
      return;
    }
    let named = false;
    for (const [tag, { notification, several }] of pending) {
      if (notification.nativeId !== event.target.id) continue;
      named = several;
      forgetNotification(tag, notification);
    }
    openNotification(event.target, named, false);
  });

  /** A run that ended on blocked tool calls alerts like a finished one, but asks for the user. */
  const endedBlocked = (subject: NeedsYouSubject, thread: EnvironmentThreadShell) =>
    subject.id === `run:${thread.latestRun?.runId}` && hasUnseenPermissionDenial(thread);
  const isFinishedTurn = (subject: NeedsYouSubject, thread: EnvironmentThreadShell) =>
    subject.source === "run" && subject.kind === "completed" && !endedBlocked(subject, thread);

  /** `covered`: the summary after a night speaks for it, so only a toast shows it. */
  const tabState = (finishedTurn: boolean, covered = false) => {
    const settings = getClientSettings();
    const { inAppNotificationsEnabled, notificationsOnlyWhenNeeded } = settings;
    // Only when needed quiets sounds and system notifications for finished turns; toasts are their own setting.
    const mode =
      covered ||
      (finishedTurn && !resolveThreadAlertKinds(notificationsOnlyWhenNeeded).notifyOnCompletion)
        ? "off"
        : activeNotificationMode(settings);
    return {
      system:
        hasDesktopNotifications(mode) &&
        (nativeNotifications !== undefined ||
          (typeof Notification !== "undefined" && Notification.permission === "granted")),
      sound: hasNotificationSound(mode),
      focused: document.visibilityState === "visible" && document.hasFocus(),
      toasts: inAppNotificationsEnabled,
    };
  };

  /** A thread has one notification, which changes as more happens in it. */
  const subjectTag = (environmentId: EnvironmentId, subject: NeedsYouSubject) =>
    subject.source === "digest"
      ? SUMMARY_TAG
      : threadNotificationTag(environmentId, subject.threadId);

  /**
   * The thread a subject is about as this tab shows it, null when it should not present, or
   * "waiting" while this tab's shell does not show it: the thread is not loaded, or an ask is not
   * open in it, until it opens or the stream resolves it.
   */
  const presentableThread = (environmentId: EnvironmentId, subject: NeedsYouSubject) => {
    const raw = shellThread(environmentId, subject.threadId);
    if (raw === undefined) return "waiting" as const;
    const subagentRequest =
      registry
        .get(environmentThreadShells.pendingSubagentRequestsAtom(environmentId))
        .get(raw.id) ?? null;
    const thread = presentThreadShell(environmentId, raw, subagentRequest);
    const key = threadKey({ environmentId, threadId: thread.id });
    // As on the server: a failure after the snooze began wakes the thread for its own alert,
    // also once a later run, such as a queued wake, is the latest.
    const failureWoke =
      subject.source === "run" &&
      subject.kind === "failed" &&
      (thread.snoozedAt === null || Date.parse(subject.at) > Date.parse(thread.snoozedAt));
    if (
      thread.archivedAt !== null ||
      registry.get(environmentThreadShells.hiddenThreadKeysAtom).has(key) ||
      !inSidebarScope(environmentId, thread) ||
      (!failureWoke && effectiveSnoozed(thread, { now: new Date().toISOString() }))
    ) {
      return null;
    }
    // The shell can show an answer before the stream resolves the ask.
    const askId = subject.id.startsWith("remind:") ? subject.id.slice(7) : subject.id;
    if (askId.startsWith("ask:") && !thread.openAsks?.some((ask) => `ask:${ask.id}` === askId)) {
      return "waiting" as const;
    }
    let status = resolveSidebarThreadStatus(thread);
    if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
    return { thread, status };
  };

  /**
   * Presents the subject through the channel; false when the browser rejected it. A summary says
   * how many threads it names.
   */
  const present = (
    environmentId: EnvironmentId,
    subject: NeedsYouSubject,
    target: {
      readonly thread: EnvironmentThreadShell;
      readonly status: ReturnType<typeof resolveSidebarThreadStatus>;
    },
    channel: PresentationChannel,
    quiet: boolean,
    m: MessageResolver,
    named = 1,
  ): boolean => {
    const { thread, status } = target;
    const completion = isFinishedTurn(subject, thread);
    const blocked = endedBlocked(subject, thread);
    const title =
      subject.source === "digest"
        ? m(needsYouTitle(named))
        : subject.source === "reminder"
          ? m(msg("Still waiting for you"))
          : completion
            ? m(msg("Thread completed"))
            : subject.source === "run" && !blocked
              ? status === "limited"
                ? m(msg("Usage limit reached"))
                : m(msg("Thread failed"))
              : subject.source === "guest"
                ? m(msg("Guest request"))
                : subject.kind === "approval"
                  ? m(msg("Approval needed"))
                  : m(msg("Input needed"));
    const body =
      subject.source === "digest"
        ? (subject.text ?? "")
        : subject.source === "reminder"
          ? `${thread.title}: ${subject.text ?? ""}`
          : thread.title;
    const tag = subjectTag(environmentId, subject);
    const several = named > 1;
    const sideChatParentId = thread.lineage.sideChat ? thread.lineage.parentThreadId : null;
    const sound = () => {
      if (!tabState(completion).sound || quiet) return;
      void playNotificationSound(
        completion ? "completion" : "input",
        () => tabState(completion).sound,
      );
    };
    if (channel === "toast") {
      const toastKey = several ? SUMMARY_TAG : threadKey({ environmentId, threadId: thread.id });
      // Like a notification's tag, a newer toast takes the place of the one it replaces.
      for (const toast of openToasts.get(toastKey) ?? []) {
        if (toast.tag === tag) toastManager.close(toast.id);
      }
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: completion ? "success" : status === "failed" ? "error" : "warning",
        title,
        description: body,
        data: {
          hideCopyButton: true,
          leadingIcon: completion ? (
            <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
          ) : subject.kind === "approval" ? (
            <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
          ) : status === "limited" && subject.source === "run" ? (
            <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
          ) : subject.source === "run" && !blocked ? (
            <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
          ) : (
            <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
          ),
        },
        actionProps: {
          children: several ? m(msg("Needs you")) : m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            openTarget({ environmentId, threadId: thread.id, sideChatParentId }, several);
          },
        },
      });
      openToasts.set(toastKey, [
        ...(openToasts.get(toastKey) ?? []),
        { id: toastId, tag, subjectId: subject.id },
      ]);
      sound();
      return true;
    }
    if (channel !== "system") {
      sound();
      return true;
    }
    const input: ThreadNotification = {
      tag,
      environmentId,
      threadId: thread.id,
      sideChatParentId,
      title: title.slice(0, 128),
      body: body.slice(0, 1024),
      // Only a finished turn is done once read; what needs the user stays until it is answered.
      visitedAtMs: completion ? Date.parse(thread.lastVisitedAt ?? "") || 0 : null,
      completion,
      subjectId: subject.id,
      several,
    };
    if (nativeNotifications) {
      const { subjectId: _subjectId, several: _several, ...shown } = input;
      const native = { ...shown, id: randomUUID() };
      trackNotification(input, nativeHandle(native.id));
      void nativeNotifications
        .show(native)
        .then((accepted) => {
          if (!accepted) fallback(native);
        })
        .catch(() => fallback(native));
    } else if (!presentBrowserNotification(input)) {
      return false;
    }
    sound();
    return true;
  };

  /**
   * Presents subjects, each once per browser by a tab that can. One this tab cannot present now
   * waits in `deferred` for its focus or its thread, unless another tab presents it first. The
   * subjects are read under the claims lock, and `done` runs there after them.
   */
  const presentSubjects = (
    environmentId: EnvironmentId,
    subjects: () => ReadonlyArray<NeedsYouSubject>,
    watch: {
      readonly deferred: Map<string, NeedsYouSubject>;
      /** Each subject's highest version the snapshots brought while presentations are queued. */
      readonly newest: ReadonlyMap<string, number>;
    },
    done: () => void,
  ) => {
    const { deferred, newest } = watch;
    // The lock stays held while the catalog loads, so a waiting tab sees these claims.
    withClaimsLock(async () => {
      // A catalog that fails to load presents in English rather than holding the claims.
      const m = await getMessages().catch(() => mSource);
      const storage = needsYouStorage();
      const nowMs = Date.now();
      // First, since what it names needs no alert of its own.
      presentSummary(m);
      const night = keepNight();
      for (const subject of subjects()) {
        // A newer version, such as its resolution, waits behind this lock and decides it.
        if (subject.version < (newest.get(subject.id) ?? 0)) continue;
        deferred.delete(subject.id);
        if (subject.resolved) {
          closeResolved(subjectTag(environmentId, subject), subject.id);
          continue;
        }
        // One server's own count, from before the morning summary; this browser makes its own.
        if (subject.source === "digest") continue;
        // Its ask takes its place: shown with a sound where this completion was not shown.
        if (subject.superseded) continue;
        if (Date.parse(subject.publishedAt) < nowMs - WEB_ALERT_FRESH_MS) continue;
        if (claimedNeedsYouSubject(storage, environmentId, subject.id, nowMs, subject.text))
          continue;
        const target = presentableThread(environmentId, subject);
        if (target === "waiting") {
          deferred.set(subject.id, subject);
          continue;
        }
        if (target === null) continue;
        const threadRef = { environmentId, threadId: subject.threadId };
        // A thread watched in its own focused window is seen there; the main window has only a
        // placeholder for a popped-out thread.
        const popoutFocused = isThreadPopoutFocused(threadRef);
        const covered = summaryCovers(
          night,
          environmentId,
          {
            source: subject.source,
            at: Date.parse(subject.at),
            publishedAt: Date.parse(subject.publishedAt),
          },
          nowMs,
        );
        const state = tabState(isFinishedTurn(subject, target.thread), covered);
        const tab = {
          ...state,
          focused: state.focused || popoutFocused,
          scheduled: subject.source === "reminder",
          viewing:
            popoutFocused ||
            (isOnScreen(environmentId, target.thread) && !isThreadPoppedOut(threadRef)),
        };
        const channel = presentationChannel(tab);
        if (channel === null) {
          deferred.set(subject.id, subject);
          continue;
        }
        // An ask that replaces its run's completion is quiet where that completion was presented.
        const quiet =
          covered ||
          (subject.replaces !== undefined &&
            claimedNeedsYouSubject(storage, environmentId, subject.replaces, nowMs));
        // A browser can refuse a system notification it allows. A focused tab then uses its other
        // channels; a background one waits to be focused.
        const fallback =
          channel === "system" && tab.focused
            ? presentationChannel({ ...tab, system: false })
            : null;
        // Claimed only once presented, so another tab, or this one later, can present it instead.
        if (
          !present(environmentId, subject, target, channel, quiet, m) &&
          (fallback === null || !present(environmentId, subject, target, fallback, quiet, m))
        ) {
          deferred.set(subject.id, subject);
          continue;
        }
        claimNeedsYouSubject(storage, environmentId, subject.id, nowMs, subject.text);
      }
      done();
    });
  };

  /**
   * Alerts from the environment's shells, on a server built before the needs-you stream, as before
   * it: a thread starting to need the user, and a failed run. No reminders and no digest.
   */
  const watchShellAlerts = (environmentId: EnvironmentId) => {
    let seen: ShellAlertsSeen | null = null;
    let open: ReadonlySet<string> = new Set();
    const watch = {
      deferred: new Map<string, NeedsYouSubject>(),
      newest: new Map<string, number>(),
    };
    const observe = () => {
      const shell = registry.get(environmentShell.stateValueAtom(environmentId));
      if (shell.status !== "live" || Option.isNone(shell.snapshot)) return;
      const requests = registry.get(
        environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      );
      const threads = filterVisibleThreadListThreads(
        shell.snapshot.value.threads.map((raw) =>
          presentThreadShell(environmentId, raw, requests.get(raw.id) ?? null),
        ),
        { delegatedUnderParent: registry.get(environmentThreadShells.delegatedUnderParentAtom) },
      );
      const next = shellAlerts(seen, threads, new Date().toISOString());
      seen = next.seen;
      open = next.open;
      // A need that ended before this tab could present it presents nothing, also one that ends
      // while its presentation waits for the claims lock.
      for (const id of watch.deferred.keys()) if (!open.has(id)) watch.deferred.delete(id);
      const waiting = [...watch.deferred.values()];
      if (next.alerts.length === 0 && waiting.length === 0) return;
      presentSubjects(
        environmentId,
        () => [...next.alerts, ...waiting].filter((subject) => open.has(subject.id)),
        watch,
        () => {},
      );
    };
    const unsubscribe = [
      // Requests are subscribed separately, so a change there still gets observed.
      subscribeShellThreads(environmentId, observe, { immediate: true }),
      registry.subscribe(
        environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
        observe,
      ),
    ];
    return {
      unsubscribe: () => {
        for (const stop of unsubscribe) stop();
      },
      retry: observe,
    };
  };

  const watchEnvironment = (environmentId: EnvironmentId) => {
    // The newest version the snapshots brought; their subjects may still wait for the claims lock.
    let cursor = readNeedsYouCursor(needsYouStorage(), environmentId);
    // Moved under the claims lock once every subject through it was presented, passed over, or
    // put in `deferred`.
    let accounted = cursor;
    // A later snapshot can leave out a subject, such as an ask that opened again after its
    // resolution, while a presentation of its older version still waits for the claims lock.
    const newest = new Map<string, number>();
    let queued = 0;
    const deferred = new Map<string, NeedsYouSubject>();
    const watch = { deferred, newest };
    // Under the claims lock. A reload starts before what still waits here.
    const saveCursor = (through: number | null) => {
      if (through !== null) accounted = Math.max(accounted ?? through, through);
      if (accounted !== null) {
        writeNeedsYouCursor(
          needsYouStorage(),
          environmentId,
          cursorToKeep(accounted, deferred.values()),
        );
      }
    };
    const queuePresentation = (
      subjects: () => ReadonlyArray<NeedsYouSubject>,
      through: number | null,
    ) => {
      queued += 1;
      presentSubjects(environmentId, subjects, watch, () => {
        saveCursor(through);
        queued -= 1;
        // Nothing queued compares against these now, and a deferred subject is its newest version.
        if (queued === 0) newest.clear();
      });
    };
    const retry = () => {
      if (deferred.size > 0) queuePresentation(() => [...deferred.values()], null);
    };
    // Presenting reads the environment's threads, so they stay loaded while it is watched.
    const unmountShell = registry.mount(environmentShell.stateValueAtom(environmentId));
    // A subject can arrive before its thread does.
    const unsubscribeShell = subscribeShellThreads(
      environmentId,
      () => {
        reconcileNativeNotifications(environmentId);
        retry();
      },
      { immediate: true },
    );
    let source: NeedsYouSource | null = null;
    let shellAlertsWatch: ReturnType<typeof watchShellAlerts> | null = null;
    const unsubscribeSubjects = registry.subscribe(
      needsYouSubjectsAtom({ environmentId, input: SUBJECTS_INPUT }),
      (result) => {
        source = needsYouSource(source, result);
        if (source === "shells") shellAlertsWatch ??= watchShellAlerts(environmentId);
        if (source !== "stream" || !AsyncResult.isSuccess(result)) return;
        const listed = new Set<string>();
        for (const { id, version } of result.value.subjects) {
          listed.add(id);
          newest.set(id, Math.max(newest.get(id) ?? 0, version));
        }
        // A waiting subject the server stopped listing presents nothing, such as an ask answered
        // and cancelled in one go, which the server dropped.
        for (const id of deferred.keys()) if (!listed.has(id)) deferred.delete(id);
        const next = newSubjects(result.value.subjects, cursor);
        cursor = next.cursor;
        queuePresentation(() => next.subjects, next.cursor);
      },
      { immediate: true },
    );
    return {
      unsubscribe: () => {
        unsubscribeSubjects();
        shellAlertsWatch?.unsubscribe();
        unsubscribeShell();
        unmountShell();
      },
      retry: () => {
        retry();
        shellAlertsWatch?.retry();
      },
    };
  };
  const retryDeferred = () => {
    summarize();
    for (const { retry } of watched.values()) retry();
  };
  window.addEventListener("focus", retryDeferred);
  document.addEventListener("visibilitychange", retryDeferred);

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!enabled) closeToasts(() => true);
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);
    for (const [environmentId, { unsubscribe }] of watched) {
      if (activeIds.has(environmentId)) continue;
      unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeMatchingNotifications((key) => {
      const { environmentId } = parseThreadKey(key);
      if (activeIds.has(environmentId)) return false;
      return (
        !nativeNotifications ||
        watched.has(environmentId) ||
        registry.get(environmentUnreachableAtom(environmentId))
      );
    });
  };

  // Listeners that only exist for some notification modes, rebuilt when the mode changes.
  let appliedMode: ClientSettings["notificationMode"] | null = null;
  let stopModeListeners = () => {};
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    if (nextMode === appliedMode) return;
    stopModeListeners();
    // At startup a mode with notifications on keeps the ones the desktop app restored.
    if (appliedMode !== null || !hasDesktopNotifications(nextMode)) clearPending();
    appliedMode = nextMode;
    const stops: Array<() => void> = [];
    if (hasDesktopNotifications(nextMode)) {
      window.addEventListener("focus", clearOnFocus);
      stops.push(() => {
        window.removeEventListener("focus", clearOnFocus);
        clearPending();
      });
    }
    if (hasNotificationSound(nextMode)) {
      // Electron's default autoplay policy needs no gesture, unlike browsers.
      if (window.desktopBridge) unlockNotificationAudio();
      document.addEventListener("pointerdown", unlockNotificationAudio);
      document.addEventListener("keydown", unlockNotificationAudio);
      stops.push(() => {
        document.removeEventListener("pointerdown", unlockNotificationAudio);
        document.removeEventListener("keydown", unlockNotificationAudio);
      });
    }
    stopModeListeners = () => {
      for (const stop of stops) stop();
    };
  };

  const threadsThatNeedYou = () =>
    threadsNeedingYou(
      filterVisibleThreadListThreads(registry.get(environmentThreadShells.quietThreadShellsAtom), {
        delegatedUnderParent: registry.get(environmentThreadShells.delegatedUnderParentAtom),
      }),
      { now: new Date().toISOString() },
    );
  // The night this tab could not save, such as where storage is blocked or full.
  let unsavedNight: NightRecord | undefined;
  const saveNight = (night: NightRecord) => {
    unsavedNight = writeNight(needsYouStorage(), night) ? undefined : night;
  };
  /** This browser's night under the hours and time zone it has now. Runs under the claims lock. */
  const keepNight = (): NightRecord => {
    const before = unsavedNight ?? readNight(needsYouStorage());
    const hours = { enabled: getClientSettings().quietHours, timeZone: machineTimeZone() };
    const night = keepHours(before, hours, Date.now());
    if (night !== before || unsavedNight !== undefined) saveNight(night);
    return night;
  };
  /** What a listed thread waits on, a subagent's request on it included. */
  const needsOf = (
    thread: EnvironmentThreadShell,
    nowMs: number,
    m: MessageResolver,
  ): ReadonlyArray<WaitingNeed> => {
    const own = threadWaitingNeeds(thread, nowMs, m);
    if (thread.pendingSubagentRequest == null) return own;
    const shell = registry.get(environmentShell.stateValueAtom(thread.environmentId));
    const threads = Option.isSome(shell.snapshot) ? shell.snapshot.value.threads : [];
    const text = threadNeedKindLabel({ kind: "subagent", text: null, since: null }, m);
    const requests = threads.flatMap(({ id, lineage, pendingRuntimeRequest: request }) =>
      id !== thread.id && lineage.rootThreadId === thread.source.lineage.rootThreadId && request
        ? [{ since: request.createdAt.epochMilliseconds, text }]
        : [],
    );
    // One that waits on another server's thread.
    return requests.length === 0
      ? [...own, { since: Date.parse(thread.updatedAt), text }]
      : [...own, ...requests];
  };
  /**
   * Once a night ended, one notification says what still waits in every environment that answers. It
   * stays owed until a tab showed it, and changes when a server with a need from the night connects
   * later. Runs under the claims lock.
   */
  const presentSummary = (m: MessageResolver) => {
    const night = keepNight();
    const nowMs = Date.now();
    // Right after a machine wakes, a list is last night's until its server answers.
    const live = threadsThatNeedYou().filter(
      ({ environmentId }) =>
        !excludedEnvironmentIds.has(environmentId) &&
        registry.get(environmentShell.stateValueAtom(environmentId)).status === "live",
    );
    const summary = nightSummary(
      night,
      live.map((thread) => ({
        environmentId: thread.environmentId,
        title: thread.title,
        needs: needsOf(thread, nowMs, m),
        thread,
      })),
      nowMs,
    );
    if (summary === null) return;
    const tab = { ...tabState(false), scheduled: true, viewing: false };
    const channel = presentationChannel(tab);
    if (channel === null) return;
    updateNeedsYou();
    const [{ thread }] = summary.threads;
    const now = new Date(nowMs).toISOString();
    const subject: NeedsYouSubject = {
      id: "digest",
      version: 0,
      source: "digest",
      kind: "digest",
      threadId: thread.id,
      at: now,
      publishedAt: now,
      text: [...summary.lines, ...(summary.more === 0 ? [] : [m(moreWaits(summary.more))])].join(
        "\n",
      ),
      resolved: false,
      superseded: false,
    };
    const target = { thread, status: resolveSidebarThreadStatus(thread) };
    const show = (through: PresentationChannel) =>
      present(thread.environmentId, subject, target, through, false, m, summary.threads.length);
    // A browser can refuse a system notification it allows; a focused tab has other channels.
    const fallback =
      channel === "system" && tab.focused ? presentationChannel({ ...tab, system: false }) : null;
    if (show(channel) || (fallback !== null && show(fallback))) {
      saveNight(toldSummary(night, summary, nowMs));
    }
  };
  const summarize = () =>
    withClaimsLock(async () => presentSummary(await getMessages().catch(() => mSource)));

  // The count is state, not unread notifications: it stays until the threads are answered.
  let shownCount: number | null = null;
  const updateNeedsYou = () => {
    const count = threadsThatNeedYou().length;
    if (count === shownCount) return;
    shownCount = count;
    registry.set(needsYouCountAtom, count);
    setNotificationBadge(count);
  };
  const unsubscribeNeedsYou = [
    registry.subscribe(environmentThreadShells.quietThreadShellsAtom, updateNeedsYou, {
      immediate: true,
    }),
    registry.subscribe(environmentThreadShells.delegatedUnderParentAtom, updateNeedsYou),
  ];
  // Snoozes and quiet hours end without a shell change.
  const countInterval = setInterval(() => {
    updateNeedsYou();
    summarize();
  }, 60_000);

  const syncSidebarScope = () => {
    const { sidebarExcludedEnvironmentIds, sidebarProjectScopeKeys } = useUiStateStore.getState();
    excludedEnvironmentIds = new Set(sidebarExcludedEnvironmentIds);
    const settings = selectProjectGroupingSettings(getClientSettings());
    const groups = buildSidebarProjectSnapshots(
      {
        projects: registry.get(environmentProjects.projectsAtom),
        settings,
        excludedEnvironmentIds,
        groupScratchProjects: true,
        primaryEnvironmentId: registry.get(primaryEnvironmentIdAtom),
        resolveEnvironmentLabel: () => null,
      },
      mSource,
    );
    const scope = resolveSidebarProjectScope({
      groups,
      keys: sidebarProjectScopeKeys,
      settings,
    });
    scopedProjectKeys = scope.projectGroups.length === 0 ? null : scope.scopedProjectKeys;
    closeHiddenPending();
  };
  const unsubscribeSidebarScope = useUiStateStore.subscribe((state, previous) => {
    if (
      state.sidebarProjectScopeKeys !== previous.sidebarProjectScopeKeys ||
      state.sidebarExcludedEnvironmentIds !== previous.sidebarExcludedEnvironmentIds
    ) {
      syncSidebarScope();
    }
  });
  const unsubscribeProjects = [
    registry.subscribe(environmentProjects.projectsAtom, syncSidebarScope),
    registry.subscribe(primaryEnvironmentIdAtom, syncSidebarScope),
  ];
  const onSettings = () => {
    // A failed read leaves the default mode off. Only saved settings can withdraw retained toasts.
    if (nativeNotifications && !isClientSettingsHydrated()) return;
    syncSidebarScope();
    applyMode();
    if (nativeNotifications && pending.size > 0) pruneRemovedEnvironments();
    syncEnvironments();
    // Hours that changed can end the night, and a new browser starts to keep them.
    summarize();
  };
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeHydration = nativeNotifications && subscribeClientSettingsHydration(onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadNotifications);
  const unsubscribePanel = useRightPanelStore.subscribe((state, previous) => {
    if (state.byThreadKey !== previous.byThreadKey) closePanelThreadNotifications();
  });
  const unsubscribeLayout = useLayoutStore.subscribe((state, previous) => {
    if (
      state.layout !== previous.layout ||
      state.scrolledOffTabIds !== previous.scrolledOffTabIds
    ) {
      closePanelThreadNotifications();
    }
  });
  onSettings();

  void nativeNotifications?.setReady(true).catch(() => undefined);
  return () => {
    unsubscribeHydration?.();
    stopNativeEvents?.();
    void nativeNotifications?.setReady(false).catch(() => undefined);
    unsubscribeSettings();
    unsubscribeSidebarScope();
    for (const unsubscribe of unsubscribeProjects) unsubscribe();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    unsubscribePanel();
    unsubscribeLayout();
    for (const unsubscribe of unsubscribeNeedsYou) unsubscribe();
    clearInterval(countInterval);
    window.removeEventListener("focus", retryDeferred);
    document.removeEventListener("visibilitychange", retryDeferred);
    for (const { unsubscribe } of watched.values()) unsubscribe();
    watched.clear();
    stopModeListeners();
    closeToasts(() => true);
  };
}
