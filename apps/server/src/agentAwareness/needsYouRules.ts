import {
  isDelegatedAppThread,
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  type EnvironmentId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type ThreadAsk, threadAskLine, type ThreadOpenAsk } from "@t3tools/contracts/threadAsks";
import {
  isOlderNeed,
  needWaitsSince,
  olderQuestionsAt,
  REMINDER_AFTER_MS,
} from "@t3tools/shared/needsYouAge";
import { cutForPush, type NightSummary, type WaitingNeed } from "@t3tools/shared/nightSummary";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import type { NeedingThread } from "./LocalAgentAwareness.ts";
import type { NewSubject } from "./NeedsYouLedger.ts";

/** News, such as a Done, no longer alerts once it is older than this. A need does while it waits. */
export const NEEDS_YOU_ALERT_WINDOW_MS = 10 * 60_000;
/** A reminder due longer ago than this, such as after a long outage, no longer goes out. */
const REMINDER_LATEST_MS = 24 * 60 * 60_000;
/** Opens Needs you in the app; one that does not know it opens the alert's thread. */
const NEEDS_YOU_DEEP_LINK = "/triage";
/** What a summary's title keeps of a machine's name, so its count shows on a phone. */
const MACHINE_LENGTH = 24;
const MAX_ANCESTOR_HOPS = 16;

type Shell = OrchestrationV2ThreadShell;

const millis = (value: string | DateTime.Utc | null | undefined): number | null => {
  if (value == null) return null;
  if (typeof value !== "string") return DateTime.toEpochMillis(value);
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};

// A thread that moved to another host keeps its asks here, but they are that host's now.
const isOpen = (shell: Pick<Shell, "archivedAt" | "deletedAt" | "move">) =>
  shell.archivedAt === null && shell.deletedAt == null && shell.move?.state !== "moved";

/**
 * A need from before the thread moved here: the host it came from alerted for it, so this
 * alert replaces that one without a second sound.
 */
export const arrivedWith = (subject: Pick<NewSubject, "at">, shell: Pick<Shell, "move">) =>
  shell.move?.state === "arrived" && subject.at <= Date.parse(shell.move.at);

/** Threads the user's lists show: not subagents, side chats or tasks delegated from elsewhere. */
export const isTopLevel = (shell: Pick<Shell, "lineage" | "delegatedFrom">) =>
  isListedThreadLineage(shell.lineage) && !isDelegatedAppThread(shell);

/** A finished side chat alerts like a listed thread; its requests reach the user on its parent. */
export const announcesRunEnds = (shell: Pick<Shell, "lineage" | "delegatedFrom">) =>
  isTopLevel(shell) || shell.lineage.sideChat === true;

/** A request the thread waits on: its own, or one of its child threads' attributed to it. */
export interface NeedsYouRequest {
  readonly id: RuntimeRequestId;
  readonly kind: "approval" | "input";
  readonly createdAt: number;
}

/** The request as a need, unless it doesn't wait on the user. */
export function needsYouRequest(
  request: Pick<NonNullable<Shell["pendingRuntimeRequest"]>, "id" | "kind" | "createdAt"> | null,
): NeedsYouRequest | null {
  if (request === null || request.kind === "auth_refresh") return null;
  return {
    id: request.id,
    kind: request.kind === "user_input" ? "input" : "approval",
    createdAt: DateTime.toEpochMillis(request.createdAt),
  };
}

/** The thread's own request that waits on the user, if any. */
const ownNeedsYouRequest = (shell: Pick<Shell, "pendingRuntimeRequest">) =>
  needsYouRequest(shell.pendingRuntimeRequest);

/**
 * Whether a child thread's request of this kind waits on the user through its parent, like the
 * clients' subagent roll-up (`subagentAwaitsApproval`): a subagent's approval (its coordinator
 * answers its questions), or a side chat's question or approval.
 */
const childRequestReachesParent = (
  child: Pick<Shell, "lineage" | "activityRunStatus" | "creationSource">,
  kind: NeedsYouRequest["kind"],
) =>
  child.lineage.sideChat === true ||
  (kind === "approval" &&
    child.lineage.relationshipToParent === "subagent" &&
    !isProviderNativeSubagentThread(child) &&
    // The activity run stays set when a follow-up is queued behind a blocked run.
    child.activityRunStatus != null);

