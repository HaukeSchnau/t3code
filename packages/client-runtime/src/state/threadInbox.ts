// oxlint-disable effecttsgo/global-timers -- Shelf placement timers run in web and native clients, outside an Effect runtime.
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";
import {
  activeOrderKeyAt,
  sortActiveThreadsByOrderKey,
  type ActiveOrder,
  toSortableTimestamp,
} from "./threadSort.ts";
import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";
import type { ThreadAsk, ThreadOpenAsk, ThreadAskOption } from "@t3tools/contracts/threadAsks";
import type { ThreadAskId } from "@t3tools/contracts/baseSchemas";
import { isOlderNeed, needWaitsSince, olderQuestionsAt } from "@t3tools/shared/needsYouAge";
import { guestNeedId, type WaitingNeed } from "@t3tools/shared/nightSummary";
import * as DateTime from "effect/DateTime";
import { mSource, msg, type M, type Msg, part, plural } from "gt-i18n";

type WorkingThreadInput = Pick<
  EnvironmentThreadShell,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "remoteWorking"
>;

export function isThreadWorking(thread: WorkingThreadInput): boolean {
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  return isThreadRunWorking(thread);
}

/** Like `isThreadWorking`, but a pending guest request does not pause the run itself. */
export function isThreadRunWorking(thread: WorkingThreadInput): boolean {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return false;
  if (thread.pendingSubagentRequest != null) return false;
  if (thread.remoteWorking) return true;
  if (!threadRuntimeIsActive(thread.runtime) && thread.runtime?.status !== "idle") return false;
  const run = thread.latestRun;
  const runSettled =
    run !== null &&
    run.status !== "preparing" &&
    run.status !== "queued" &&
    run.status !== "starting" &&
    run.status !== "running" &&
    run.status !== "waiting" &&
    thread.runtime?.activeRunId !== run.runId;
  return !(thread.interactionMode === "plan" && thread.hasActionableProposedPlan && runSettled);
}

export type ThreadNeedKind =
  | "approval"
  | "question"
  | "request"
  | "guest"
  | "subagent"
  | "turn_end"
  | "page";

export interface ThreadNeed {
  readonly kind: ThreadNeedKind;
  /** The ask's text; null for requests, whose kind is the whole story. */
  readonly text: string | null;
  /** When the need started; null where the shell does not say, as for a subagent's request. */
  readonly since: string | null;
  /** The ask behind a `turn_end` or `page` need: its id, options and why. */
  readonly ask?: ThreadOpenAsk;
  /** What the agent stopped to ask. Older servers don't say. */
  readonly question?: { readonly text: string; readonly count: number };
}

type ThreadNeedsYouInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingUserInputAt"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "openAsks"
> & {
  readonly source?: Pick<
    EnvironmentThreadShell["source"],
    "pendingRuntimeRequest" | "pendingGuestMessageAt"
  >;
};

/**
 * What the thread needs from the user, or null, for every list, count, notification and triage
 * view: its own request, then a subagent's, a guest's, and the oldest ask, whatever its run state.
 * A failed run needs the user only through the ask raised when nothing resumes it (`failedRun`).
 */
export function threadNeedsYou(thread: ThreadNeedsYouInput): ThreadNeed | null {
  const request = thread.source?.pendingRuntimeRequest ?? null;
  const requestAt = request === null ? null : DateTime.formatIso(request.createdAt);
  if (thread.hasPendingApprovals) return { kind: "approval", text: null, since: requestAt };
  if (thread.hasPendingUserInput) {
    return {
      kind: request?.card === undefined ? "question" : "request",
      text: null,
      since: thread.pendingUserInputAt ?? requestAt,
      ...(request?.question === undefined ? {} : { question: request.question }),
    };
  }
  if (thread.pendingSubagentRequest != null) return { kind: "subagent", text: null, since: null };
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return { kind: "guest", text: null, since: thread.source?.pendingGuestMessageAt ?? null };
  }
  const oldest = oldestOpenAsk(thread);
  return oldest === null
    ? null
    : { kind: oldest.source.type, text: oldest.text, since: oldest.raisedAt, ask: oldest };
}

