import {
  CommandId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isKnownOrchestrationV2EventType,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { type NeedsYouStalled, type NeedsYouSubjectsSnapshot } from "@t3tools/contracts/needsYou";
import { type ThreadAsk } from "@t3tools/contracts/threadAsks";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { isQuietAt } from "@t3tools/shared/quietHours";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { readRunEnd } from "../orchestration-v2/threadReturn.ts";
import { readRunEnding } from "../orchestration-v2/runEnding.ts";
import { userWrotePastLinkCardsAt } from "../orchestration-v2/userTurn.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as LocalAgentAwareness from "./LocalAgentAwareness.ts";
import * as NeedsYouLedger from "./NeedsYouLedger.ts";
import {
  alertBody,
  announcesRunEnds,
  arrivedWith,
  askPushBody,
  askReplacedDone,
  askReplacedFailure,
  childNeedsYouRequests,
  failedRunSubjectId,
  isCard,
  isTopLevel,
  NEEDS_YOU_ALERT_WINDOW_MS,
  needsYouThreads,
  othersWaiting,
  reminderDueAt,
  requestOwner,
  standsForFailure,
  subjectOpenAsk,
  subjectVerdict,
  threadDeepLink,
  needsYouRequest,
  waitingNeeds,
} from "./needsYouRules.ts";

const TICK_MS = 60_000;
/** The cursor moves with each recorded change, else at most this many events apart. */
const CURSOR_WRITE_EVERY = 1_000;
/** Run ends already handled, so the repeated updates of a finished run read nothing again. */
const HANDLED_END_LIMIT = 2_000;
/**
 * Start until the cursor is seeded (readiness waits for it); after a failed batch or stream,
 * read again from the cursor.
 */
const RETRY = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]);
/** Alerts count as stuck once an event waits unread this long, or a batch failed this often. */
const STALL_AFTER_MS = 10 * 60_000;
const STALL_FAILURES = 5;
/** A stall that goes on alarms each device again this long after APNs took its last alarm. */
const ALARM_REPEAT_MS = 6 * 60 * 60_000;
/** An alarm APNs did not answer goes again a minute later, then twice as long each time, to this. */
const ALARM_RETRY_MAX_MS = 15 * 60_000;
/** The watch's read of the newest event; one that takes longer counts as failed. */
const WATCH_READ_TIMEOUT = "30 seconds";

type Shell = OrchestrationV2ThreadShell;
type GuestMessage = NonNullable<OrchestrationV2AppThread["guestShare"]>["messages"][number];
type CommittedEvent = OrchestrationV2StoredEvent | OrchestrationEventStore.UnreadableAgentEvent;

const millis = (value: string | DateTime.Utc) =>
  typeof value === "string" ? Date.parse(value) : DateTime.toEpochMillis(value);

/** A time the ledger records. One that is not a time makes its event unreadable. */
const timeOf = (value: string | DateTime.Utc) => {
  const at = millis(value);
  return Number.isFinite(at) ? Effect.succeed(at) : Effect.die(new Error(`Not a time: ${value}`));
};

const skipped = (type: string, sequence: number, cause?: Cause.Cause<unknown>) =>
  Effect.logWarning("needs-you skipped an event it cannot read", {
    type,
    sequence,
    ...(cause === undefined ? {} : { cause }),
  });

type ThreadEvent = Extract<
  OrchestrationV2DomainEvent,
  { readonly payload: OrchestrationV2AppThread }
>;

// The events whose payload is the thread, with its asks. `satisfies` makes a new one a type error
// until it is listed; a `thread.` prefix also matches a visit's or a pull request link's payload.
const THREAD_EVENT_TYPES: ReadonlySet<string> = new Set(
  Object.keys({
    "thread.created": true,
    "thread.archived": true,
    "thread.unarchived": true,
    "thread.deleted": true,
    "thread.settled": true,
    "thread.unsettled": true,
    "thread.snoozed": true,
    "thread.unsnoozed": true,
    "thread.pinned": true,
    "thread.auto-settle-set": true,
    "thread.unpinned": true,
    "thread.pin-reordered": true,
    "thread.active-reordered": true,
    "thread.tags-updated": true,
    "thread.visited": true,
    "thread.marked-unread": true,
    "thread.metadata-updated": true,
    "thread.pull-request-synced": true,
    "thread.issue-synced": true,
    "thread.runtime-mode-updated": true,
    "thread.interaction-mode-updated": true,
    "thread.model-selection-updated": true,
    "thread.provider-switched": true,
    "thread.guest-share-updated": true,
    "thread.asks-updated": true,
    "thread.tool-overrides-updated": true,
    "thread.move-updated": true,
  } satisfies Record<ThreadEvent["type"], true>),
);

const carriesThread = (event: OrchestrationV2DomainEvent): event is ThreadEvent =>
  THREAD_EVENT_TYPES.has(event.type);

// What the service reads of each event it acts on. Anything else is skipped with a log line
// instead of failing its batch: a visit's payload read as a thread once stopped every alert.
const Time = Schema.Union([Schema.String, Schema.DateTimeUtc]);
const isThreadPayload = Schema.is(
  Schema.Struct({
    lineage: Schema.Struct({
      relationshipToParent: Schema.NullOr(Schema.String),
      sideChat: Schema.optional(Schema.Boolean),
      workflowStep: Schema.optional(Schema.Boolean),
    }),
    asks: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          source: Schema.Struct({ type: Schema.String, runId: Schema.optional(Schema.String) }),
          text: Schema.String,
          raisedAt: Schema.String,
          status: Schema.String,
        }),
      ),
    ),
    guestShare: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          messages: Schema.Array(
            Schema.Struct({ id: Schema.String, status: Schema.String, submittedAt: Schema.String }),
          ),
        }),
      ),
    ),
  }),
);
const isRunPayload = Schema.is(
  Schema.Struct({ id: Schema.String, status: Schema.String, completedAt: Schema.NullOr(Time) }),
);
const isRequestPayload = Schema.is(
  Schema.Struct({
    id: Schema.String,
    kind: Schema.String,
    status: Schema.String,
    createdAt: Time,
  }),
);
const isTurnItemPayload = Schema.is(Schema.Struct({ type: Schema.String, status: Schema.String }));
const isCardPayload = Schema.is(
  Schema.Struct({
    id: Schema.String,
    nodeId: Schema.NullOr(Schema.String),
    startedAt: Schema.optional(Schema.NullOr(Time)),
    updatedAt: Time,
  }),
);