/** The listed ancestor of a child thread, by walking its parents. */
function listedAncestor<T extends Pick<Shell, "id" | "lineage">>(
  child: T,
  shellOf: (threadId: ThreadId) => T | undefined,
): T | null {
  let parentId = child.lineage.parentThreadId;
  for (let hop = 0; parentId !== null && hop < MAX_ANCESTOR_HOPS; hop += 1) {
    const parent = shellOf(parentId);
    if (parent === undefined) return null;
    if (isListedThreadLineage(parent.lineage)) return parent;
    parentId = parent.lineage.parentThreadId;
  }
  return null;
}

/** The listed thread a request of this kind in `thread` waits on the user through, if any. */
export function requestOwner<T extends Pick<Shell, "id" | "lineage">>(
  thread: T & Pick<Shell, "archivedAt" | "deletedAt" | "activityRunStatus" | "creationSource">,
  kind: NeedsYouRequest["kind"],
  shellOf: (threadId: ThreadId) => T | undefined,
): T | null {
  if (!isOpen(thread)) return null;
  if (isListedThreadLineage(thread.lineage)) return thread;
  return childRequestReachesParent(thread, kind) ? listedAncestor(thread, shellOf) : null;
}

/** The requests child threads wait on, by the listed ancestor that answers for them. */
export function childNeedsYouRequests(
  shells: Iterable<Shell>,
): ReadonlyMap<ThreadId, ReadonlyArray<NeedsYouRequest>> {
  const byId = new Map<ThreadId, Shell>();
  for (const shell of shells) byId.set(shell.id, shell);
  const requests = new Map<ThreadId, Array<NeedsYouRequest>>();
  for (const child of byId.values()) {
    if (isListedThreadLineage(child.lineage)) continue;
    const request = ownNeedsYouRequest(child);
    if (request === null) continue;
    const parent = requestOwner(child, request.kind, (threadId) => byId.get(threadId));
    if (parent === null) continue;
    const listed = requests.get(parent.id);
    if (listed === undefined) requests.set(parent.id, [request]);
    else listed.push(request);
  }
  return requests;
}

/**
 * What a listed thread needs from the user by the clients' `threadNeedsYou` rule: its own
 * request, then a child thread's oldest, a guest's message, or an ask.
 */
export function shellNeed(
  shell: Shell,
  childRequests: ReadonlyArray<NeedsYouRequest> = [],
): NeedsYouRequest["kind"] | null {
  if (!isOpen(shell) || !isTopLevel(shell)) return null;
  const request =
    ownNeedsYouRequest(shell) ??
    childRequests.reduce<NeedsYouRequest | null>(
      (oldest, child) => (oldest === null || child.createdAt < oldest.createdAt ? child : oldest),
      null,
    );
  if (request !== null) return request.kind;
  const waits = (shell.pendingGuestMessageCount ?? 0) > 0 || (shell.openAsks ?? []).length > 0;
  return waits ? "input" : null;
}

const requestText = (kind: NeedsYouRequest["kind"]) =>
  kind === "input" ? "Question" : "Approval needed";

/**
 * Each need of a listed thread that still alerts, for the summary after a night, with when it
 * started or its snooze ended. The shell dates only the first guest's message, and the others came by
 * its last change. It shows one request; `hiddenRequests` are the others the thread waits on.
 */