/**
 * The ask a view of the thread shows, which its Skip ends. Null while a request of the
 * thread's own hides its asks: the user can't end what they don't see.
 */
export function shownAsk(thread: ThreadNeedsYouInput): ThreadOpenAsk | null {
  return threadNeedsYou(thread)?.ask ?? null;
}

/** Whether the thread still waits on this ask, so a reply bound to it answers what is open. */
export function askStillOpen(thread: Pick<ThreadNeedsYouInput, "openAsks">, askId: ThreadAskId) {
  return (thread.openAsks ?? []).some((ask) => ask.id === askId);
}

/** The ask a thread's need reads from when it has no request of its own. */
export function oldestOpenAsk(thread: Pick<ThreadNeedsYouInput, "openAsks">) {
  return (thread.openAsks ?? []).reduce<
    NonNullable<ThreadNeedsYouInput["openAsks"]>[number] | null
  >(
    (current, ask) =>
      current === null || Date.parse(ask.raisedAt) < Date.parse(current.raisedAt) ? ask : current,
    null,
  );
}

/**
 * What a lost question's ask says beyond its line, for the views that answer it: every question
 * with its choices, from the thread's asks, since thread lists don't carry it. A single question's
 * text is the line already, so only its choices follow. Null for any other ask.
 */
export function lostQuestionDetail(
  ask: Pick<ThreadOpenAsk, "id" | "text"> | null | undefined,
  asks: ReadonlyArray<Pick<ThreadAsk, "id" | "lostQuestion">> | null | undefined,
): string | null {
  if (ask == null) return null;
  const question = asks?.find((candidate) => candidate.id === ask.id)?.lostQuestion?.question;
  if (question === undefined) return null;
  return question.startsWith(`${ask.text}\n`) ? question.slice(ask.text.length + 1) : question;
}

/**
 * An ask's options, each with what its agent says about it. Thread lists carry the labels alone,
 * so the rest comes from the thread's asks and is missing until they load.
 */
export function askOptions(
  ask: Pick<ThreadOpenAsk, "id" | "options"> | null | undefined,
  asks: ReadonlyArray<Pick<ThreadAsk, "id" | "choices">> | null | undefined,
): ReadonlyArray<ThreadAskOption> {
  const choices = asks?.find((candidate) => candidate.id === ask?.id)?.choices;
  return (ask?.options ?? []).map(
    (label) => choices?.find((choice) => choice.label === label) ?? { label },
  );
}

const NEED_LABELS: Record<ThreadNeedKind, string | Msg> = {
  approval: msg({ context: "what a thread waits on the user for" })`Approval`,
  question: msg({ context: "what a thread waits on the user for" })`Question`,
  request: msg({ context: "what a thread waits on the user for" })`Request`,
  subagent: msg("Subagent waiting"),
  guest: msg("Guest message"),
  turn_end: msg({ context: "what a thread waits on the user for" })`Question`,
  page: msg({ context: "what a thread waits on the user for" })`Page`,
};

export const threadNeedKindLabel = (need: ThreadNeed, resolve: M = mSource): string =>
  resolve(NEED_LABELS[need.kind]);

/** One line for a list row: what the agent asks, or what kind of request waits. */
export function threadNeedLabel(need: ThreadNeed, resolve: M = mSource): string {
  if (need.question !== undefined) {
    const { text, count } = need.question;
    return count === 1
      ? text
      : resolve(
          msg`${plural({ count }, { one: part`${{ count }} question`, other: part`${{ count }} questions` })}: ${{ question: text }}`,
        );
  }
  return need.text ?? threadNeedKindLabel(need, resolve);
}