/** Whether the service can use the event: a type this build knows, carrying what it reads. */
function readableEvent(event: OrchestrationV2DomainEvent): boolean {
  if (carriesThread(event)) return isThreadPayload(event.payload);
  switch (event.type) {
    case "run.updated":
      return isRunPayload(event.payload);
    case "runtime-request.updated":
      return isRequestPayload(event.payload);
    case "turn-item.updated":
      // Only the cards it reads are checked further; streaming items pass on their type.
      return (
        isTurnItemPayload(event.payload) &&
        ((event.payload.type !== "secret_request" && event.payload.type !== "link_request") ||
          isCardPayload(event.payload))
      );
    default:
      return isKnownOrchestrationV2EventType(event.type);
  }
}

/** Whether the event can change what a thread needs, its count or a held completion. */
export function changesNeeds(event: OrchestrationV2DomainEvent): boolean {
  switch (event.type) {
    // Streaming text and bookkeeping that no need or count reads.
    case "message.updated":
    case "plan.updated":
    case "checkpoint-scope.created":
    case "checkpoint.captured":
    case "checkpoint.rollback-requested":
    case "context-handoff.updated":
    case "context-transfer.created":
    case "context-transfer.updated":
    case "provider-turn.updated":
    case "node.updated":
      return false;
    case "turn-item.updated":
      // Secret and link cards wait like questions; finished background work frees a completion.
      return (
        event.payload.type === "secret_request" ||
        event.payload.type === "link_request" ||
        turnItemUpdateCanEndBackgroundWork(event.payload)
      );
    default:
      return true;
  }
}

const REQUEST_LABELS = { approval: "Approval needed", input: "Question" } as const;
const PUSH_LABELS = {
  completed: "Done",
  failed: "Failed",
  approval: "Approval",
  input: "Input",
} as const;

