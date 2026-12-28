import {
  EnvironmentId,
  RunId,
  ThreadId,
  RuntimeRequestId,
  ThreadAskId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createInboxReturnTracker,
  isThreadWorking,
  askOptions,
  shownAsk,
  sortInboxThreadsByReturn,
  inboxReturnTime,
  sortThreadsByNeed,
  threadNeedLabel,
  threadNeedsYou,
  threadWaitingNeeds,
  splitOlderNeeds,
  threadsNeedingYou,
} from "./threadInbox.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { dismissAsks } from "./threadShellUpdates.ts";
import { resolveThreadListStatus } from "./threadStatus.ts";
import * as DateTime from "effect/DateTime";

const environmentId = EnvironmentId.make("environment-1");

function thread(id: string, working: boolean) {
  return {
    id: ThreadId.make(id),
    environmentId,
    createdAt: "2026-06-01T00:00:00.000Z",
    unsettledAt: null,
    latestRun: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    runtime: working
      ? {
          status: "running" as const,
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-06-01T00:00:00.000Z",
        }
      : null,
  };
}

describe("createInboxReturnTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });
  it("stamps a thread when it stops working, but never on the first observation", () => {
    const tracker = createInboxReturnTracker();
    const first = tracker.observe([thread("a", true), thread("b", false)]);
    expect(first.returnedAt(thread("a", true))).toBeUndefined();
    expect(first.returnedAt(thread("b", false))).toBeUndefined();

    const held = tracker.observe([thread("a", false), thread("b", false)]);
    vi.advanceTimersByTime(2_000);
    const second = tracker.observe([thread("a", false), thread("b", false)]);
    expect(second.returnedAt(thread("a", false))).toBeDefined();
    expect(second.returnedAt(thread("b", false))).toBeUndefined();
    expect(tracker.returnedAt(thread("a", false))).toBe(second.returnedAt(thread("a", false)));
    // An earlier observation keeps its answer, so lists built from it stay valid.
    expect(held.isWorking(thread("a", false))).toBe(true);
    expect(held.returnedAt(thread("a", false))).toBeUndefined();
  });

  it("holds only placement, then expires and notifies without another shell event", () => {
    const tracker = createInboxReturnTracker();
    const notify = vi.fn();
    const unsubscribe = tracker.subscribe(notify);
    tracker.observe([thread("a", true)]);
    tracker.observe([thread("a", false)]);
    expect(isThreadWorking(thread("a", false))).toBe(false);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    vi.advanceTimersByTime(1_999);
    tracker.observe([thread("a", false)]);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    expect(tracker.returnedAt(thread("a", false))).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(tracker.isWorking(thread("a", false))).toBe(false);
    expect(tracker.returnedAt(thread("a", false))).toBe(12_000);
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("lets a thread that stops working with an open ask leave Working at once", () => {
    const tracker = createInboxReturnTracker();
    tracker.observe([thread("a", true)]);
    const asking = {
      ...thread("a", false),
      openAsks: [
        {
          id: ThreadAskId.make("ask"),
          source: { type: "turn_end" as const, runId: RunId.make("run-1") },
          text: "Delete the leftover dirs?",
          raisedAt: "2026-06-01T00:01:00.000Z",
        },
      ],
    };
    tracker.observe([asking]);
    expect(tracker.isWorking(asking)).toBe(false);
  });

  it("cancels a transient return on resume and grants a fresh grace after the next finish", () => {
    const tracker = createInboxReturnTracker();
    tracker.observe([thread("a", false)]);
    expect(tracker.isWorking(thread("a", false))).toBe(false);
    tracker.observe([thread("a", true)]);
    expect(tracker.isWorking(thread("a", true))).toBe(true);
    tracker.observe([thread("a", false)]);
    vi.advanceTimersByTime(1_500);
    tracker.observe([thread("a", true)]);
    vi.advanceTimersByTime(1_000);
    expect(tracker.returnedAt(thread("a", true))).toBeUndefined();
    tracker.observe([thread("a", false)]);
    vi.advanceTimersByTime(1_999);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    vi.advanceTimersByTime(1);
    expect(tracker.returnedAt(thread("a", false))).toBe(14_500);
  });

  it.each([
    { hasPendingApprovals: true },
    { runtime: thread("a", true).runtime, pendingGuestMessageCount: 1 },
    { pinnedAt: "2026-06-01T00:00:01Z" },
  ])("ends a grace immediately for attention or manual placement: %j", (change) => {
    const tracker = createInboxReturnTracker();
    tracker.observe([thread("a", true)]);
    tracker.observe([thread("a", false)]);
    tracker.observe([{ ...thread("a", false), ...change }]);
    expect(tracker.isWorking(thread("a", false))).toBe(false);
    expect(tracker.returnedAt(thread("a", false))).toBe(10_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps manual placement until the next return, even above a thread moved to the top", () => {
    const moved = {
      ...thread("moved", false),
      activeOrderKey: "t",
      activeOrderAt: "2026-06-02T00:00:00Z",
    };
    const top = { ...moved, id: ThreadId.make("top"), activeOrderKey: "0n" };
    const middle = thread("middle", false);
    expect(sortInboxThreadsByReturn([moved, middle, top])).toEqual([top, middle, moved]);

    const returned = {
      ...moved,
      latestRun: {
        runId: RunId.make("next"),
        status: "completed" as const,
        assistantMessageId: null,
        requestedAt: "2026-06-02T01:00:00Z",
        startedAt: "2026-06-02T01:00:00Z",
        completedAt: "2026-06-02T01:00:01Z",
      },
    };
    expect(sortInboxThreadsByReturn([middle, top, returned])).toEqual([returned, top, middle]);

    const tracker = createInboxReturnTracker();
    vi.setSystemTime(Date.parse(returned.latestRun.completedAt) + 100);
    tracker.observe([{ ...moved, ...thread("moved", true) }]);
    tracker.observe([returned]);
    vi.advanceTimersByTime(2_000);
    expect(tracker.returnedAt(returned)).toBe(Date.parse(returned.latestRun.completedAt));

    // A move after the return wins, even when its server stamp reads older than the return.
    tracker.observe([{ ...returned, activeOrderAt: "2026-06-02T01:00:00Z" }]);
    expect(tracker.returnedAt(returned)).toBeUndefined();
  });

  it("stamps only stable returns and sorts them in their actual return order", () => {
    const tracker = createInboxReturnTracker();
    const a = { ...thread("a", false), createdAt: "1970-01-01T00:00:00Z" };
    const b = { ...thread("b", false), createdAt: "1970-01-01T00:00:00Z" };
    tracker.observe([thread("a", true), thread("b", true)]);
    tracker.observe([a, thread("b", true)]);
    vi.advanceTimersByTime(500);
    tracker.observe([a, b]);
    vi.advanceTimersByTime(1_500);
    expect(tracker.returnedAt(a)).toBe(12_000);
    expect(tracker.returnedAt(b)).toBeUndefined();
    vi.advanceTimersByTime(500);
    expect(sortInboxThreadsByReturn([a, b], tracker.returnedAt).map((entry) => entry.id)).toEqual([
      "b",
      "a",
    ]);
  });

  it.each([
    ["completes", "completed", false],
    ["fails", "failed", true],
  ] as const)(
    "stamps a run the user did not start only when it fails, not when it %s",
    (_, status, stamped) => {
      const tracker = createInboxReturnTracker();
      const wake = (working: boolean) => ({
        ...thread("wake", working),
        latestRunStartedByUser: false,
        latestRun: {
          runId: RunId.make("run:wake"),
          status: working ? ("running" as const) : status,
          requestedAt: null,
          startedAt: null,
          completedAt: null,
          assistantMessageId: null,
        },
      });
      tracker.observe([wake(true)]);
      tracker.observe([wake(false)]);
      vi.advanceTimersByTime(2_000);
      expect(tracker.observe([wake(false)]).returnedAt(wake(false)) !== undefined).toBe(stamped);
    },
  );
});

describe("inboxReturnTime", () => {
  it.each([
    ["a run the user started", true, "completed", Date.parse("2026-06-01T03:00:00.000Z")],
    [
      "a quiet run, from the user's last message",
      false,
      "completed",
      Date.parse("2026-06-01T01:00:00.000Z"),
    ],
    ["a failed quiet run", false, "failed", Date.parse("2026-06-01T03:00:00.000Z")],
  ] as const)("places %s", (_, latestRunStartedByUser, status, expected) => {
    expect(
      inboxReturnTime({
        ...thread("thread", false),
        latestUserAuthoredMessageAt: "2026-06-01T01:00:00.000Z",
        latestRunStartedByUser,
        latestRun: {
          runId: RunId.make("run:latest"),
          status,
          requestedAt: "2026-06-01T02:00:00.000Z",
          startedAt: "2026-06-01T02:00:00.000Z",
          completedAt: "2026-06-01T03:00:00.000Z",
          assistantMessageId: null,
        },
      }),
    ).toBe(expected);
  });

  it("orders by the server's return time, through quiet runs, reloads and observed returns", () => {
    // The user's run ended at 02:30; a wake ran after it and ended at 03:00.
    const quietAfterMine = {
      ...thread("thread", false),
      latestUserAuthoredMessageAt: "2026-06-01T01:00:00.000Z",
      returnedAt: "2026-06-01T02:30:00.000Z",
      latestRunStartedByUser: false,
      latestRun: {
        runId: RunId.make("run:wake"),
        status: "completed" as const,
        requestedAt: "2026-06-01T02:50:00.000Z",
        startedAt: "2026-06-01T02:50:00.000Z",
        completedAt: "2026-06-01T03:00:00.000Z",
        assistantMessageId: null,
      },
    };
    expect(inboxReturnTime(quietAfterMine)).toBe(Date.parse("2026-06-01T02:30:00.000Z"));
    expect(inboxReturnTime(quietAfterMine, () => Date.parse("2026-06-01T03:00:01.000Z"))).toBe(
      Date.parse("2026-06-01T02:30:00.000Z"),
    );
  });
});

describe("sortInboxThreadsByReturn", () => {
  const at = (hour: number) => `2026-06-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
  const ran = (hour: number) => ({
    runId: RunId.make(`run-${hour}`),
    status: "completed" as const,
    assistantMessageId: null,
    requestedAt: at(hour),
    startedAt: at(hour),
    completedAt: at(hour),
  });
  const group = { id: "group", name: "Group" };

  it("holds a group at the place its origin had when the group formed", () => {
    // A move saved before the origin's last return no longer holds.
    const origin = {
      ...thread("origin", false),
      createdAt: at(9),
      latestRun: ran(11),
      activeOrderKey: "m",
      activeOrderAt: at(10),
      group,
    };
    const other = { ...thread("other", false), createdAt: at(10) };
    const child = { ...thread("child", false), createdAt: at(12), group };
    const order = (threads: (typeof origin | typeof other)[]) =>
      sortInboxThreadsByReturn(threads).map((entry) => entry.id);
    expect(order([origin, other, child])).toEqual(["origin", "child", "other"]);
    // The origin's next run neither lifts it above a newer row nor drops it to its creation.
    const newer = { ...thread("newer", false), createdAt: at(13) };
    expect(order([{ ...origin, latestRun: ran(14) }, other, child, newer])).toEqual([
      "newer",
      "origin",
      "child",
      "other",
    ]);
    const idle = { ...origin, id: ThreadId.make("idle"), latestRun: null, activeOrderKey: null };
    expect(order([idle, other, child])).toEqual(["other", "idle", "child"]);
  });
});

describe("resolveThreadListStatus", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };
  const idle = { hasPendingApprovals: false, hasPendingUserInput: false, runtime: null };

  it("prioritizes awaiting input over a running runtime, below approval", () => {
    expect(
      resolveThreadListStatus({
        ...idle,
        hasPendingUserInput: true,
        runtime,
        blockedOnThreadWait: true,
      }),
    ).toBe("input");
    expect(
      resolveThreadListStatus({
        ...idle,
        hasPendingApprovals: true,
        hasPendingUserInput: true,
        blockedOnThreadWait: true,
        runtime,
      }),
    ).toBe("approval");
  });

  it("reports worktree setup as preparing, and failed only while the latest run failed", () => {
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "preparing" as const },
      }),
    ).toBe("preparing");
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe("failed");
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "completed" as const, lastError: "persisted" },
      }),
    ).toBe("ready");
    expect(
      resolveThreadListStatus({
        ...idle,
        runtime: { ...runtime, status: "idle" as const, lastError: "persisted" },
      }),
    ).toBe("waiting");
  });
});

describe("threadNeedsYou", () => {
  const none = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    openAsks: [],
  };
  const request = (card?: "secret" | "link") => ({
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request"),
      kind: card === undefined ? ("command" as const) : ("user_input" as const),
      createdAt: DateTime.makeUnsafe("2026-06-01T00:02:00.000Z"),
      ...(card === undefined ? {} : { card }),
    },
  });
  const ask = (id: string, type: "turn_end" | "page", raisedAt: string) => ({
    id: ThreadAskId.make(id),
    source:
      type === "page"
        ? { type, renderId: `render:${id}` }
        : { type, runId: RunId.make(`run:${id}`) },
    text: `Ask ${id}`,
    raisedAt,
  });
  const asks = [
    ask("page", "page", "2026-06-01T00:05:00.000Z"),
    ask("turn", "turn_end", "2026-06-01T00:03:00.000Z"),
  ];

  it("explains an ask's options from the thread, and names them until it loads", () => {
    const asked = {
      ...ask("turn", "turn_end", "2026-06-01T00:03:00.000Z"),
      options: ["Yes", "No"],
    };
    const choices = [
      { id: "2", label: "No", description: "Nothing ships." },
      { id: "1", label: "Yes", description: "It goes out now.", recommended: true },
    ];
    expect(askOptions(asked, undefined)).toEqual([{ label: "Yes" }, { label: "No" }]);
    expect(askOptions(asked, [{ id: asked.id, choices }])).toEqual([choices[1], choices[0]]);
  });

  it("names a stopped agent's question in the list, and how many it asked", () => {
    const label = (count: number) =>
      threadNeedLabel(
        threadNeedsYou({
          ...none,
          hasPendingUserInput: true,
          source: {
            pendingRuntimeRequest: {
              ...request().pendingRuntimeRequest,
              kind: "user_input",
              question: { text: "Which sensor first?", count },
            },
          },
        })!,
      );
    expect([label(1), label(2)]).toEqual([
      "Which sensor first?",
      "2 questions: Which sensor first?",
    ]);
  });

  it.each([
    ["nothing", none, null],
    [
      "an approval before any ask",
      { ...none, hasPendingApprovals: true, openAsks: asks, source: request() },
      { kind: "approval", text: null, since: "2026-06-01T00:02:00.000Z" },
    ],
    [
      "a question",
      { ...none, hasPendingUserInput: true, pendingUserInputAt: "2026-06-01T00:04:00.000Z" },
      { kind: "question", text: null, since: "2026-06-01T00:04:00.000Z" },
    ],
    [
      "a secret card as a request",
      { ...none, hasPendingUserInput: true, source: request("secret") },
      { kind: "request", text: null, since: "2026-06-01T00:02:00.000Z" },
    ],
    [
      "a subagent's request",
      { ...none, pendingSubagentRequest: "approval" as const },
      { kind: "subagent", text: null, since: null },
    ],
    [
      "a guest's message, from when the oldest waiting one was sent",
      {
        ...none,
        pendingGuestMessageCount: 2,
        source: { pendingRuntimeRequest: null, pendingGuestMessageAt: "2026-06-01T00:01:00.000Z" },
      },
      { kind: "guest", text: null, since: "2026-06-01T00:01:00.000Z" },
    ],
    [
      "the oldest ask",
      { ...none, openAsks: asks },
      { kind: "turn_end", text: "Ask turn", since: "2026-06-01T00:03:00.000Z", ask: asks[1] },
    ],
  ] as const)("reports %s", (_, shell, need) => {
    expect(threadNeedsYou(shell)).toEqual(need);
  });

  it("ends the ask on screen and shows the next, never one the thread's own question hides", () => {
    const next = dismissAsks({ askId: shownAsk({ ...none, openAsks: asks })!.id })(
      { ...v2ThreadShell, openAsks: asks },
      DateTime.makeUnsafe("2026-06-01T00:06:00.000Z"),
      false,
    );
    expect(shownAsk({ ...none, openAsks: next.openAsks ?? [] })?.text).toBe("Ask page");
    expect(shownAsk({ ...none, hasPendingUserInput: true, openAsks: asks })).toBeNull();
  });

  it("orders the thread waiting longest first, and needs without a start after dated ones", () => {
    const shell = (
      id: string,
      updatedAt: string,
      fields: Partial<Parameters<typeof threadNeedsYou>[0]>,
    ) => ({
      ...none,
      ...fields,
      id: ThreadId.make(id),
      environmentId,
      updatedAt,
    });
    const threads = [
      // An older server sends no guest message time.
      shell("guest-undated", "2026-06-01T00:09:00.000Z", { pendingGuestMessageCount: 1 }),
      shell("page", "2026-06-01T00:01:00.000Z", { openAsks: [asks[0]!] }),
      shell("subagent", "2026-06-01T00:08:00.000Z", { pendingSubagentRequest: "approval" }),
      shell("question", "2026-06-01T00:00:00.000Z", {
        hasPendingUserInput: true,
        pendingUserInputAt: "2026-06-01T00:04:00.000Z",
      }),
      shell("turn", "2026-06-01T00:07:00.000Z", { openAsks: asks }),
      shell("guest", "2026-06-01T00:06:00.000Z", {
        pendingGuestMessageCount: 1,
        source: { pendingRuntimeRequest: null, pendingGuestMessageAt: "2026-06-01T00:02:00.000Z" },
      }),
    ];
    expect(sortThreadsByNeed(threads).map((thread) => thread.id)).toEqual([
      "guest",
      "turn",
      "question",
      "page",
      "subagent",
      "guest-undated",
    ]);
    // The count everywhere: the same order, without snoozed threads and threads that need nothing.
    const snoozed = {
      ...shell("snoozed", "2026-06-01T00:00:00.000Z", { openAsks: [asks[0]!] }),
      snoozedAt: "2026-06-01T00:05:00.000Z",
      snoozedUntil: "2026-06-02T00:00:00.000Z",
    };
    const idle = shell("idle", "2026-06-01T00:00:00.000Z", {});
    expect(
      threadsNeedingYou([...threads, snoozed, idle], { now: "2026-06-01T01:00:00.000Z" }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["guest", "turn", "question", "page", "subagent", "guest-undated"]);
    // A week on, only questions count as older. A snooze starts their week again, and one new
    // question keeps its thread.
    const fresh = shell("fresh", "2026-06-01T00:00:00.000Z", {
      openAsks: [asks[0]!, { ...asks[1]!, raisedAt: "2026-06-08T12:00:00.000Z" }],
    });
    const later = { now: "2026-06-08T18:00:00.000Z" };
    expect(threadsNeedingYou([...threads, snoozed, fresh], later).map(({ id }) => id)).toEqual([
      "guest",
      "fresh",
      "snoozed",
      "subagent",
      "guest-undated",
    ]);
    expect(
      splitOlderNeeds(sortThreadsByNeed([...threads, fresh]), later).older.map(({ id }) => id),
    ).toEqual(["turn", "question", "page"]);
  });

  it("dates the first guest's message, and the others by the thread's last change", () => {
    const guests = {
      ...thread("guests", false),
      updatedAt: "2026-06-02T01:00:00.000Z",
      pendingGuestMessageCount: 2,
    };
    const source = {
      pendingRuntimeRequest: null,
      pendingGuestMessageAt: "2026-06-01T15:00:00.000Z",
    };
    const needs = threadWaitingNeeds({ ...guests, source }, Date.parse("2026-06-02T08:00:00.000Z"));
    expect(needs.map(({ since }) => since)).toEqual([
      Date.parse("2026-06-01T15:00:00.000Z"),
      Date.parse("2026-06-02T01:00:00.000Z"),
    ]);
  });
});