export type NeedsYouAgeInput = ThreadNeedsYouInput &
  ThreadSnoozeShell & {
    readonly source?: Pick<EnvironmentThreadShell["source"], "lastSnoozeWakeAt">;
  };

/** When the thread moves to the "Older" group if nothing changes, or null when it never does. */
export function needsYouOlderAt(thread: NeedsYouAgeInput): number | null {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest != null) return null;
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return null;
  const request = thread.source?.pendingRuntimeRequest;
  if (request?.card !== undefined) return null;
  return olderQuestionsAt(
    [
      ...(thread.hasPendingUserInput ? [thread.pendingUserInputAt ?? request?.createdAt] : []),
      ...(thread.openAsks ?? []).map((ask) => ask.raisedAt),
    ],
    snoozeOf(thread),
  );
}

const snoozeOf = (thread: NeedsYouAgeInput) => ({
  snoozedAt: thread.snoozedAt,
  snoozedUntil: thread.snoozedUntil,
  lastSnoozeWakeAt: thread.source?.lastSnoozeWakeAt,
});

/**
 * Each of the thread's own needs that still alerts, as the server's `waitingNeeds`: its id, since
 * when it waits, and what it asks. A subagent's request is in the subagent's shell.
 */
export function threadWaitingNeeds(
  thread: NeedsYouAgeInput,
  nowMs: number,
  resolve: M = mSource,
): ReadonlyArray<WaitingNeed> {
  const need = threadNeedsYou(thread);
  const request = thread.source?.pendingRuntimeRequest;
  const guestAt =
    (thread.pendingGuestMessageCount ?? 0) > 0 ? thread.source?.pendingGuestMessageAt : undefined;
  return [
    ...(need === null ||
    request == null ||
    !(thread.hasPendingApprovals || thread.hasPendingUserInput)
      ? []
      : [
          {
            id: `request:${request.id}`,
            since: DateTime.toEpochMillis(request.createdAt),
            text: threadNeedLabel(need, resolve),
          },
        ]),
    ...(guestAt === undefined
      ? []
      : [
          {
            id: guestNeedId(Date.parse(guestAt)),
            since: Date.parse(guestAt),
            text: resolve(NEED_LABELS.guest),
          },
        ]),
    ...(thread.openAsks ?? []).map((ask) => ({
      id: `ask:${ask.id}`,
      since: Date.parse(ask.raisedAt),
      text: ask.text,
    })),
  ]
    .map((need) => ({ ...need, since: needWaitsSince(need.since, snoozeOf(thread)) }))
    .filter(({ since }) => Number.isFinite(since) && !isOlderNeed(since, nowMs));
}

/**
 * Whether a thread in Needs you belongs in its folded "Older" group: all it waits on are questions
 * nobody answered for a week. It leaves the counts and keeps its questions, which only an answer
 * or Skip ends. A new question brings it back.
 */
export function needsYouIsOlder(
  thread: NeedsYouAgeInput,
  options: { readonly now: string },
): boolean {
  const at = needsYouOlderAt(thread);
  return at !== null && at <= Date.parse(options.now);
}

/** Splits the threads of Needs you into those the section shows and its "Older" group, in order. */
export function splitOlderNeeds<T extends NeedsYouAgeInput>(
  threads: readonly T[],
  options: { readonly now: string },
): { readonly recent: readonly T[]; readonly older: readonly T[] } {
  const older = threads.filter((thread) => needsYouIsOlder(thread, options));
  return older.length === 0
    ? { recent: threads, older }
    : { recent: threads.filter((thread) => !older.includes(thread)), older };
}

/**
 * The Needs you order: the thread waiting longest first. Needs the shell has no start time for
 * (a subagent's request, a guest's message from an older server) follow, the least recently
 * updated first.
 */
export function sortThreadsByNeed<
  T extends ThreadNeedsYouInput &
    Pick<EnvironmentThreadShell, "id" | "environmentId" | "updatedAt">,
