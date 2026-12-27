import { EnvironmentId, MessageId, RunId, ThreadAskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type ThreadAsk } from "@t3tools/contracts/threadAsks";
import { type ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import { presentThreadShell } from "../state/models.ts";
import { v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import {
  makePageSelectionStore,
  type OutgoingPageMessage,
  selectedOnPage,
  sendSelections,
  unsentSelections,
} from "../state/pageSelections.ts";
import type { HtmlRenderPick } from "./host.ts";
import { pagePartsState, type PagePartsInput } from "./parts.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-12-25T${time}:00.000Z`);
const runId = RunId.make("run-1");

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}) {
  return presentThreadShell(EnvironmentId.make("environment-1"), {
    ...v2ThreadShell,
    providerInstanceId: ProviderInstanceId.make("codex"),
    updatedAt: at("19:41"),
    ...overrides,
  });
}
const running = {
  status: "running",
  latestRunId: runId,
  activeRunId: runId,
  latestRunStartedAt: at("19:00"),
  activityRunStatus: "running",
  activityRunStartedAt: at("19:00"),
} as const;

const inbox: ThreadAsk = {
  id: ThreadAskId.make("inbox"),
  source: { type: "turn_end", runId },
  text: "Which inbox should I build?",
  why: "All three hold the same 40 mails.",
  choices: [
    { id: "1", label: "Dense list" },
    { id: "2", label: "Timeline", description: "Your day as one line", recommended: true },
  ],
  raisedAt: "2026-12-25T19:40:00.000Z",
  status: "open",
};

const state = (overrides: Partial<PagePartsInput> = {}) =>
  pagePartsState({
    placed: { status: true, asks: ["inbox"], changes: [], decisions: [], picks: [] },
    thread: shell(),
    asks: [inbox],
    objections: undefined,
    messages: [],
    outgoing: [],
    selections: makePageSelectionStore().read("thread"),
    connected: true,
    time: (iso) => iso.slice(11, 16),
    resolve: mSource,
    ...overrides,
  });

/** What the user selects in a page, and the message T3's bar sends for it. */
async function select(ask: ThreadAsk, pick: HtmlRenderPick) {
  const page = { renderId: "status", attachmentId: "status-1", title: "Status" };
  const thread = { asks: [ask], objections: undefined, messages: [], outgoing: [] };
  const none = makePageSelectionStore().read("thread");
  const selections = selectedOnPage({ ...thread, selections: none }, page, pick);
  const outgoing: Array<OutgoingPageMessage> = [];
  await sendSelections(
    unsentSelections({ ...thread, selections }, mSource),
    selections,
    mSource,
    async (message) => {
      outgoing.push({ ...message, messageId: MessageId.make("sent") });
    },
    () => {},
  );
  return { selections, outgoing };
}

describe("status", () => {
  const status = (overrides: Partial<OrchestrationV2ThreadShell>, connected = true) =>
    state({ thread: shell(overrides), connected }).status.text;
  const openAsks = [inbox];

  it("tells an agent that asked and went on from one that waits for the user", () => {
    expect(status({ ...running, openAsks })).toBe("Needs you · since 19:40");
    expect(status({ openAsks })).toBe("The agent has stopped and needs you · since 19:40");
    // A question or an approval holds the run open, but nothing happens until it is answered.
    expect(
      status({
        ...running,
        status: "waiting",
        activityRunStatus: "waiting",
        pendingRuntimeRequest: {
          id: "request-1" as never,
          kind: "command_approval" as never,
          createdAt: at("19:30"),
        } as never,
      }),
    ).toBe("The agent has stopped and needs you · since 19:30");
  });

  it("follows the run, and never passes old state off as current", () => {
    expect(status(running)).toBe("Working · since 19:00");
    expect(
      status({ status: "completed", latestRunId: runId, latestRunCompletedAt: at("19:20") }),
    ).toBe("Done · since 19:20");
    // Its turn is over, but work it started brings it back.
    expect(status({ status: "idle", latestRunId: runId, latestRunCompletedAt: at("19:20") })).toBe(
      "Waiting · since 19:20",
    );
    expect(status({ ...running, openAsks }, false)).toBe("Offline · last update 19:41");
  });
});

