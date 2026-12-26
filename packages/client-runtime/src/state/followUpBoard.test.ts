import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type FollowUp, FollowUpId, type FollowUpMap } from "@t3tools/contracts/followUps";
import { describe, expect, it } from "vite-plus/test";
import {
  buildFollowUpBoard,
  countFollowUpsByNode,
  countOpenDescendants,
  followUpAges,
  followUpSectionRows,
  followUpTouchesNode,
  layoutFollowUpMap,
} from "./followUpBoard.ts";
import { followUpGroupSeedMessage, followUpSeedMessage } from "./followUps.ts";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");

const followUp = (id: string, overrides: Partial<FollowUp> = {}): FollowUp => ({
  id: FollowUpId.make(id),
  title: id,
  body: "",
  status: "open",
  dueAt: null,
  condition: null,
  tags: [],
  links: [],
  type: null,
  fields: {},
  origin: null,
  pickedUpThread: null,
  result: null,
  mergedInto: null,
  returnedAt: null,
  createdBy: { kind: "agent", thread: null },
  createdAt: "2026-11-20T09:00:00.000Z",
  updatedAt: "2026-11-20T09:00:00.000Z",
  closedAt: null,
  lane: "ready",
  summary: null,
  next: null,
  touches: [],
  parentId: null,
  dependsOn: [],
  priority: null,
  sightings: [],
  lastActivityAt: null,
  expiredAt: null,
  newsAt: null,
  blocks: [],
  blocked: false,
  childCounts: { open: 0, total: 0 },
  ...overrides,
});

const ids = (followUps: ReadonlyArray<FollowUp>) => followUps.map((f) => f.id as string);