>(threads: readonly T[]): T[] {
  const since = new Map(
    threads.map((thread) => [
      thread,
      toSortableTimestamp(threadNeedsYou(thread)?.since ?? undefined),
    ]),
  );
  return [...threads].sort((left, right) => {
    const leftSince = since.get(left) ?? null;
    const rightSince = since.get(right) ?? null;
    if (leftSince !== null && rightSince !== null && leftSince !== rightSince) {
      return leftSince - rightSince;
    }
    if ((leftSince === null) !== (rightSince === null)) return leftSince === null ? 1 : -1;
    return (
      (toSortableTimestamp(left.updatedAt) ?? 0) - (toSortableTimestamp(right.updatedAt) ?? 0) ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId)
    );
  });
}

/**
 * The threads Needs you counts, the one waiting longest first: they need the user, are not
 * snoozed and not in its "Older" group. Pass listed threads only (not archived, not shown under a parent). Every count of
 * what needs the user (tab title, badges) reads this.
 */
export function threadsNeedingYou<
  T extends ThreadNeedsYouInput &
    NeedsYouAgeInput &
    Pick<EnvironmentThreadShell, "id" | "environmentId" | "updatedAt">,
>(threads: readonly T[], options: { readonly now: string }): T[] {
  return sortThreadsByNeed(
    threads.filter(
      (thread) =>
        threadNeedsYou(thread) !== null &&
        !effectiveSnoozed(thread, options) &&
        !needsYouIsOlder(thread, options),
    ),
  );
}

/**
 * A thread its own client is launching reads as preparing until its first run lands.
 * The server commits the thread before its run, so the list would otherwise place it twice.
 */
export function asLaunchingThread<T extends EnvironmentThreadShell>(thread: T): T {
  if (thread.latestRun !== null || thread.runtime !== null) return thread;
  return {
    ...thread,
    runtime: {
      status: "preparing",
      activeRunId: null,
      providerInstanceId: thread.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: thread.updatedAt,
    },
  };
}

type InboxThreadInput = Pick<
  EnvironmentThreadShell,
  | "id"
  | "environmentId"
  | "createdAt"
  | "unsettledAt"
  | "latestRun"
  | "latestRunStartedByUser"
  | "latestUserAuthoredMessageAt"
  | "returnedAt"
> &
  Partial<
    Pick<EnvironmentThreadShell, "activeOrderKey" | "activeOrderAt" | "archivedAt" | "group">
  >;

const ORDER_CLOCK_SKEW_MS = 60_000;

// Shells are immutable, so an unchanged row keeps its key while others stream updates.
const inboxKeys = new WeakMap<InboxThreadInput, { at: number | undefined; key: string }>();

function inboxThreadSortKey(thread: InboxThreadInput, observedReturnAt?: number): string {
  const cached = inboxKeys.get(thread);
  if (cached !== undefined && cached.at === observedReturnAt) return cached.key;
  const key = computeInboxThreadSortKey(thread, observedReturnAt);
  inboxKeys.set(thread, { at: observedReturnAt, key });
  return key;
}

function computeInboxThreadSortKey(thread: InboxThreadInput, observedReturnAt?: number): string {
  const returnedAt = inboxReturnTime(thread);
  // A server that stamps `returnedAt` already counts every return, quiet runs left out.
  const observed = thread.returnedAt === undefined ? observedReturnAt : undefined;
  // The tracker drops an observed return when it sees a later move, so one still here is newer
  // than the move. Comparing it to the stamp would mix two clocks.
  return (
    (observed === undefined ? arrangedInboxKey(thread, returnedAt) : null) ??
    activeOrderKeyAt(Math.max(returnedAt, observed ?? 0))
  );
}