describe("ask", () => {
  const ask = (overrides: Partial<PagePartsInput> = {}) => state(overrides).asks.inbox;

  it("offers its options and You decide, and marks what the user selected", async () => {
    expect(ask()).toMatchObject({
      state: "open",
      background: "All three hold the same 40 mails.",
      choices: [
        { label: "Dense list", picked: false },
        { label: "Timeline", recommended: "Recommended" },
        { id: "decide", label: "You decide" },
      ],
    });
    // The next version of the page draws from the same selection.
    const { selections } = await select(inbox, { askId: "inbox", choiceId: "2" });
    expect(ask({ selections })).toMatchObject({ state: "open", picked: ["Timeline"] });
  });

  it("follows the answer from the outbox to the agent, on every device", async () => {
    const { outgoing } = await select(inbox, { askId: "inbox", choiceId: "2" });
    expect(ask({ outgoing })).toMatchObject({
      state: "closed",
      outcome: "You: Timeline. Sending…",
      picked: ["Timeline"],
    });
    expect(ask({ outgoing, connected: false })).toMatchObject({
      outcome: "You: Timeline. It goes out once T3 is connected.",
    });
    const refused = outgoing.map((message) => ({ ...message, refused: true }));
    expect(ask({ outgoing: refused })).toMatchObject({
      state: "closed",
      outcome: "You: Timeline. Not delivered.",
      picked: ["Timeline"],
    });
    const answered = { ...inbox, status: "answered" as const, answeredBy: MessageId.make("m") };
    expect(ask({ asks: [{ ...answered, answer: { choiceIds: ["2"] } }] })).toMatchObject({
      outcome: "You: Timeline. Sent to the agent.",
      picked: ["Timeline"],
    });
    expect(ask({ asks: [answered] })).toMatchObject({ outcome: "You answered this." });
    expect(ask({ asks: [{ ...inbox, status: "withdrawn" }] })).toMatchObject({
      outcome: "The agent no longer needs an answer.",
    });
    // An answer to the question this one replaced is not an answer to this one.
    expect(ask({ outgoing, asks: [{ ...inbox, text: "Delete it?" }] })?.state).toBe("open");
  });

  it("says what the message said, whatever this device has drafted or the ask offers now", async () => {
    const { choices: _choices, ...note } = inbox;
    const written = await select(note, { askId: "inbox", text: "Monday" });
    const { selections } = await select(note, { askId: "inbox", text: "Friday" });
    const answered = (message: OutgoingPageMessage, overrides: Partial<ThreadAsk>) => ({
      messages: [{ ...message, id: message.messageId }],
      asks: [
        { ...inbox, ...overrides, status: "answered" as const, answeredBy: message.messageId },
      ],
    });
    // The card's reply, or another tab's, waits while the page holds a draft.
    expect(ask({ asks: [note], outgoing: written.outgoing, selections })).toMatchObject({
      outcome: "You: Monday. Sending…",
    });
    const arrived = answered(written.outgoing[0]!, { choices: undefined });
    expect(ask({ ...arrived, selections })).toMatchObject({
      outcome: "You: Monday. Sent to the agent.",
    });
    expect(ask({ ...arrived, messages: [], selections })).toMatchObject({
      outcome: "You answered this.",
    });

    const picked = await select(inbox, { askId: "inbox", choiceId: "2" });
    const without = { choices: inbox.choices!.slice(0, 1) };
    expect(ask({ asks: [{ ...inbox, ...without }], outgoing: picked.outgoing })).toMatchObject({
      outcome: "You: Timeline. Sending…",
    });
    expect(
      ask(answered(picked.outgoing[0]!, { ...without, answer: { choiceIds: ["2"] } })),
    ).toMatchObject({ outcome: "You: Timeline. Sent to the agent." });
  });

  it("tells two long questions apart that start alike", async () => {
    const asked = (day: string) => ({
      ...inbox,
      text: `${"Before the review. ".repeat(8)}${day}?`,
    });
    const { outgoing } = await select(asked("Monday"), { askId: "inbox", choiceId: "2" });
    expect(ask({ asks: [asked("Monday")], outgoing })?.state).toBe("closed");
    expect(ask({ asks: [asked("Friday")], outgoing })?.state).toBe("open");
  });

  it("is left out when the thread has none with that id", () => {
    expect(ask({ asks: [] })).toBeUndefined();
    const picked = {
      status: true,
      asks: [],
      changes: [],
      decisions: [],
      picks: ["inbox:Timeline", "x:y"],
    };
    expect(Object.keys(state({ placed: picked }).asks)).toEqual(["inbox"]);
  });
});