describe("buildFollowUpBoard", () => {
  it("keeps parts inside their parent but brings up a question for the user", () => {
    const parent = followUp("parent", { childCounts: { open: 4, total: 5 } });
    const part = followUp("part", { parentId: parent.id });
    const question = followUp("question", { parentId: parent.id, lane: "you" });
    const board = buildFollowUpBoard(
      [
        parent,
        part,
        question,
        // Moved to later and owed to nobody: both leave the parent's thread.
        followUp("snoozed-part", {
          parentId: parent.id,
          lane: "you",
          dueAt: "2026-12-20T09:00:00.000Z",
        }),
        followUp("idea-part", { parentId: parent.id, lane: "idea" }),
        // Started anyway: it is work now and stays with its parent.
        followUp("started-idea-part", { parentId: parent.id, lane: "idea", status: "picked_up" }),
        followUp("loose"),
        followUp("unsorted", { lane: null }),
        followUp("check", { lane: "check", condition: "once the M1 is back" }),
        followUp("idea", { lane: "idea" }),
        followUp("snoozed", { lane: "you", dueAt: "2026-12-31T09:00:00.000Z" }),
        followUp("back", { lane: "check", returnedAt: "2026-12-01T08:00:00.000Z" }),
        // A question that came back keeps its card.
        followUp("back-question", {
          lane: "you",
          dueAt: "2026-12-01T07:00:00.000Z",
          returnedAt: "2026-12-01T08:00:00.000Z",
        }),
        followUp("started", { status: "picked_up" }),
        followUp("closed", { status: "done" }),
      ],
      NOW,
    );
    expect(ids(board.needsYou)).toEqual(["back-question", "question"]);
    expect(board.readyGroups.map((group) => group.parent.id as string)).toEqual(["parent"]);
    expect(board.readyGroups[0]!.members.map((m) => m.followUp.id as string)).toEqual([
      "part",
      "question",
      "started-idea-part",
    ]);
    expect([board.readyGroups[0]!.done, board.readyGroups[0]!.total]).toEqual([1, 5]);
    expect(ids(board.ready)).toEqual(["loose"]);
    expect(ids(board.unsorted)).toEqual(["unsorted"]);
    expect(ids(board.checks)).toEqual(["check"]);
    expect(ids(board.ideas).sort()).toEqual(["idea", "idea-part"]);
    expect(ids(board.later)).toEqual(["snoozed-part", "snoozed"]);
    expect(ids(board.backNow)).toEqual(["back"]);
    expect(ids(board.pickedUp)).toEqual(["started"]);
  });

  it("orders work by priority, then startable before blocked, then by what it unblocks", () => {
    const board = buildFollowUpBoard(
      [
        followUp("low", { priority: "low" }),
        followUp("plain"),
        followUp("blocked", { priority: "high", blocked: true, dependsOn: [FollowUpId.make("x")] }),
        followUp("unblocks-two", {
          priority: "high",
          blocks: [FollowUpId.make("a"), FollowUpId.make("gone")],
        }),
        followUp("unblocks-chain", { priority: "high", blocks: [FollowUpId.make("b")] }),
        followUp("a", { lane: "idea" }),
        followUp("b", { lane: "idea", blocks: [FollowUpId.make("c")] }),
        followUp("c", { lane: "idea", blocks: [FollowUpId.make("d")] }),
        followUp("d", { lane: "idea" }),
        followUp("x", { lane: "check", condition: "later" }),
        followUp("urgent", { priority: "urgent" }),
      ],
      NOW,
    );
    expect(ids(board.ready)).toEqual([
      "urgent",
      "unblocks-chain",
      "unblocks-two",
      "blocked",
      "low",
      "plain",
    ]);
  });

  it("orders questions by priority, then by date, then oldest first", () => {
    const question = (id: string, overrides: Partial<FollowUp> = {}) =>
      followUp(id, { lane: "you", ...overrides });
    const board = buildFollowUpBoard(
      [
        question("plain"),
        question("high-new", { priority: "high", createdAt: "2026-11-25T09:00:00.000Z" }),
        question("high-old", { priority: "high", createdAt: "2026-11-10T09:00:00.000Z" }),
        question("high-dated", { priority: "high", dueAt: "2026-11-30T09:00:00.000Z" }),
        question("urgent", { priority: "urgent" }),
        question("urgent-dated", { priority: "urgent", dueAt: "2026-12-01T09:00:00.000Z" }),
        question("urgent-overdue", { priority: "urgent", dueAt: "2026-11-15T09:00:00.000Z" }),
      ],
      NOW,
    );
    expect(ids(board.needsYou)).toEqual([
      "urgent-overdue",
      "urgent-dated",
      "urgent",
      "high-dated",
      "high-old",
      "high-new",
      "plain",
    ]);
  });

  it("places the parts of a question by their own lane, since its card shows no parts", () => {
    const question = followUp("question", { lane: "you", childCounts: { open: 1, total: 1 } });
    const board = buildFollowUpBoard([question, followUp("part", { parentId: question.id })], NOW);
    expect(ids(board.needsYou)).toEqual(["question"]);
    expect(ids(board.ready)).toEqual(["part"]);
  });

  it("keeps the parts of a question inside the group the question is part of", () => {
    const parent = followUp("parent", { childCounts: { open: 1, total: 1 } });
    const question = followUp("question", {
      parentId: parent.id,
      lane: "you",
      childCounts: { open: 1, total: 1 },
    });
    const board = buildFollowUpBoard(
      [parent, question, followUp("part", { parentId: question.id })],
      NOW,
    );
    expect(ids(board.needsYou)).toEqual(["question"]);
    expect(board.ready).toEqual([]);
    expect(board.readyGroups.map((group) => ids(group.members.map((m) => m.followUp)))).toEqual([
      ["question", "part"],
    ]);
  });

  it("nests a section's parts under the row of their nearest listed parent", () => {
    const parent = followUp("parent", { childCounts: { open: 2, total: 2 } });
    const child = followUp("child", { parentId: parent.id, childCounts: { open: 1, total: 1 } });
    const other = followUp("other", { parentId: parent.id });
    const grandchild = followUp("grandchild", { parentId: child.id });
    expect(
      followUpSectionRows([parent, child, other, grandchild], [parent, child], NOW).map(
        (row) => `${row.followUp.id}@${row.depth}`,
      ),
    ).toEqual(["parent@0", "other@1", "child@0", "grandchild@1"]);
    // A snoozed question's parts take their own place on the board instead.
    const snoozed = followUp("snoozed", {
      lane: "you",
      dueAt: "2026-12-20T09:00:00.000Z",
      childCounts: { open: 1, total: 1 },
    });
    const part = followUp("part", { parentId: snoozed.id });
    expect(
      followUpSectionRows([snoozed, part], [snoozed], NOW).map((row) => row.followUp.id),
    ).toEqual(["snoozed"]);
    expect(ids(buildFollowUpBoard([snoozed, part], NOW).ready)).toEqual(["part"]);
  });

  it("keeps a returned parent under a filter that matches one of its parts", () => {
    const parent = followUp("parent", {
      returnedAt: "2026-12-01T08:00:00.000Z",
      childCounts: { open: 1, total: 1 },
    });
    const board = buildFollowUpBoard(
      [parent, followUp("part", { parentId: parent.id, touches: ["postgres"] })],
      NOW,
      (candidate) => candidate.touches.includes("postgres"),
    );
    expect(ids(board.backNow)).toEqual(["parent"]);
  });

  it("counts the open parts a cascade closes, at any depth", () => {
    const parent = followUp("parent", { lane: "you", childCounts: { open: 1, total: 1 } });
    const part = followUp("part", { parentId: parent.id, childCounts: { open: 1, total: 1 } });
    expect(
      countOpenDescendants(
        [parent, part, followUp("grandchild", { parentId: part.id, lane: "idea" })],
        parent,
      ),
    ).toBe(2);
  });

  it("gives a part under an idea part its own place", () => {
    const parent = followUp("parent", { childCounts: { open: 1, total: 1 } });
    const idea = followUp("idea", { parentId: parent.id, lane: "idea" });
    const board = buildFollowUpBoard(
      [parent, idea, followUp("under-idea", { parentId: idea.id })],
      NOW,
    );
    expect(ids(board.ideas)).toEqual(["idea"]);
    expect(ids(board.ready).sort()).toEqual(["parent", "under-idea"]);
  });

  it("puts a group that can start before one whose every part waits", () => {
    const waiting = followUp("waiting", { childCounts: { open: 1, total: 1 } });
    const startable = followUp("startable", {
      childCounts: { open: 1, total: 1 },
      createdAt: "2026-11-01T09:00:00.000Z",
    });
    const board = buildFollowUpBoard(
      [
        waiting,
        followUp("waiting-part", { parentId: waiting.id, blocked: true }),
        startable,
        followUp("startable-part", { parentId: startable.id }),
      ],
      NOW,
    );
    expect(board.readyGroups.map((group) => group.parent.id as string)).toEqual([
      "startable",
      "waiting",
    ]);
  });

  it("keeps the follow-ups a filter matches, and the parents of matching parts", () => {
    const parent = followUp("parent", { childCounts: { open: 1, total: 1 } });
    const board = buildFollowUpBoard(
      [
        parent,
        followUp("part", { parentId: parent.id, touches: ["postgres"] }),
        followUp("other", { touches: ["github"] }),
      ],
      NOW,
      (candidate) => candidate.touches.includes("postgres"),
    );
    expect(board.readyGroups.map((group) => group.parent.id as string)).toEqual(["parent"]);
    expect(ids(board.ready)).toEqual([]);
    // A part moved to later shows under Later and no longer brings its parent along.
    const laterBoard = buildFollowUpBoard(
      [
        parent,
        followUp("part", {
          parentId: parent.id,
          touches: ["postgres"],
          dueAt: "2026-12-20T09:00:00.000Z",
        }),
      ],
      NOW,
      (candidate) => candidate.touches.includes("postgres"),
    );
    expect(laterBoard.readyGroups).toEqual([]);
    expect(ids(laterBoard.later)).toEqual(["part"]);
  });
});