function arrangedInboxKey(thread: InboxThreadInput, returnedAt: number): string | null {
  const orderedAt = toSortableTimestamp(thread.activeOrderAt ?? undefined);
  // No stamp: saved before Working allowed moves, or by a server too old to stamp. Sort by return.
  if (thread.activeOrderKey == null || orderedAt === null || returnedAt > orderedAt) return null;
  // A midpoint above the first row can sort years into the future. A later return must beat it.
  // The margin keeps a drop above a fresh return in place when the two servers' clocks differ.
  const top = activeOrderKeyAt(orderedAt + ORDER_CLOCK_SKEW_MS);
  return thread.activeOrderKey < top ? top : thread.activeOrderKey;
}

/** Active order with the Working section on: a thread goes to the top when it returns. */
export function inboxActiveOrder<T extends InboxThreadInput>(
  observedReturnAt?: (thread: T) => number | undefined,
): ActiveOrder<T> {
  return {
    key: (thread) => inboxThreadSortKey(thread, observedReturnAt?.(thread)),
    arrangedKey: arrangedInboxKey,
    originAt: inboxOriginAt,
  };
}

// The run a group's first thread last returned from before the group formed, by thread and
// formation time. One entry per group seen, so it stays small.
const originReturns = new Map<string, number>();

// The shell keeps only the latest run, so a run after the group formed hides the earlier return.
// This client then uses the return it saw before. A client that never saw it uses the formation
// time: the latest place the thread could have had, and exact when it opened the child mid-run.
function inboxOriginAt(thread: InboxThreadInput, formedAt: number): number {
  const requestedAt = toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0;
  const completedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0;
  const key = `${thread.environmentId}:${thread.id}:${formedAt}`;
  if (requestedAt > formedAt || completedAt > formedAt) return originReturns.get(key) ?? formedAt;
  const returnedAt = requestedAt > completedAt ? requestedAt : completedAt;
  if (formedAt !== Number.POSITIVE_INFINITY) originReturns.set(key, returnedAt);
  return returnedAt;
}

/**
 * The latest run started without the user (a wake, another agent, a schedule) and did not fail.
 * It notifies nobody and leaves the thread where it was in the inbox; an ask it raises still
 * brings the thread to Needs you.
 */
function isQuietRun(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "latestRunStartedByUser">,
): boolean {
  return thread.latestRunStartedByUser === false && thread.latestRun?.status !== "failed";
}

/**
 * When the thread last came back to the inbox, the time the inbox orders by: the user's own
 * message or unsettle, or the server's `returnedAt` (a run they started ended, a run failed, an
 * agent asked). Without `returnedAt` (older servers, history from before it), the latest run
 * stands in unless it was quiet, and so does a return this client saw.
 */
export function inboxReturnTime<T extends InboxThreadInput>(
  thread: T,
  observedReturnAt?: (thread: T) => number | undefined,
): number {
  if (thread.returnedAt !== undefined) {
    return Math.max(
      toSortableTimestamp(thread.createdAt) ?? 0,
      toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
      toSortableTimestamp(thread.latestUserAuthoredMessageAt ?? undefined) ?? 0,
      toSortableTimestamp(thread.returnedAt) ?? 0,
    );
  }
  // A quiet run keeps the place the user's own last message gave the thread.
  const run = isQuietRun(thread) ? null : thread.latestRun;
  return Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
    toSortableTimestamp(
      (run === null ? thread.latestUserAuthoredMessageAt : run.requestedAt) ?? undefined,
    ) ?? 0,
    toSortableTimestamp(run?.completedAt ?? undefined) ?? 0,
    observedReturnAt?.(thread) ?? 0,
  );
}

export function sortInboxThreadsByReturn<T extends InboxThreadInput>(
  threads: readonly T[],
  observedReturnAt?: (thread: T) => number | undefined,
  context?: readonly T[],
): T[] {
  return sortActiveThreadsByOrderKey(threads, inboxActiveOrder(observedReturnAt), context);
}

type WorkingSortInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "latestRun" | "latestUserAuthoredMessageAt"
>;