export function waitingNeeds(
  shell: Shell,
  childRequests: ReadonlyArray<NeedsYouRequest>,
  nowMs: number,
  hiddenRequests: ReadonlyArray<NeedsYouRequest> = [],
): ReadonlyArray<WaitingNeed & { readonly id: string }> {
  const request = ownNeedsYouRequest(shell);
  const guestAt = millis(shell.pendingGuestMessageAt);
  const own = [
    ...(request === null
      ? []
      : [
          {
            id: `request:${request.id}`,
            since: request.createdAt,
            text: isCard(shell, request.id)
              ? "Request"
              : (shell.pendingRuntimeRequest?.question?.text ?? requestText(request.kind)),
          },
        ]),
    ...hiddenRequests.map(({ id, kind, createdAt }) => ({
      id: `request:${id}`,
      since: createdAt,
      text: requestText(kind),
    })),
    ...Array.from(
      { length: guestAt === null ? 0 : (shell.pendingGuestMessageCount ?? 0) },
      (_, index) => ({
        id: "guest",
        since: index === 0 ? guestAt! : DateTime.toEpochMillis(shell.updatedAt),
        text: "Guest message",
      }),
    ),
    ...(shell.openAsks ?? []).map((ask) => ({
      id: `ask:${ask.id}`,
      since: Date.parse(ask.raisedAt),
      text: threadAskLine(ask.text),
    })),
  ].map((need) => ({
    ...need,
    // One without a readable time waits as if it had just started.
    since: Number.isFinite(need.since) ? needWaitsSince(need.since, shell) : nowMs,
  }));
  return [
    ...own,
    // A child's request shows through its parent's snooze.
    ...childRequests.map(({ id, kind, createdAt }) => ({
      id: `request:${id}`,
      since: createdAt,
      text: requestText(kind),
    })),
  ].filter(({ since }) => !isOlderNeed(since, nowMs));
}

/** Whether the request is a secret or link card, which only the app can answer. */
export const isCard = (shell: Pick<Shell, "pendingRuntimeRequest">, requestId: string) =>
  shell.pendingRuntimeRequest?.id === requestId && shell.pendingRuntimeRequest.card !== undefined;

export interface NeedsYouThread {
  readonly shell: Shell;
  /** Requests of its subagents and side chats, which it answers for. */
  readonly childRequests: ReadonlyArray<NeedsYouRequest>;
  readonly need: NeedsYouRequest["kind"] | null;
  readonly snoozed: boolean;
  /** It waits only on questions a week old: in the lists' "Older" group, and not counted. */
  readonly older: boolean;
}

/** The clients' `needsYouIsOlder`: a request or a guest's message keeps a thread out of Older. */
function shellIsOlder(
  shell: Shell,
  childRequests: ReadonlyArray<NeedsYouRequest>,
  nowMs: number,
): boolean {
  if (childRequests.length > 0 || (shell.pendingGuestMessageCount ?? 0) > 0) return false;
  const request = shell.pendingRuntimeRequest;
  const own = ownNeedsYouRequest(shell);
  if (own !== null && (own.kind !== "input" || request?.card !== undefined)) return false;
  const at = olderQuestionsAt(
    [
      ...(own === null ? [] : [request?.createdAt]),
      ...(shell.openAsks ?? []).map((ask) => ask.raisedAt),
    ],
    shell,
  );
  return at !== null && at <= nowMs;
}

/** How many other things in the thread wait on the user, beside the one an alert is about. */
export function othersWaiting(
  subjectId: string,
  { shell, childRequests }: Pick<NeedsYouThread, "shell" | "childRequests">,
  nowMs: number,
): number {
  const needId = subjectId.replace(/^remind:/, "");
  const waiting = waitingNeeds(shell, childRequests, nowMs).filter(
    ({ id }) => id !== needId,
  ).length;
  return needId.startsWith("guest:") ? Math.max(0, waiting - 1) : waiting;
}

/** The part of an alert that says the thread waits on more than the alert shows. */
const moreWaiting = (others: number) =>
  others === 0
    ? []
    : [others === 1 ? "+1 more waits in this thread" : `+${others} more wait in this thread`];

/**
 * Every listed thread with what it needs, child requests attributed to their listed ancestor,
 * by the server's snooze rule. A child's request wakes a snoozed parent, as on the clients. The
 * phone's count and the watch's list read this.
 */
export function needsYouThreads(
  shells: Iterable<Shell>,
  nowMs: number,
): ReadonlyArray<NeedsYouThread> {
  const all = [...shells];
  const children = childNeedsYouRequests(all);
  return all.flatMap((shell) => {
    if (!isOpen(shell) || !isTopLevel(shell)) return [];
    const childRequests = children.get(shell.id) ?? [];
    return [
      {
        shell,
        childRequests,
        need: shellNeed(shell, childRequests),
        snoozed: childRequests.length === 0 && isSnoozed(shell, nowMs),
        older: shellIsOlder(shell, childRequests, nowMs),
      },
    ];
  });
}