export class NeedsYouNotifications extends Context.Service<
  NeedsYouNotifications,
  {
    /** Subjects published or resolved in the alert window, again on each change. */
    readonly subjects: Stream.Stream<NeedsYouSubjectsSnapshot>;
    /**
     * The same outside the quiet hours on this server's clock, for a browser from before
     * them, which would sound: it gets none in the night.
     */
    readonly subjectsByDay: Stream.Stream<NeedsYouSubjectsSnapshot>;
    /** Waits until events through `sequence` and the due work are recorded. */
    readonly recorded: (sequence: number) => Effect.Effect<void>;
    /** Waits until events through `sequence` are recorded and every delivery is done. */
    readonly settle: (sequence: number) => Effect.Effect<void>;
    /** Whether alerts are stuck, now and on each change, for clients' server status. */
    readonly stalled: Stream.Stream<NeedsYouStalled | null>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/agentAwareness/NeedsYouNotifications") {}

/**
 * Alerts come from committed events, read in order from a durable cursor: a run's end (a run the
 * user started, or a failure), an ask, a request, a guest's message, each recorded once as a
 * subject. Current state decides only the count, reminders, what a night left owed, when held
 * work frees a completion, and whether a subject still alerts right before each delivery.
 */
export const make = Effect.gen(function* () {
  const awareness = yield* LocalAgentAwareness.LocalAgentAwareness;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const ledger = yield* NeedsYouLedger.NeedsYouLedger;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const eventStore = yield* OrchestrationEventStore.OrchestrationEventStore;
  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
  // Every thread's current shell, for the count; kept under `serial` below.
  const shells = new Map<ThreadId, Shell>();
  // `<run id>@<epoch ms it ended>`: a failed run can run again under its id.
  const handledEnds = new Set<string>();
  const waitingThreads = new Set<ThreadId>();
  const processed = yield* SubscriptionRef.make(-1);
  // Event batches and the tick take turns.
  const serial = yield* Semaphore.make(1);
  let eventsSinceCursor = 0;
  // The cursor as the ledger holds it, where reading starts again after a failure.
  let committed = -1;
  // The first start: what began before it is history, also when a later event repeats it.
  let firstStart = 0;
  // Reads that failed since events last got through, and when the first of them failed.
  let failures = 0;
  let failingSince = 0;
  const stalled = yield* SubscriptionRef.make<NeedsYouStalled | null>(null);

  const logged = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.catchCause((cause) => Effect.logWarning(label, { cause })));

  const readShell = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.tap((shell) =>
        Effect.sync(() => {
          if (shell === null) shells.delete(threadId);
          else shells.set(threadId, shell);
        }),
      ),
    );

  /** The requests a thread waits on beside the one its shell shows. */
  const hiddenRequests = Effect.fn("NeedsYouNotifications.hiddenRequests")(function* (
    shell: Shell,
  ) {
    const shown = shell.pendingRuntimeRequest;
    if (shown === null) return [];
    const { runtimeRequests } = yield* threads.getThreadRecords(shell.id, ["runtimeRequests"], {
      runtimeRequestStatuses: ["pending"],
    });
    return runtimeRequests.flatMap((request) =>
      request.id === shown.id ? [] : (needsYouRequest(request) ?? []),
    );
  });

  const recount = Effect.gen(function* () {
    const now = yield* nowMs;
    const waiting = needsYouThreads(shells.values(), now).filter(
      ({ need, snoozed, older }) => need !== null && !snoozed && !older,
    );
    yield* awareness.setNeedsYouThreads(
      yield* Effect.forEach(waiting, ({ shell, childRequests }) =>
        hiddenRequests(shell).pipe(
          Effect.map((hidden) => ({
            id: shell.id,
            title: shell.title,
            needs: waitingNeeds(shell, childRequests, now, hidden),
          })),
        ),
      ),
    );
  });

  /** Whether the need behind a subject (or a reminder's need) is still open where it lives. */
  const needOpen = Effect.fn("NeedsYouNotifications.needOpen")(function* (
    subject: Pick<NeedsYouLedger.NewSubject, "id" | "sourceThreadId">,
    shell: Shell,
  ) {
    const needId = subject.id.startsWith("remind:") ? subject.id.slice(7) : subject.id;
    if (needId.startsWith("ask:")) {
      return (shell.openAsks ?? []).some((ask) => `ask:${ask.id}` === needId);
    }
    if (needId.startsWith("guest:")) {
      if ((shell.pendingGuestMessageCount ?? 0) === 0) return false;
      const { thread } = yield* threads.getThreadRecords(subject.sourceThreadId, []);
      return (thread.guestShare?.messages ?? []).some(
        (message) => `guest:${message.id}` === needId && message.status === "pending",
      );
    }
    if (!needId.startsWith("request:")) return true;
    const requestId = needId.slice(8);
    const records = yield* threads.getThreadRecords(
      subject.sourceThreadId,
      ["runtimeRequests", "turnItems"],
      {
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: ["secret_request", "link_request"],
        turnItemStatuses: ["waiting"],
      },
    );
    if (records.runtimeRequests.some((request) => request.id === requestId)) return true;
    const card = records.turnItems.find((item) => item.id === requestId);
    if (card === undefined) return false;
    // As in the shell: the agent waits for a secret in its run, which must still be live.
    if (card.type === "secret_request") {
      if (card.runId === null) return false;
      const { runs } = yield* threads.getThreadRecords(subject.sourceThreadId, ["runs"], {
        runIds: [card.runId],
      });
      return runs.some((run) => run.id === card.runId && ThreadManagement.isActiveRun(run));
    }
    // A link card stops waiting once the user writes in its thread again, other than a reply
    // bound to an ask, which answers that ask alone.
    const source = subject.sourceThreadId === shell.id ? shell : shells.get(subject.sourceThreadId);
    const wrote = source === undefined ? null : userWrotePastLinkCardsAt(source);
    return wrote === null || millis(wrote) <= millis(card.startedAt ?? card.updatedAt);
  });

  /** What current state says about a subject, for `subjectVerdict`. */
  const verdictOf = Effect.fn("NeedsYouNotifications.verdictOf")(function* (
    subject: NeedsYouLedger.NewSubject &
      Partial<Pick<NeedsYouLedger.StoredSubject, "heldUntil" | "state" | "superseded">>,
    knownShell?: Shell | null,
  ) {
    const now = yield* nowMs;
    const shell = knownShell === undefined ? yield* readShell(subject.threadId) : knownShell;
    if (shell === null) return { verdict: "drop" as const, shell, superseded: false };
    // An ask took the place of its run's completion; a lost question's ask took the place of the
    // failure it was raised for.
    const superseded =
      subject.source === "run" &&
      (subject.superseded === true ||
        ((yield* threads.getThreadRecords(shell.id, [])).thread.asks ?? []).some((ask) => {
          if (subject.kind === "failed") return askReplacedFailure(ask) === subject.id;
          const done = askReplacedDone(ask);
          return done?.id === subject.id && subject.at < done.until;
        }));
    const childWaits =
      subject.sourceThreadId !== shell.id ||
      ((subject.source === "run" || shell.snoozedUntil != null) &&
        childNeedsYouRequests(shells.values()).has(shell.id));
    const verdict = subjectVerdict(
      { ...subject, waiting: subject.state === "waiting" },
      { shell, needOpen: yield* needOpen(subject, shell), superseded, childWaits },
      now,
    );
    return { verdict, shell, superseded };
  });

  /** The decision to record: published to the devices that want it, held, or dropped. */
  const decide = Effect.fn("NeedsYouNotifications.decide")(function* (
    subject: NeedsYouLedger.NewSubject &
      Partial<Pick<NeedsYouLedger.StoredSubject, "heldUntil" | "state">>,
    knownShell?: Shell | null,
  ) {
    const { verdict, shell, superseded } = yield* verdictOf(subject, knownShell);
    if (verdict === "hold") return { state: "waiting" } as const;
    if (verdict === "drop") return { state: "dropped", superseded } as const;
    // Tasks delegated from another environment alert on web only; the phone counts this server's.
    const devices =
      shell === null || announcesRunEnds(shell)
        ? (yield* awareness.alertTargets(subject.kind, standsForFailure(subject))).map(
            (target) => target.deviceId,
          )
        : [];
    return {
      state: "published",
      devices,
      quiet: shell !== null && arrivedWith(subject, shell),
    } as const;
  });

  // The orchestrator checks the run again; the command id makes a repeat a no-op. A failure fails
  // the batch, which is read again.
  const stampReturn = (entry: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly end: string;
  }) =>
    threads
      .dispatch({
        type: "thread.return",
        commandId: CommandId.make(`thread-return:${entry.end}`),
        threadId: entry.threadId,
        runId: entry.runId,
      })
      .pipe(Effect.asVoid);

  /** The subjects and resolutions one batch of committed events calls for. */
  const derive = Effect.fn("NeedsYouNotifications.derive")(function* (
    events: ReadonlyArray<OrchestrationV2StoredEvent>,
    shellOf: (threadId: ThreadId) => ReturnType<typeof readShell>,
  ) {
    const subjects = new Map<string, NeedsYouLedger.NewSubject>();
    const resolve = new Set<string>();
    // What each ask takes the place of as last read, when that ended before `until`.
    const supersede = new Map<string, { readonly id: string; readonly until: number }>();
    // When each ask in `subjects` was seen open again after it last ended, for one that reopens.
    const openSeenAt = new Map<string, number>();
    // Asks that ended and opened again within this batch, such as an answer and its cancellation.
    const ended = new Set<string>();
    const reopened = new Set<string>();
    const returns: Array<{
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly end: string;
    }> = [];
    const ends: Array<string> = [];
    const owners = new Map<ThreadId, Shell>();
    const ownerOf = Effect.fn("NeedsYouNotifications.ownerOf")(function* (
      threadId: ThreadId,
      kind: "approval" | "input",
    ) {
      const thread = yield* shellOf(threadId);
      if (thread === null) return null;
      // Read the ancestors a child's request may reach.
      let parentId = thread.lineage.parentThreadId;
      for (let hop = 0; parentId !== null && hop < 16 && !owners.has(parentId); hop += 1) {
        const parent = yield* shellOf(parentId);
        if (parent === null) break;
        owners.set(parent.id, parent);
        parentId = parent.lineage.parentThreadId;
      }
      return requestOwner(thread, kind, (id) => owners.get(id));
    });
    // What started before the first start is history: a deploy alerts nothing from before it.
    const add = (subject: NeedsYouLedger.NewSubject) => {
      if (subject.at < firstStart) return;
      resolve.delete(subject.id);
      subjects.set(subject.id, subject);
    };
    const end = (id: string) => {
      subjects.delete(id);
      openSeenAt.delete(id);
      ended.add(id);
      resolve.add(id);
    };
    // A need the thread brought along is new here when it arrived, also after the first start.
    const timeSince = Effect.fnUntraced(function* (at: string, arrivedAt: string | null) {
      const time = yield* timeOf(at);
      return arrivedAt === null ? time : Math.max(time, yield* timeOf(arrivedAt));
    });
    const readAsk = Effect.fnUntraced(function* (
      threadId: ThreadId,
      ask: ThreadAsk,
      seenAt: number,
      arrivedAt: string | null,
    ) {
      const id = `ask:${ask.id}`;
      const done = askReplacedDone(ask);
      const failure = askReplacedFailure(ask);
      const changes: Array<() => void> = [];
      if (done !== undefined) changes.push(() => supersede.set(`done:${ask.id}`, done));
      if (failure !== undefined) {
        changes.push(() => supersede.set(`failure:${ask.id}`, { id: failure, until: Infinity }));
      }
      if (ask.status !== "open") return [...changes, () => end(id)];
      const subject: NeedsYouLedger.NewSubject = {
        id,
        source: "ask",
        kind: "input",
        threadId,
        sourceThreadId: threadId,
        at: yield* timeSince(ask.raisedAt, arrivedAt),
        text: ask.text,
        replaces: failure,
      };
      changes.push(() => {
        add(subject);
        if (!openSeenAt.has(id)) openSeenAt.set(id, seenAt);
        if (ended.has(id)) reopened.add(id);
      });
      return changes;
    });
    const readGuestMessage = Effect.fnUntraced(function* (
      threadId: ThreadId,
      message: GuestMessage,
      arrivedAt: string | null,
    ) {
      const id = `guest:${message.id}`;
      if (message.status !== "pending") return [() => end(id)];
      const subject: NeedsYouLedger.NewSubject = {
        id,
        source: "guest",
        kind: "input",
        threadId,
        sourceThreadId: threadId,
        at: yield* timeSince(message.submittedAt, arrivedAt),
      };
      return [() => add(subject)];
    });
    const readEvent = Effect.fn("NeedsYouNotifications.readEvent")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      const changes: Array<() => void> = [];
      const threadId = event.threadId;
      switch (event.type) {
        case "run.updated": {
          const run = event.payload;
          const status = run.status;
          if (status !== "completed" && status !== "failed") break;
          if (run.completedAt === null) break;
          const at = yield* timeOf(run.completedAt);
          // A run whose workspace preparation failed runs again under its id: each end is its
          // own, and the repeated updates of one end are not.
          const runEnd = `${run.id}@${at}`;
          if (at < firstStart || handledEnds.has(runEnd)) break;
          const shell = yield* shellOf(threadId);
          if (shell === null || !announcesRunEnds(shell)) break;
          // A failure T3 resumes is not news; if the resume does not happen, its ask alerts.
          const ended =
            status === "failed"
              ? yield* readRunEnding(threads.getThreadRecords, threadId, run.id)
              : yield* readRunEnd(threads.getThreadRecords, threadId, run.id);
          if (ended === null) break;
          const alerts =
            "ending" in ended
              ? ended.ending?.type !== "resumable"
              : ended.startedByUser && !ended.stopRequested;
          changes.push(() => {
            ends.push(runEnd);
            if (!alerts) return;
            add({
              id: status === "completed" ? `run:${run.id}` : failedRunSubjectId(run.id, at),
              source: "run",
              kind: status,
              threadId,
              sourceThreadId: threadId,
              at,
            });
            if (isTopLevel(shell)) returns.push({ threadId, runId: run.id, end: runEnd });
          });
          break;
        }
        case "runtime-request.updated": {
          const request = event.payload;
          if (request.kind === "auth_refresh") break;
          const id = `request:${request.id}`;
          if (request.status !== "pending") {
            changes.push(() => end(id));
            break;
          }
          const kind = request.kind === "user_input" ? "input" : "approval";
          const at = yield* timeOf(request.createdAt);
          const owner = yield* ownerOf(threadId, kind);
          if (owner === null) break;
          changes.push(() =>
            add({
              id,
              source: "request",
              kind,
              threadId: owner.id,
              sourceThreadId: threadId,
              at,
            }),
          );
          break;
        }
        case "turn-item.updated": {
          const item = event.payload;
          if (item.type !== "secret_request" && item.type !== "link_request") break;
          const id = `request:${item.id}`;
          if (item.status !== "waiting") {
            changes.push(() => end(id));
            break;
          }
          if (item.nodeId === null) break;
          const at = yield* timeOf(item.startedAt ?? item.updatedAt);
          const owner = yield* ownerOf(threadId, "input");
          if (owner === null) break;
          changes.push(() =>
            add({
              id,
              source: "request",
              kind: "input",
              threadId: owner.id,
              sourceThreadId: threadId,
              at,
            }),
          );
          break;
        }
        default:
          break;
      }
      return changes;
    });
    // An event is read in parts, a thread's asks and guest messages each on its own, and a part
    // changes the batch only once all of it was read. One the service cannot read, such as an ask
    // whose raise time is not a time, is skipped, and the rest of its event still counts.
    const partsOf = (event: OrchestrationV2DomainEvent) => {
      if (!carriesThread(event)) return [readEvent(event)];
      const thread = event.payload;
      if (!isTopLevel(thread)) return [];
      const seenAt = DateTime.toEpochMillis(event.occurredAt);
      const arrivedAt = thread.move?.state === "arrived" ? thread.move.at : null;
      return [
        // Asks end with any thread change, such as settling, not only with their own event.
        ...(thread.asks ?? []).map((ask) => readAsk(event.threadId, ask, seenAt, arrivedAt)),
        ...(event.type === "thread.guest-share-updated"
          ? (thread.guestShare?.messages ?? []).map((message) =>
              readGuestMessage(event.threadId, message, arrivedAt),
            )
          : []),
      ];
    };
    for (const { sequence, event } of events) {
      for (const part of partsOf(event)) {
        const changes = yield* part.pipe(
          // A read that dies on what the event holds would die again every time; a failure, such
          // as a database read, fails the batch to be read again.
          Effect.catchCauseIf(
            (cause) => !Cause.hasFails(cause) && !Cause.hasInterrupts(cause),
            (cause) => skipped(event.type, sequence, cause).pipe(Effect.as([])),
          ),
        );
        for (const change of changes) change();
      }
    }
    return {
      subjects: [...subjects.values()],
      resolve: [...resolve],
      supersede: [...supersede.values()],
      openSeenAt,
      reopened,
      returns,
      ends,
    };
  });

  /** Waiting subjects that current state now frees or drops; a hold is stamped on the tick. */
  const decideWaiting = Effect.fn("NeedsYouNotifications.decideWaiting")(function* (
    stampHolds: boolean,
  ) {
    waitingThreads.clear();
    for (const subject of yield* ledger.waiting) {
      const decision = yield* decide(subject);
      if (decision.state === "waiting") {
        waitingThreads.add(subject.threadId);
        if (stampHolds) yield* ledger.decideWaiting(subject.id, { state: "held" });
      } else {
        yield* ledger.decideWaiting(subject.id, decision);
      }
    }
  });

  const processEvents = Effect.fn("NeedsYouNotifications.processEvents")(function* (
    received: ReadonlyArray<CommittedEvent>,
  ) {
    const last = received.at(-1);
    if (last === undefined) return;
    // The cursor still moves past what is skipped, so one event cannot hold up every later one.
    const events: Array<OrchestrationV2StoredEvent> = [];
    for (const stored of received) {
      if ("event" in stored && readableEvent(stored.event)) {
        events.push(stored);
        continue;
      }
      yield* skipped(
        "event" in stored ? stored.event.type : stored.unreadableType,
        stored.sequence,
      );
    }
    // Current shells, read once per batch: decisions and the count use the same state.
    const batch = new Map<ThreadId, Shell | null>();
    const shellOf = (threadId: ThreadId) =>
      batch.has(threadId)
        ? Effect.succeed(batch.get(threadId) ?? null)
        : readShell(threadId).pipe(
            Effect.tap((shell) => Effect.sync(() => batch.set(threadId, shell))),
          );
    const changed = new Set<ThreadId>();
    for (const { event } of events) if (changesNeeds(event)) changed.add(event.threadId);
    yield* Effect.forEach(changed, shellOf, { discard: true });
    const derived = yield* derive(events, shellOf);
    // The count goes out before the alerts, which carry it.
    if (changed.size > 0) yield* recount;
    // Before the cursor passes the run; the command id makes a repeat after a crash a no-op. A
    // failed stamp fails the batch, which is read again.
    yield* Effect.forEach(derived.returns, stampReturn, { discard: true });
    // Every thread event repeats its asks: only what changes the ledger is written.
    const known = yield* ledger.known([
      ...derived.subjects.map((subject) => subject.id),
      ...derived.resolve,
      ...derived.supersede.map(({ id }) => id),
    ]);
    const decided = yield* Effect.forEach(
      derived.subjects.filter((subject) => !known.has(subject.id)),
      (subject) =>
        decide(subject, batch.get(subject.threadId)).pipe(
          Effect.map((decision) => ({ subject, decision })),
        ),
    );
    // Two things move a recorded need's time. A thread back on a host it was on before brings its
    // needs: once for each arrival, each goes out again, quietly under the same collapse id, so the
    // phone's notification opens the thread where it is now. And an ask whose text changed is a new
    // question under its old id.
    const restarted = yield* Effect.forEach(
      derived.subjects.flatMap((subject) => {
        const stored = known.get(subject.id);
        if (stored === undefined || stored.at >= subject.at) return [];
        const shell = batch.get(subject.threadId);
        const changed = shell == null || !arrivedWith(subject, shell);
        return (changed ? subject.source === "ask" : stored.state !== "resolved")
          ? [{ subject, changed }]
          : [];
      }),
      ({ subject, changed }) =>
        decide(subject, batch.get(subject.threadId)).pipe(
          Effect.map((decision) => ({ subject, decision, changed })),
        ),
    );
    const supersede = [
      ...derived.supersede.flatMap(({ id, until }) => {
        const stored = known.get(id);
        return stored?.superseded === false && stored.at < until ? [id] : [];
      }),
      // A completion whose ask came before it.
      ...decided.flatMap(({ subject, decision }) =>
        decision.state === "dropped" && decision.superseded ? [subject.id] : [],
      ),
    ];
    const resolve = derived.resolve.filter((id) => {
      const state = known.get(id)?.state;
      return state !== undefined && state !== "resolved";
    });
    // An ask whose answer was a queued reply the user cancelled is open again, also when the
    // answer and the cancellation came in this one batch: it reminds an hour from then. One
    // raised in this batch too is recorded below, and the reopen moves its time.
    const reopen = derived.subjects.flatMap((subject) => {
      const state = known.get(subject.id)?.state;
      return subject.source === "ask" &&
        !restarted.some((entry) => entry.subject.id === subject.id) &&
        (state === "resolved" || derived.reopened.has(subject.id))
        ? [{ id: subject.id, at: derived.openSeenAt.get(subject.id) ?? subject.at }]
        : [];
    });
    eventsSinceCursor += received.length;
    const relevant =
      decided.length > 0 ||
      restarted.length > 0 ||
      resolve.length > 0 ||
      supersede.length > 0 ||
      reopen.length > 0;
    // Streaming text writes nothing; a restart reads those events again, which records nothing.
    if (relevant || eventsSinceCursor >= CURSOR_WRITE_EVERY) {
      yield* ledger.record({
        cursor: last.sequence,
        subjects: decided,
        supersede,
        resolve,
        reopen,
        restart: restarted,
      });
      eventsSinceCursor = 0;
      committed = last.sequence;
    }
    for (const runEnd of derived.ends) {
      handledEnds.add(runEnd);
      if (handledEnds.size > HANDLED_END_LIMIT) {
        handledEnds.delete(handledEnds.values().next().value!);
      }
    }
    for (const { subject, decision } of decided) {
      if (decision.state === "waiting") waitingThreads.add(subject.threadId);
    }
    const waitingChanged = [...changed].some((threadId) => waitingThreads.has(threadId));
    // Recorded already: the tick decides again what this misses.
    if (waitingChanged) yield* logged("needs-you held completions failed", decideWaiting(false));
    // A batch wakes delivery only after recording a change or rechecking waits; the tick retries
    // whatever is still due.
    if (relevant || waitingChanged) yield* requestDelivery;
    // Reading again after a failure goes back to the cursor; what was recorded stays recorded.
    const through = yield* SubscriptionRef.get(processed);
    if (last.sequence > through) {
      failures = 0;
      yield* SubscriptionRef.set(processed, last.sequence);
    }
  });

  /** Reminders that came due, from current state. */
  const recordReminders = Effect.fn("NeedsYouNotifications.recordReminders")(function* (
    now: number,
  ) {
    const needs = yield* ledger.unremindedNeeds;
    const due: Array<{ readonly subject: NeedsYouLedger.NewSubject; readonly shell: Shell }> = [];
    for (const need of needs) {
      const cached = shells.get(need.threadId);
      if (cached === undefined || reminderDueAt(need.at, cached) > now) continue;
      // A snooze the events have not brought yet defers it, unrecorded, to a later tick.
      const shell = yield* readShell(need.threadId);
      if (shell === null) continue;
      const dueAt = reminderDueAt(need.at, shell);
      if (dueAt > now) continue;
      const subject: NeedsYouLedger.NewSubject = {
        id: `remind:${need.id}`,
        source: "reminder",
        kind: need.kind,
        threadId: need.threadId,
        sourceThreadId: need.sourceThreadId,
        at: dueAt,
        text:
          need.source === "ask"
            ? (subjectOpenAsk(need.id, shell)?.text ?? need.text ?? "Input")
            : need.source === "guest"
              ? "Guest message"
              : REQUEST_LABELS[need.kind === "approval" ? "approval" : "input"],
      };
      due.push({ subject, shell });
    }
    const decided = yield* Effect.forEach(due, ({ subject, shell }) =>
      decide(subject, shell).pipe(Effect.map((decision) => ({ subject, decision }))),
    );
    yield* ledger.record({
      // A thread reminds once for all that came due in it; its alert says how much more waits.
      subjects: decided.map(({ subject, decision }, index) => ({
        subject,
        decision:
          decision.state === "published" &&
          decided
            .slice(index + 1)
            .some(
              (later) =>
                later.decision.state === "published" && later.subject.threadId === subject.threadId,
            )
            ? { state: "dropped" as const }
            : decision,
      })),
      resolve: [],
    });
  });

  // Snoozes and nights end, held work ends without an event (a closed watch), reminders come due,
  // and failed deliveries are due again.
  const tick = Effect.gen(function* () {
    const now = yield* nowMs;
    yield* recount;
    // What they cannot write, such as on a full disk, holds back nothing that is already owed.
    yield* logged("needs-you held completions failed", decideWaiting(true));
    yield* logged("needs-you reminders failed", recordReminders(now));
    yield* requestDelivery;
  });

  const projectTitle = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.map(Option.match({ onNone: () => "", onSome: (project) => project.title })),
      Effect.orElseSucceed(() => ""),
    );

  const pushFor = Effect.fn("NeedsYouNotifications.pushFor")(function* (
    subject: NeedsYouLedger.NeedsYouDelivery["subject"],
    shell: Shell,
    environmentId: EnvironmentId,
  ): Effect.fn.Return<LocalAgentAwareness.NeedsYouPush> {
    const project = yield* projectTitle(shell.projectId);
    const needId = subject.id.replace(/^remind:/, "");
    const asker = shells.get(subject.sourceThreadId) ?? shell;
    const base = {
      title: shell.title,
      environmentId,
      threadId: shell.id,
      deepLink: threadDeepLink(environmentId, shell.id),
      kind: subject.kind,
      subject: {
        id: subject.id,
        source: subject.source,
        at: Math.max(subject.at, subject.heldUntil ?? 0),
        publishedAt: subject.publishedAt,
      },
      ...(isCard(asker, needId.replace(/^request:/, "")) ? { card: true as const } : {}),
      ...(standsForFailure(subject) === true ? { standsForFailure: true as const } : {}),
      // A thread has one notification, also on the host it moves to.
      collapseKey: `thread:${shell.id}`,
    };
    // A reply from the push answers this ask, so its options and why travel with it.
    const ask = subjectOpenAsk(subject.id, shell);
    const asked = ask === undefined ? {} : { askText: ask.text };
    const others = othersWaiting(
      subject.id,
      { shell, childRequests: childNeedsYouRequests(shells.values()).get(shell.id) ?? [] },
      yield* nowMs,
    );
    switch (subject.source) {
      case "ask":
        return {
          ...base,
          ...asked,
          body: ask ? askPushBody(ask, "", others) : (subject.text ?? "Input"),
        };
      case "guest":
        return { ...base, body: alertBody(`Guest message: ${project}`, others) };
      case "reminder":
        return {
          ...base,
          ...asked,
          body: ask
            ? askPushBody(ask, "Still waiting: ", others)
            : alertBody(`Still waiting: ${subject.text ?? ""}`, others),
        };
      default:
        return {
          ...base,
          body: alertBody(
            `${subject.kind === "digest" ? "" : PUSH_LABELS[subject.kind]}: ${project}`,
            others,
          ),
        };
    }
  });

  /**
   * One delivery at a time, each decided under the lock badge and Live Activity requests take,
   * right before it goes out. Without an APNs answer it goes out again a minute later: a missed
   * "your turn" costs more than a second buzz, and the collapse id folds the copies. The summary
   * after a night goes first, since what it counts needs no alert of its own.
   */
  const deliverOpen = Effect.fn("NeedsYouNotifications.deliverOpen")(function* () {
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const machine = Effect.map(serverEnvironment.getDescriptor, ({ label }) => label);
    yield* awareness.deliverSummaries({ environmentId, machine });
    while (true) {
      // One whose push token APNs dropped is owed its needs on the token it registers next.
      const unreachable = (yield* awareness.alertTargets("alarm")).flatMap(({ deviceId, token }) =>
        token === null ? [deviceId] : [],
      );
      const next = yield* ledger.nextDelivery(
        (yield* nowMs) - NEEDS_YOU_ALERT_WINDOW_MS,
        unreachable,
      );
      if (next === null) return;
      const key = {
        subjectId: next.subject.id,
        device: next.device,
        attemptedAt: next.attemptedAt,
      };
      const prepare = Effect.gen(function* () {
        // Resolved, superseded, cancelled or sent again since it was picked.
        const delivery = yield* ledger.openDelivery(key);
        if (delivery === null) return null;
        const { subject } = delivery;
        // A published completion stays published if background work starts again.
        const { verdict, shell } = yield* verdictOf({ ...subject, heldUntil: subject.publishedAt });
        if (verdict === "drop" || shell === null) return null;
        // A retry after a failed attempt has lost `quiet`; the thread's arrival still tells.
        const silent =
          delivery.quiet ||
          arrivedWith(subject, shell) ||
          (subject.replaces !== undefined &&
            (yield* ledger.accepted(subject.replaces, next.device)));
        return { push: yield* pushFor(subject, shell, environmentId), silent };
      });
      yield* ledger.settle(key, yield* awareness.deliverAlert({ device: next.device, prepare }));
    }
  });

  // One fiber delivers; a request during a run asks for one more run.
  let deliveryRequested = false;
  const deliveries = yield* makeDrainableWorker((_: void) =>
    Effect.suspend(() => {
      deliveryRequested = false;
      return logged("needs-you delivery failed", deliverOpen());
    }),
  );
  const requestDelivery = Effect.suspend(() => {
    if (deliveryRequested) return Effect.void;
    deliveryRequested = true;
    return deliveries.enqueue(undefined);
  });

  /** Loads or seeds the cursor and the shells; retried until it succeeds. */
  const initialize = Effect.gen(function* () {
    // Read before the snapshot, so nothing after the snapshot counts as history.
    const startedAt = yield* nowMs;
    const snapshot = yield* threads.getShellSnapshot();
    const seeded = yield* ledger.seedCursor({ sequence: snapshot.snapshotSequence, startedAt });
    firstStart = seeded.startedAt;
    committed = seeded.sequence;
    shells.clear();
    for (const shell of snapshot.threads) shells.set(shell.id, shell);
    yield* recount;
    // A completion still held after an outage keeps waiting; this is when it was last seen held.
    yield* decideWaiting(true);
    yield* SubscriptionRef.set(processed, seeded.sequence);
  });

  const subjects: NeedsYouNotifications["Service"]["subjects"] = Stream.unwrap(
    Effect.gen(function* () {
      yield* ledger.ready;
      const changes = yield* PubSub.subscribe(ledger.changes);
      return Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(changes)).pipe(
        Stream.mapEffect(() =>
          nowMs.pipe(
            Effect.flatMap((now) => ledger.recent(now - NEEDS_YOU_ALERT_WINDOW_MS)),
            Effect.map((recent) => ({ subjects: recent })),
            // Never sent as no subjects: the change that signalled it may be the last one before
            // its alert expires.
            Effect.tapError((cause) =>
              Effect.logWarning("needs-you subjects read failed", { cause }),
            ),
            // oxlint-disable-next-line t3code/no-unbounded-retry -- a subscriber must get this change's subjects; its unsubscribe interrupts the retry
            Effect.retry(RETRY),
            Effect.orDie,
          ),
        ),
      );
    }),
  );

  /**
   * Reads committed events from the cursor, one batch at a time. A batch that fails stops the
   * stream before anything after it is recorded; reading starts again from the cursor, so no
   * batch is ever skipped, and the tick keeps running meanwhile.
   */
  const consume = Effect.suspend(() => {
    eventsSinceCursor = 0;
    // Rows this build cannot decode, such as a newer build's after a downgrade, come back to be
    // skipped instead of failing the read every time.
    return Stream.runForEachArray(threads.streamDomainEventsAfter(committed), (batch) =>
      serial.withPermit(
        Effect.gen(function* () {
          const events = batch.filter(
            (element): element is CommittedEvent => !("caughtUp" in element),
          );
          yield* processEvents(events);
          // The replay caught up: reading works again, also where nothing new happened to read.
          if (events.length < batch.length) failures = 0;
        }),
      ),
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.gen(function* () {
            if (failures === 0) failingSince = yield* nowMs;
            failures += 1;
            yield* Effect.logWarning("needs-you events failed; reading again from the cursor", {
              cause,
            });
            return yield* Effect.fail(cause);
          }),
    ),
    // oxlint-disable-next-line t3code/no-unbounded-retry -- background consumer: it resumes from its cursor until the service fiber is interrupted, and `stalled` reports the outage
    Effect.retry(RETRY),
  );

  const ticks = Effect.forever(
    Effect.sleep(TICK_MS).pipe(
      Effect.andThen(serial.withPermit(logged("needs-you tick failed", tick))),
    ),
  );

  // The newest events the watch saw unread, oldest first, with when it first saw each.
  let unread: Array<{ readonly sequence: number; readonly seenAt: number }> = [];
  // When the watch first failed to read the newest event, while it still fails.
  let blindSince: number | null = null;
  // While alerts are stuck: since when, and for each device sent the alarm when it is due next and
  // how many sends in a row APNs did not answer. Keyed by device, so a new token doesn't reset it.
  // APNs refusing a token bars only that token, so the device's next token still gets it.
  let alarm: {
    readonly since: number;
    readonly due: Map<string, { readonly at: number; readonly misses: number }>;
    readonly refused: Set<string>;
  } | null = null;

  /** Straight to the devices, past the ledger and the lock, which the stuck service may hold. */
  const sendAlarm = Effect.fn("NeedsYouNotifications.sendAlarm")(function* () {
    const current = alarm;
    if (current === null) return;
    const { environmentId, label } = yield* serverEnvironment.getDescriptor;
    const minutes = Math.max(1, Math.round(((yield* nowMs) - current.since) / 60_000));
    const hours = Math.round(minutes / 60);
    const stuckFor =
      minutes < 120
        ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}`
        : `${hours} ${hours === 1 ? "hour" : "hours"}`;
    const push: LocalAgentAwareness.NeedsYouPush = {
      title: "Alerts are stuck",
      body: `Alerts from ${label} stopped ${stuckFor} ago. Threads may be waiting for you.`,
      environmentId,
      threadId: "",
      deepLink: "/",
      kind: "alarm",
      collapseKey: "needs-you-stalled",
    };
    for (const { deviceId, token } of yield* awareness.alertTargets("alarm")) {
      // The watch may have cleared it while APNs held the send to an earlier device.
      if (alarm !== current) return;
      if (token === null) continue;
      const due = current.due.get(deviceId);
      if (current.refused.has(token) || (due !== undefined && due.at > (yield* nowMs))) continue;
      // Without an APNs answer it goes to that device again, backing off; the collapse id folds
      // the copies. A device that stopped wanting it was not sent it, and is asked again next time.
      const outcome = yield* awareness.deliverAlarm({ token, push });
      if (outcome === "gone") continue;
      if (outcome === "rejected") {
        current.refused.add(token);
        continue;
      }
      const misses = outcome === "failed" ? (due?.misses ?? 0) + 1 : 0;
      const wait =
        misses === 0 ? ALARM_REPEAT_MS : Math.min(TICK_MS * 2 ** (misses - 1), ALARM_RETRY_MAX_MS);
      current.due.set(deviceId, { at: (yield* nowMs) + wait, misses });
    }
  });

  // One fiber sends alarms, so the watch never waits on APNs; a request during a send asks for
  // one more.
  let alarmRequested = false;
  const alarms = yield* makeDrainableWorker((_: void) =>
    Effect.suspend(() => {
      alarmRequested = false;
      return logged("needs-you alarm failed", sendAlarm());
    }),
  );
  const requestAlarm = Effect.suspend(() => {
    if (alarmRequested) return Effect.void;
    alarmRequested = true;
    return alarms.enqueue(undefined);
  });

  /**
   * Watches the event reading from outside it: alerts are stuck once an event waited unread for
   * ten minutes, the newest event could not be read for as long, or reading failed five times in
   * a row. It alarms each device once, again only when the stall lasts hours, and clears itself
   * once nothing waits unread and reading works again.
   */
  const watch = Effect.fn("NeedsYouNotifications.watch")(function* () {
    const now = yield* nowMs;
    const latest = yield* eventStore.latestAgentSequence().pipe(
      Effect.timeout(WATCH_READ_TIMEOUT),
      Effect.catchCause((cause) =>
        Effect.logWarning("needs-you watch could not read the newest event", { cause }).pipe(
          Effect.as(null),
        ),
      ),
    );
    // Read after the query, which can take seconds: reading may have caught up meanwhile.
    const through = yield* SubscriptionRef.get(processed);
    unread = unread.filter((entry) => entry.sequence > through);
    if (latest === null) {
      blindSince ??= now;
    } else {
      blindSince = null;
      if (latest > (unread.at(-1)?.sequence ?? through)) {
        unread.push({ sequence: latest, seenAt: now });
      }
    }
    if (alarm === null) {
      const behindSince = Math.min(unread[0]?.seenAt ?? now, blindSince ?? now);
      const since = Math.min(
        now - behindSince >= STALL_AFTER_MS ? behindSince : Infinity,
        failures >= STALL_FAILURES ? failingSince : Infinity,
      );
      if (since === Infinity) return;
      alarm = { since, due: new Map(), refused: new Set() };
      const stalledSince = DateTime.formatIso(DateTime.makeUnsafe(since));
      yield* SubscriptionRef.set(stalled, { since: stalledSince });
      yield* Effect.logWarning("needs-you alerts are stuck", {
        since: stalledSince,
        readThrough: through,
        latest,
        failures,
      });
    } else if (unread.length === 0 && blindSince === null && failures < STALL_FAILURES) {
      alarm = null;
      yield* SubscriptionRef.set(stalled, null);
      yield* Effect.logInfo("needs-you alerts caught up");
      return;
    }
    yield* requestAlarm;
  });

  const watching = Effect.forever(
    Effect.sleep(TICK_MS).pipe(Effect.andThen(logged("needs-you watch failed", watch()))),
  );

  const recorded = Effect.fn("NeedsYouNotifications.recorded")(function* (sequence: number) {
    yield* SubscriptionRef.changes(processed).pipe(
      Stream.takeUntil((through) => through >= sequence),
      Stream.runDrain,
    );
    // A tick under way finishes first.
    yield* serial.withPermit(Effect.void);
  });

  return NeedsYouNotifications.of({
    subjects,
    subjectsByDay: subjects.pipe(
      Stream.filterEffect(() =>
        nowMs.pipe(Effect.map((now) => !isQuietAt({ enabled: true }, now))),
      ),
    ),
    recorded,
    settle: Effect.fn("NeedsYouNotifications.settle")(function* (sequence: number) {
      yield* recorded(sequence);
      yield* deliveries.drain;
    }),
    stalled: SubscriptionRef.changes(stalled),
    start: forkParked(
      Effect.gen(function* () {
        yield* initialize.pipe(
          Effect.tapError((cause) => Effect.logWarning("needs-you start failed", { cause })),
          // oxlint-disable-next-line t3code/no-unbounded-retry -- needs-you cannot run before it seeds; the parked service fiber's interruption ends it
          Effect.retry(RETRY),
        );
        yield* ledger.markReady;
        yield* requestDelivery;
        yield* Effect.all([consume, ticks], { concurrency: "unbounded", discard: true });
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("needs-you stopped", { cause }))),
    ).pipe(Effect.andThen(forkParked(watching))),
  });
});

export const layer = Layer.effect(
  NeedsYouNotifications,
  make.pipe(Effect.tap((notifications) => notifications.start)),
);