describe("the follow-up map", () => {
  const map: FollowUpMap = {
    nodes: [
      { id: "srv-2", label: "srv-2", kind: "host" },
      { id: "postgres@srv-2", label: "postgres", kind: "service", parent: "srv-2" },
      { id: "t3@srv-2", label: "T3 Code", kind: "service", parent: "srv-2" },
      { id: "tower", label: "tower", kind: "host" },
      { id: "repo:t3code", label: "t3code", kind: "repo" },
      { id: "ext:github", label: "GitHub", kind: "external" },
    ],
    edges: [],
  };
  const layout = layoutFollowUpMap(map);

  it("puts each host in a column with what runs on it, and outside services at the edge", () => {
    expect(
      layout.columns.map((column) => [
        column.host?.id ?? null,
        column.nodes.map((node) => node.id),
      ]),
    ).toEqual([
      ["srv-2", ["postgres@srv-2", "t3@srv-2"]],
      ["tower", []],
      [null, ["repo:t3code"]],
    ]);
    expect(layout.externals.map((node) => node.id)).toEqual(["ext:github"]);
  });

  it("counts a host for the follow-ups that touch what runs on it, and filters the same way", () => {
    const counts = countFollowUpsByNode(layout, [
      { touches: ["postgres@srv-2", "t3@srv-2"] },
      { touches: ["srv-2", "ext:github", "not-on-the-map"] },
    ]);
    expect(Object.fromEntries(counts)).toEqual({
      "srv-2": 2,
      "postgres@srv-2": 1,
      "t3@srv-2": 1,
      "ext:github": 1,
    });
    expect(followUpTouchesNode(layout, { touches: ["postgres@srv-2"] }, "srv-2")).toBe(true);
    expect(followUpTouchesNode(layout, { touches: ["srv-2"] }, "postgres@srv-2")).toBe(false);
  });
});