/**
 * When a need reminds: an hour after it started, or, when a snooze covered it, an hour after the
 * snooze ended, also when the user woke the thread early (`lastSnoozeWakeAt`).
 */
export function reminderDueAt(
  since: number,
  shell: Pick<Shell, "snoozedAt" | "snoozedUntil" | "lastSnoozeWakeAt">,
): number {
  return needWaitsSince(since, shell) + REMINDER_AFTER_MS;
}

/**
 * The push of the summary after a night. It opens the one thread it counts, or Needs you, and names
 * its machine on a phone that hears from several.
 */
export function summaryPush(
  { threads, lines, more }: NightSummary<NeedingThread>,
  environmentId: EnvironmentId,
  machine: string | null,
) {
  const [{ id: threadId }] = threads;
  const one = threads.length === 1;
  const count = one ? "1 thread needs you" : `${threads.length} threads need you`;
  return {
    environmentId,
    threadId,
    title: machine === null ? count : `${cutForPush(machine, MACHINE_LENGTH)}: ${count}`,
    body: [...lines, ...(more === 0 ? [] : [`and ${more} more`])].join("\n"),
    deepLink: one ? threadDeepLink(environmentId, threadId) : NEEDS_YOU_DEEP_LINK,
  };
}

/** What current state says about a subject. */
export interface SubjectState {
  /** The current shell of the thread it is about. */
  readonly shell: Shell | null;
  /** The need (or a reminder's need) is still open where it lives; true for runs. */
  readonly needOpen: boolean;
  /** A completion whose run left an ask open, or a failure a lost question's ask took the place of. */
  readonly superseded: boolean;
  /** The thread waits on a child thread's request, which also wakes a snoozed thread. */
  readonly childWaits: boolean;
}

/** A failure's subject id. A failed run can run again under its id, so each end is its own. */
export const failedRunSubjectId = (runId: string, endedAtMs: number) => `run:${runId}@${endedAtMs}`;

/**
 * The Done an ask takes the place of, when its run ended before `until`. An agent asks while its
 * run goes on, so an ask that ended before its run did leaves the run its Done; one still open then
 * takes the Done's place for good. A page's ask always does, unless the agent withdrew it.
 */
export const askReplacedDone = (ask: Pick<ThreadAsk, "source" | "status" | "resolvedAt">) => {
  if (ask.source.runId === undefined) return undefined;
  const id = `run:${ask.source.runId}`;
  if (ask.source.type === "page") {
    return ask.status === "withdrawn" ? undefined : { id, until: Infinity };
  }
  return { id, until: millis(ask.status === "open" ? null : ask.resolvedAt) ?? Infinity };
};

/**
 * The failure alert a lost question's or a failed run's ask takes the place of. Only the exit it
 * was raised for: a run that failed again has another subject.
 */
export const askReplacedFailure = (
  ask: Pick<ThreadAsk, "source" | "lostQuestion" | "failedRun">,
) => {
  const failedAt = ask.failedRun?.failedAt ?? ask.lostQuestion?.failedAt;
  return failedAt === undefined || ask.source.type !== "turn_end"
    ? undefined
    : failedRunSubjectId(ask.source.runId, Date.parse(failedAt));
};

/**
 * An ask that took a failure's place also goes where failure alerts are on. A snooze needs nothing
 * more: the ask is raised after the failure, and an ask raised after a snooze wakes the thread.
 */
export const standsForFailure = (subject: Pick<NewSubject, "source" | "replaces">) =>
  subject.source === "ask" &&
  subject.replaces !== undefined &&
  /^run:.+@\d+$/.test(subject.replaces)
    ? (true as const)
    : undefined;

/**
 * A failure after the snooze began wakes the thread for its own alert, as `isSnoozed` does for
 * the latest run, also once a later run such as a queued wake started.
 */
const failureWakes = (
  subject: Pick<NewSubject, "source" | "kind" | "at">,
  shell: Pick<Shell, "snoozedAt">,
) => {
  if (subject.source !== "run" || subject.kind !== "failed") return false;
  const snoozedAt = millis(shell.snoozedAt);
  return snoozedAt === null || subject.at > snoozedAt;
};