export function sortWorkingThreadsBySend<T extends WorkingSortInput>(threads: readonly T[]): T[] {
  const timestamps = new Map(
    threads.map((thread) => [
      thread,
      Math.max(
        toSortableTimestamp(thread.createdAt) ?? 0,
        toSortableTimestamp(
          (thread.latestUserAuthoredMessageAt === undefined
            ? thread.latestRun?.requestedAt
            : thread.latestUserAuthoredMessageAt) ?? undefined,
        ) ?? 0,
      ),
    ]),
  );
  return sortNewestFirst(threads, timestamps);
}

function sortNewestFirst<T extends Pick<EnvironmentThreadShell, "id" | "environmentId">>(
  threads: readonly T[],
  timestamps: ReadonlyMap<T, number>,
): T[] {
  return [...threads].sort(
    (left, right) =>
      timestamps.get(right)! - timestamps.get(left)! ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId),
  );
}

type TrackedInboxThread = WorkingThreadInput &
  InboxThreadInput &
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "archivedAt"
      | "deletedAt"
      | "pinnedAt"
      | "settledOverride"
      | "settledAt"
      | "snoozedAt"
      | "snoozedUntil"
      | "pendingGuestMessageCount"
      | "openAsks"
    >
  >;

type ThreadKeyInput = Pick<EnvironmentThreadShell, "environmentId" | "id">;

/**
 * How long a thread that stopped working keeps reading as working. An orchestrator
 * run can end moments before its continuation starts, so clients wait this long
 * before treating the thread as done.
 */
const WORKING_EXIT_GRACE_MS = 2_000;

/**
 * A run that ended this long ago has no continuation about to start, so its thread gets no
 * grace. A client sees this for work that ended while it was closed or disconnected; the
 * margin is wide so a client clock that runs ahead of the server does not cancel the grace.
 */
const STALE_EXIT_MS = 60_000;

/**
 * Keep one at module scope so placement survives routes that unmount the list. Call
 * `observe` when the shells or the snapshot version change, or with null while the beta
 * is off. Its result stays fixed, so a list built from it can be cached.
 */
interface InboxTrackState {
  working: boolean;
  pending: { deadline: number; completedAt: number | null } | null;
  hasPlacement: boolean;
  archivedAt: string | null;
  deletedAt: string | null;
  pinnedAt: string | null;
  settledOverride: string | null;
  settledAt: string | null;
  snoozedAt: string | null;
  snoozedUntil: string | null;
  activeOrderKey: string | null;
  quiet: boolean;
  endedAtIso: string | null;
  endedAt: number | null;
  orderedAt: string | null;
  epoch: number;
}

const EMPTY_INBOX_RETURNS: ReadonlyMap<string, number> = new Map();