it("buckets the open follow-ups by age, ideas aside", () => {
  expect(
    followUpAges(
      [
        followUp("new", { createdAt: "2026-11-30T12:00:00.000Z" }),
        followUp("weeks", { createdAt: "2026-11-10T12:00:00.000Z" }),
        followUp("old", { createdAt: "2026-06-01T12:00:00.000Z" }),
        followUp("idea", { lane: "idea", createdAt: "2026-06-01T12:00:00.000Z" }),
        followUp("closed", { status: "done", createdAt: "2026-06-01T12:00:00.000Z" }),
      ],
      NOW,
    ),
  ).toEqual([
    { bucket: "week", count: 1 },
    { bucket: "month", count: 1 },
    { bucket: "quarter", count: 0 },
    { bucket: "older", count: 1 },
  ]);
});

describe("seed messages", () => {
  const home = EnvironmentId.make("env:home");
  const question = followUp("fu-1", {
    title: "Pick the backup target",
    lane: "you",
    summary: "Backups of srv-2 go nowhere since the NAS died.",
    next: "Hetzner storage box or the new NAS? I recommend the storage box.",
  });

  it("puts the user's answer first and the follow-up's context after it", () => {
    const lines = followUpSeedMessage(question, home, "  The storage box.  ").split("\n");
    expect(lines.slice(0, 3)).toEqual([
      "The storage box.",
      "",
      "That answers follow-up [Pick the backup target](t3-follow-up://env:home/fu-1).",
    ]);
    // An agent on a machine with another home closes it in the right one.
    expect(lines.at(-1)).toContain("close fu-1 in environment env:home with its result");
    expect(lines).toContain("Backups of srv-2 go nowhere since the NAS died.");
    expect(lines).toContain(
      "Next step: Hetzner storage box or the new NAS? I recommend the storage box.",
    );
  });

  it("briefs one thread on a parent and each open part", () => {
    const parent = followUp("fu-p", { title: "Move backups off the NAS" });
    const message = followUpGroupSeedMessage(
      parent,
      [
        { followUp: followUp("fu-a", { title: "Order storage", next: "Order a box." }), depth: 1 },
        {
          followUp: followUp("fu-b", {
            title: "Point restic at it",
            parentId: FollowUpId.make("fu-a"),
            dependsOn: [FollowUpId.make("fu-a")],
          }),
          depth: 2,
        },
      ],
      home,
    );
    expect(message).toContain("- [Order storage](t3-follow-up://env:home/fu-a): Order a box.");
    expect(message).toContain(
      "- [Point restic at it](t3-follow-up://env:home/fu-b) (waits on fu-a)",
    );
    expect(message).toContain("close fu-p last, once none of its parts is open");
    expect(
      followUpGroupSeedMessage(
        parent,
        [{ followUp: followUp("fu-c", { title: "Taken", status: "picked_up" }), depth: 1 }],
        home,
      ),
    ).not.toContain("Taken");
    // Questions stay with the user, so the brief leaves them out.
    expect(
      followUpGroupSeedMessage(
        parent,
        [{ followUp: followUp("fu-q", { title: "Which box?", lane: "you" }), depth: 1 }],
        home,
      ),
    ).not.toContain("Which box?");
    // With no part to claim, it still keeps the parent open while its question is.
    const onlyQuestion = followUpGroupSeedMessage(
      parent,
      [{ followUp: followUp("fu-q", { title: "Which box?", lane: "you" }), depth: 1 }],
      home,
    );
    expect(onlyQuestion).not.toContain("parts listed below");
    expect(onlyQuestion).toContain(
      "close fu-p in environment env:home with its result once none of them is open",
    );
    // A part under a left-out part is still listed.
    const taken = followUp("fu-t", { title: "Taken", status: "picked_up" });
    expect(
      followUpGroupSeedMessage(
        parent,
        [
          { followUp: taken, depth: 1 },
          { followUp: followUp("fu-u", { title: "Under taken", parentId: taken.id }), depth: 2 },
        ],
        home,
      ),
    ).toContain("\n- [Under taken]");
  });
});