it("shows a pull request's next step, and that it may have moved on while offline", () => {
  const link = {
    host: "git.example",
    repository: "acme/app",
    number: 541,
    url: "https://git.example/acme/app/pulls/541",
    source: "agent",
    linkedAt: "2026-12-25T19:00:00.000Z",
    stack: null,
    snapshot: {
      state: "open",
      title: "Phone fix",
      headBranch: "fix/phone",
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: "2026-12-25T19:00:00.000Z",
      checksState: "pending",
    },
  } as unknown as ThreadPullRequestLink;
  const change = (snapshot: object, connected = true, watches: object = {}) => {
    const pullRequests = [{ ...link, ...watches, snapshot: { ...link.snapshot!, ...snapshot } }];
    return state({
      placed: { status: true, asks: [], changes: ["541", "9"], decisions: [], picks: [] },
      thread: shell({ pullRequests }),
      connected,
    }).changes;
  };
  expect(change({})).toEqual({
    "541": {
      url: link.url,
      title: "#541 Phone fix",
      tone: "attention",
      text: "checks running",
    },
  });
  expect(change({}, false)["541"]).toMatchObject({
    tone: "quiet",
    text: "last known: checks running",
  });
  // Some forges report checks only to a watch, whose last read counts until something changes.
  const watch = {
    failedChecks: [],
    passed: true,
    checksPending: false,
    remarksThrough: "2026-12-25T19:10:00.000Z",
  };
  const watched = (watches: object, updatedAt: string | null = null) =>
    change({ checksState: undefined, updatedAt }, true, watches)["541"]?.text;
  expect(watched({ watch: { ...watch, passed: false, checksPending: true } })).toBe(
    "checks running",
  );
  expect(watched({ endedWatch: watch }, "2026-12-25T19:05:00.000Z")).toBe("checks passed");
  expect(watched({ endedWatch: watch }, "2026-12-25T19:20:00.000Z")).toBe("open");
  expect(watched({})).toBe("open");
  expect(change({ state: "merged", mergedAt: "2026-12-25T17:52:00.000Z" })["541"]?.text).toBe(
    "merged 17:52",
  );
  expect(change({ checksState: "passing", reviewDecision: "approved" })["541"]?.text).toBe(
    "ready to merge",
  );
});

it("remembers an objection, also while its message waits to go out", () => {
  const decision = "Merged the phone fix by hand";
  const record = {
    version: 1 as const,
    contextId: "html-render_status" as never,
    label: "From Status",
    kind: "html-render" as const,
    renderId: "status",
    title: "Status",
    versionId: "status-2",
    objectsTo: decision,
  };
  const outgoing = [
    {
      messageId: MessageId.make("m"),
      text: "",
      context: { version: 1 as const, records: [record] },
    },
  ];
  const objected = (overrides: Partial<PagePartsInput>) =>
    state({
      placed: { status: true, asks: [], changes: [], decisions: [decision], picks: [] },
      ...overrides,
    }).decisions[decision];
  expect(objected({})).toEqual({ label: "Object", picked: false });
  const page = { renderId: "status", attachmentId: "status-2", title: "Status" };
  const none = makePageSelectionStore().read("thread");
  const selections = selectedOnPage({ asks: [], selections: none }, page, { decision });
  expect(objected({ selections })).toEqual({ label: "Object", picked: true });
  expect(objected({ selections, outgoing })).toEqual({ label: "Sending…" });
  const refused = outgoing.map((message) => ({ ...message, refused: true }));
  expect(objected({ outgoing: refused })).toEqual({ label: "Not delivered" });
  expect(objected({ outgoing, connected: false })?.label).toBe("Goes out once connected");
  expect(objected({ objections: [{ decision, messageId: MessageId.make("m") }] })).toEqual({
    label: "Agent told",
  });
});

it("says that an open question or a decision may be out of date where no status part does", () => {
  const decisions = ["Used the new layout"];
  const offline = (status: boolean, connected: boolean) => {
    const placed = { status, asks: ["inbox"], changes: [], decisions, picks: [] };
    const parts = state({ placed, connected });
    return [parts.asks.inbox, parts.decisions[decisions[0]!]].map((part) =>
      part !== undefined && "offline" in part ? part.offline : undefined,
    );
  };
  const said = "Offline · last update 19:41";
  expect(offline(false, false)).toEqual([said, said]);
  expect(offline(true, false)).toEqual([undefined, undefined]);
  expect(offline(false, true)).toEqual([undefined, undefined]);
});