export function createInboxReturnTracker() {
  const keyOf = (thread: ThreadKeyInput) => `${thread.environmentId}:${thread.id}`;
  const states = new Map<string, InboxTrackState>();
  const returns = new Map<string, number>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version = 0;
  let observeEpoch = 0;
  let lastObservedWorking: ReadonlyMap<string, boolean> | null = null;
  let lastObservedReturns: ReadonlyMap<string, number> | null = null;
  let lastObserved: {
    readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
    readonly returnedAt: (thread: ThreadKeyInput) => number | undefined;
  } | null = null;
  const now = () => {
    // oxlint-disable-next-line effecttsgo/global-date -- The grace deadline is wall-clock time shared by web and native clients.
    return Date.now();
  };
  const schedule = (knownNext?: number) => {
    let next = knownNext;
    if (next === undefined) {
      next = Infinity;
      for (const state of states.values()) {
        if (state.pending !== null && state.pending.deadline < next) next = state.pending.deadline;
      }
    }
    if (next === Infinity) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        const at = now();
        for (const [key, state] of states) {
          if (state.pending !== null && state.pending.deadline <= at) {
            state.working = false;
            if (!state.quiet) returns.set(key, state.pending.completedAt ?? at);
            state.pending = null;
          }
        }
        lastObserved = null;
        lastObservedWorking = null;
        lastObservedReturns = null;
        schedule();
        version++;
        for (const listener of listeners) listener();
      },
      Math.max(0, next - now()),
    );
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => version,
    observe(threads: readonly TrackedInboxThread[] | null): {
      readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
      readonly returnedAt: (thread: ThreadKeyInput) => number | undefined;
    } {
      if (threads === null) {
        clearTimeout(timer);
        timer = undefined;
        states.clear();
        returns.clear();
        lastObserved = null;
        lastObservedWorking = null;
        lastObservedReturns = null;
        return { isWorking: isThreadWorking, returnedAt: () => undefined };
      }
      observeEpoch += 1;
      const epoch = observeEpoch;
      const initialStateCount = states.size;
      let seenExisting = 0;
      let sawDuplicate = false;
      let workingChanged = false;
      let returnsChanged = false;
      let nextDeadline = Infinity;
      const at = now();
      let observedAt: string | undefined;
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        const key = keyOf(thread);
        const previous = states.get(key);
        if (previous !== undefined) {
          if (previous.epoch === epoch) sawDuplicate = true;
          else seenExisting += 1;
        }
        const actual = isThreadWorking(thread);
        const hasPlacement = actual || previous?.working === true;
        const archivedAt = hasPlacement ? (thread.archivedAt ?? null) : null;
        const deletedAt = hasPlacement ? (thread.deletedAt ?? null) : null;
        const pinnedAt = hasPlacement ? (thread.pinnedAt ?? null) : null;
        const settledOverride = hasPlacement ? (thread.settledOverride ?? null) : null;
        const settledAt = hasPlacement ? (thread.settledAt ?? null) : null;
        const snoozedAt = hasPlacement ? (thread.snoozedAt ?? null) : null;
        const snoozedUntil = hasPlacement ? (thread.snoozedUntil ?? null) : null;
        const activeOrderKey = hasPlacement ? (thread.activeOrderKey ?? null) : null;
        const completedAtIso = thread.latestRun?.completedAt ?? null;
        const endedAt =
          previous !== undefined && previous.endedAtIso === completedAtIso
            ? previous.endedAt
            : toSortableTimestamp(completedAtIso ?? undefined);
        let pending: { deadline: number; completedAt: number | null } | null = null;
        let completedAt: number | null = null;
        if (!actual && previous?.working) {
          // Use the same completion time before and after reload. The grace delays display only.
          // Background work can return without a new completion, so keep its observed return time.
          completedAt =
            endedAt !== previous.endedAt ? endedAt : (previous.pending?.completedAt ?? null);
          const actionable =
            thread.hasPendingApprovals ||
            thread.hasPendingUserInput ||
            thread.pendingSubagentRequest != null ||
            (thread.pendingGuestMessageCount ?? 0) > 0 ||
            (thread.openAsks?.length ?? 0) > 0 ||
            (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) ||
            thread.runtime?.lastError != null ||
            thread.latestRun?.status === "failed";
          const moved =
            !previous.hasPlacement ||
            previous.archivedAt !== archivedAt ||
            previous.deletedAt !== deletedAt ||
            previous.pinnedAt !== pinnedAt ||
            previous.settledOverride !== settledOverride ||
            previous.settledAt !== settledAt ||
            previous.snoozedAt !== snoozedAt ||
            previous.snoozedUntil !== snoozedUntil ||
            previous.activeOrderKey !== activeOrderKey;
          const excluded =
            thread.archivedAt != null ||
            thread.deletedAt != null ||
            thread.pinnedAt != null ||
            thread.settledOverride === "settled" ||
            effectiveSnoozed(thread, {
              // oxlint-disable-next-line effecttsgo/global-date -- Snooze checks compare wall-clock ISO times.
              now: (observedAt ??= new Date(at).toISOString()),
            });
          // A run end already seen while the thread kept working (background subagents) is not stale.
          const endedLongAgo =
            endedAt !== null && endedAt <= at - STALE_EXIT_MS && previous.endedAt !== endedAt;
          if (!actionable && !moved && !excluded && !endedLongAgo) {
            pending = {
              deadline: previous.pending?.deadline ?? at + WORKING_EXIT_GRACE_MS,
              completedAt,
            };
          }
        }
        const working = actual || (pending !== null && pending.deadline > at);
        const quiet = isQuietRun(thread);
        if (previous?.working && !working && !quiet) {
          const returnTime = completedAt ?? at;
          if (returns.get(key) !== returnTime) {
            returns.set(key, returnTime);
            returnsChanged = true;
          }
        }
        // A move seen after the return replaces it, whatever the client and server clocks say.
        const orderedAt = thread.activeOrderAt ?? null;
        if (previous !== undefined && previous.orderedAt !== orderedAt) {
          if (returns.delete(key)) returnsChanged = true;
        }
        const nextPending = working ? pending : null;
        if (nextPending !== null && nextPending.deadline < nextDeadline) {
          nextDeadline = nextPending.deadline;
        }
        if (previous === undefined) {
          workingChanged = true;
          states.set(key, {
            working,
            pending: nextPending,
            hasPlacement,
            archivedAt,
            deletedAt,
            pinnedAt,
            settledOverride,
            settledAt,
            snoozedAt,
            snoozedUntil,
            activeOrderKey,
            quiet,
            endedAtIso: completedAtIso,
            endedAt,
            orderedAt,
            epoch,
          });
        } else {
          if (previous.working !== working) workingChanged = true;
          previous.working = working;
          previous.pending = nextPending;
          previous.hasPlacement = hasPlacement;
          previous.archivedAt = archivedAt;
          previous.deletedAt = deletedAt;
          previous.pinnedAt = pinnedAt;
          previous.settledOverride = settledOverride;
          previous.settledAt = settledAt;
          previous.snoozedAt = snoozedAt;
          previous.snoozedUntil = snoozedUntil;
          previous.activeOrderKey = activeOrderKey;
          previous.quiet = quiet;
          previous.endedAtIso = completedAtIso;
          previous.endedAt = endedAt;
          previous.orderedAt = orderedAt;
          previous.epoch = epoch;
        }
      }
      if (seenExisting < initialStateCount) {
        for (const [key, state] of states) {
          if (state.epoch !== epoch) {
            states.delete(key);
            workingChanged = true;
            if (returns.delete(key)) returnsChanged = true;
          }
        }
      }
      schedule(sawDuplicate ? undefined : nextDeadline);
      if (lastObserved !== null && !workingChanged && !returnsChanged) {
        return lastObserved;
      }
      const observedWorking =
        lastObservedWorking !== null && !workingChanged
          ? lastObservedWorking
          : (() => {
              const map = new Map<string, boolean>();
              for (const [key, state] of states) map.set(key, state.working);
              return map;
            })();
      const observedReturns =
        lastObservedReturns !== null && !returnsChanged
          ? lastObservedReturns
          : returns.size === 0
            ? EMPTY_INBOX_RETURNS
            : new Map(returns);
      lastObservedWorking = observedWorking;
      lastObservedReturns = observedReturns;
      lastObserved = {
        isWorking: (thread) => observedWorking.get(keyOf(thread)) ?? isThreadWorking(thread),
        returnedAt: (thread) => observedReturns.get(keyOf(thread)),
      };
      return lastObserved;
    },
    isWorking: (thread: WorkingThreadInput & ThreadKeyInput) =>
      states.get(keyOf(thread))?.working ?? isThreadWorking(thread),
    returnedAt: (thread: ThreadKeyInput) => returns.get(keyOf(thread)),
  };
}