/**
 * Whether a subject alerts now, waits for background work to free it, or never alerts. The same
 * rule decides when a subject is recorded, when held work ends and right before each delivery.
 */
export function subjectVerdict(
  subject: Pick<NewSubject, "id" | "source" | "kind" | "threadId" | "sourceThreadId" | "at"> & {
    readonly heldUntil?: number | null;
    /** It was recorded waiting for held work, within the window. */
    readonly waiting?: boolean;
  },
  state: SubjectState,
  nowMs: number,
): "alert" | "hold" | "drop" {
  const { shell } = state;
  if (shell === null || !isOpen(shell)) return "drop";
  if (subject.source !== "run") {
    const start = subject.source === "reminder" ? subject.at - REMINDER_AFTER_MS : subject.at;
    if (isOlderNeed(needWaitsSince(start, shell), nowMs)) return "drop";
  }
  // A child's request wakes a snoozed parent, as it does in the lists.
  const snoozed = !state.childWaits && !failureWakes(subject, shell) && isSnoozed(shell, nowMs);
  if (subject.source === "reminder") {
    return state.needOpen && !snoozed && subject.at >= nowMs - REMINDER_LATEST_MS
      ? "alert"
      : "drop";
  }
  const fresh = Math.max(subject.at, subject.heldUntil ?? 0) >= nowMs - NEEDS_YOU_ALERT_WINDOW_MS;
  if (!state.needOpen) return "drop";
  if (subject.source !== "run") {
    return snoozed && subject.sourceThreadId === subject.threadId ? "drop" : "alert";
  }
  // The user acted on the thread after the run ended, or something stands in for it.
  const userWroteAfter = (millis(shell.latestUserAuthoredMessageAt) ?? 0) > subject.at;
  const settledAfter =
    shell.settledOverride === "settled" && (millis(shell.settledAt) ?? Infinity) >= subject.at;
  if (state.superseded || snoozed || userWroteAfter || settledAfter) return "drop";
  if (subject.kind === "failed") return fresh ? "alert" : "drop";
  const waits =
    ownNeedsYouRequest(shell) !== null ||
    state.childWaits ||
    (shell.openAsks?.length ?? 0) > 0 ||
    (shell.pendingGuestMessageCount ?? 0) > 0;
  if (waits || shell.settledOverride === "settled") return "drop";
  // A run that ended on tool calls the provider blocked needs the user now, whatever still runs.
  const blocked =
    shell.latestRunPermissionDenied === true && subject.id === `run:${shell.latestRunId}`;
  if (
    !blocked &&
    (backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ||
      monitorHoldsWakeCompletion(shell))
  ) {
    // Once waiting it stays held however long the hold lasts, also across an outage longer than
    // the window; its window counts from when the hold ends.
    return fresh || subject.waiting === true ? "hold" : "drop";
  }
  // A hold that ended unseen, such as during an outage, counts its window from now.
  return fresh || subject.waiting === true ? "alert" : "drop";
}

/**
 * What a push says about an ask, for a reader who has not opened the thread: the decision, its
 * options and why. Asks from before asks carried options read as their line alone.
 */
export function askPushBody(
  ask: Pick<ThreadOpenAsk, "text" | "options" | "why">,
  prefix = "",
  others = 0,
): string {
  return [
    `${prefix}${ask.text}`,
    ...(ask.options === undefined || ask.options.length === 0
      ? []
      : [`Options: ${ask.options.join(" · ")}`]),
    ...moreWaiting(others),
    ...(ask.why === undefined ? [] : [ask.why]),
  ].join("\n");
}

/** The other alerts' text: one line, and that more waits. */
export const alertBody = (line: string, others: number) =>
  [line, ...moreWaiting(others)].join("\n");

export const threadDeepLink = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;

/** The open ask a subject is about, its own or the one it reminds of. */
export function subjectOpenAsk(
  subjectId: string,
  shell: Pick<Shell, "openAsks">,
): ThreadOpenAsk | undefined {
  const needId = subjectId.startsWith("remind:") ? subjectId.slice("remind:".length) : subjectId;
  if (!needId.startsWith("ask:")) return undefined;
  const askId = needId.slice("ask:".length);
  return shell.openAsks?.find((ask) => ask.id === askId);
}
