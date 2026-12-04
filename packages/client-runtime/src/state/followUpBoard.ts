import type {
  FollowUp,
  FollowUpId,
  FollowUpMap,
  FollowUpMapNode,
  FollowUpPriority,
} from "@t3tools/contracts";

import { isClaimablePart, isFollowUpClosed } from "./followUps.ts";

/**
 * The Follow-ups tab's board (patches/follow-ups.md): what needs the user, the work an agent can
 * start, and what waits on its own, drawn from the snapshot alone.
 */
export interface FollowUpBoard {
  /** Their date came; newest return first, at any depth. */
  readonly backNow: ReadonlyArray<FollowUp>;
  /** Lane `you`, at any depth, so a question never hides inside a parent. */
  readonly needsYou: ReadonlyArray<FollowUp>;
  /** Ready parents with their open parts. */
  readonly readyGroups: ReadonlyArray<FollowUpGroup>;
  /** Ready follow-ups that are part of nothing and have no parts. */
  readonly ready: ReadonlyArray<FollowUp>;
  /** No lane yet; the gardener fills them in. */
  readonly unsorted: ReadonlyArray<FollowUp>;
  readonly pickedUp: ReadonlyArray<FollowUp>;
  /** Moved to a later date by hand, soonest first. */
  readonly later: ReadonlyArray<FollowUp>;
  /** A date or an event settles them, soonest first. */
  readonly checks: ReadonlyArray<FollowUp>;
  readonly ideas: ReadonlyArray<FollowUp>;
}

export interface FollowUpGroupMember {
  readonly followUp: FollowUp;
  /** 1 for a direct part of the parent. */
  readonly depth: number;
}

export interface FollowUpGroup {
  readonly parent: FollowUp;
  /** Open and picked-up parts at any depth, each under its own parent. */
  readonly members: ReadonlyArray<FollowUpGroupMember>;
  /** The parent's direct parts that closed, of all of them. */
  readonly done: number;
  readonly total: number;
  /** Map nodes the parent and its open parts touch. */
  readonly touches: ReadonlyArray<string>;
  /** Open follow-ups outside the group that wait on it, directly or through others. */
  readonly unblocks: number;
}

const PRIORITY_RANK: Readonly<Record<FollowUpPriority, number>> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const priorityRank = (priority: FollowUpPriority | null) =>
  priority === null ? 4 : PRIORITY_RANK[priority];

interface Index {
  readonly byId: ReadonlyMap<FollowUpId, FollowUp>;
  readonly children: ReadonlyMap<FollowUpId, ReadonlyArray<FollowUp>>;
  readonly nowMs: number;
}

/** Moved to a later date and not back yet. */
const isLater = (followUp: FollowUp, nowMs: number) =>
  followUp.status === "open" &&
  followUp.dueAt !== null &&
  followUp.returnedAt === null &&
  Date.parse(followUp.dueAt) > nowMs;

/** Parts a parent's thread doesn't take on: ideas, owed to nobody, and parts moved to later. */
const isHeldOut = (followUp: FollowUp, nowMs: number) =>
  (followUp.lane === "idea" && followUp.status === "open") ||
  (followUp.lane !== "check" && isLater(followUp, nowMs));

/** Open and picked-up follow-ups, so closed ones never order or group the board. */
function indexActive(followUps: ReadonlyArray<FollowUp>, nowMs: number): Index {
  const byId = new Map<FollowUpId, FollowUp>();
  for (const followUp of followUps) {
    if (!isFollowUpClosed(followUp)) byId.set(followUp.id, followUp);
  }
  const children = new Map<FollowUpId, Array<FollowUp>>();
  for (const followUp of byId.values()) {
    if (followUp.parentId === null || !byId.has(followUp.parentId)) continue;
    children.set(followUp.parentId, [...(children.get(followUp.parentId) ?? []), followUp]);
  }
  return { byId, children, nowMs };
}

/** The ids of a follow-up's open parts at any depth, unordered, without held-out ones. */
function subtreeIds(index: Index, id: FollowUpId): ReadonlySet<FollowUpId> {
  const ids = new Set<FollowUpId>();
  const stack = [id];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    for (const child of index.children.get(current) ?? []) {
      if (ids.has(child.id) || child.id === id || isHeldOut(child, index.nowMs)) continue;
      ids.add(child.id);
      stack.push(child.id);
    }
  }
  return ids;
}

/** The ids of every open part at any depth, held-out ones included. */
function subtreeIdsAll(index: Index, id: FollowUpId): ReadonlySet<FollowUpId> {
  const ids = new Set<FollowUpId>();
  const stack = [id];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    for (const child of index.children.get(current) ?? []) {
      if (ids.has(child.id) || child.id === id) continue;
      ids.add(child.id);
      stack.push(child.id);
    }
  }
  return ids;
}

function descendants(index: Index, id: FollowUpId): ReadonlyArray<FollowUpGroupMember> {
  const seen = new Set<FollowUpId>([id]);
  const walk = (parentId: FollowUpId, depth: number): ReadonlyArray<FollowUpGroupMember> =>
    [...(index.children.get(parentId) ?? [])].sort(compareWork(index)).flatMap((followUp) => {
      if (seen.has(followUp.id) || isHeldOut(followUp, index.nowMs)) return [];
      seen.add(followUp.id);
      return [{ followUp, depth }, ...walk(followUp.id, depth + 1)];
    });
  return walk(id, 1);
}

/** Open follow-ups that wait on any of `ids`, directly or through each other, outside `ids`. */
function unblockCount(index: Index, ids: ReadonlySet<FollowUpId>): number {
  const reached = new Set<FollowUpId>();
  const stack = [...ids];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    for (const dependent of index.byId.get(id)?.blocks ?? []) {
      if (ids.has(dependent) || reached.has(dependent) || !index.byId.has(dependent)) continue;
      reached.add(dependent);
      stack.push(dependent);
    }
  }
  return reached.size;
}

/**
 * Most urgent first; within a priority, dated before undated by date, then startable before
 * blocked, then what unblocks most.
 */
function compareWork(index: Index) {
  const unblocks = new Map<FollowUpId, number>();
  const unblocksOf = (followUp: FollowUp) => {
    const known = unblocks.get(followUp.id);
    if (known !== undefined) return known;
    const count = unblockCount(index, new Set([followUp.id, ...subtreeIds(index, followUp.id)]));
    unblocks.set(followUp.id, count);
    return count;
  };
  return (left: FollowUp, right: FollowUp) =>
    priorityRank(left.priority) - priorityRank(right.priority) ||
    compareDue(left, right) ||
    Number(left.blocked) - Number(right.blocked) ||
    unblocksOf(right) - unblocksOf(left) ||
    right.createdAt.localeCompare(left.createdAt);
}

/** Questions: most urgent first, then dated ones by date, then the oldest. */
function compareQuestions(left: FollowUp, right: FollowUp) {
  return (
    priorityRank(left.priority) - priorityRank(right.priority) ||
    compareDue(left, right) ||
    left.createdAt.localeCompare(right.createdAt)
  );
}

/** Dated ones first, soonest first. */
function compareDue(left: FollowUp, right: FollowUp) {
  if (left.dueAt !== null && right.dueAt !== null) return left.dueAt.localeCompare(right.dueAt);
  return Number(left.dueAt === null) - Number(right.dueAt === null);
}

function compareDate(left: FollowUp, right: FollowUp) {
  if (left.dueAt !== null && right.dueAt !== null) return left.dueAt.localeCompare(right.dueAt);
  if (left.dueAt !== null) return -1;
  if (right.dueAt !== null) return 1;
  return right.createdAt.localeCompare(left.createdAt);
}

const newestFirst =
  (time: (followUp: FollowUp) => string | null) => (left: FollowUp, right: FollowUp) =>
    (time(right) ?? "").localeCompare(time(left) ?? "");

function groupOf(index: Index, parent: FollowUp): FollowUpGroup {
  const members = descendants(index, parent.id);
  const ids = new Set([parent.id, ...members.map((member) => member.followUp.id)]);
  return {
    parent,
    members,
    done: parent.childCounts.total - parent.childCounts.open,
    total: parent.childCounts.total,
    touches: [
      ...new Set([parent, ...members.map((member) => member.followUp)].flatMap((f) => f.touches)),
    ],
    unblocks: unblockCount(index, ids),
  };
}

/**
 * A section's rows: each follow-up, then its open parts under it. A part the section lists itself
 * shows in its own row, with its own parts under it. Parts of an idea or of a follow-up moved to
 * later take their own place on the board, so they don't nest here.
 */
export function followUpSectionRows(
  followUps: ReadonlyArray<FollowUp>,
  section: ReadonlyArray<FollowUp>,
  nowMs: number,
): ReadonlyArray<FollowUpGroupMember> {
  const index = indexActive(followUps, nowMs);
  const listed = new Set(section.map((followUp) => followUp.id));
  return section.flatMap((followUp) => {
    const rows: Array<FollowUpGroupMember> = [{ followUp, depth: 0 }];
    if (isHeldOut(followUp, nowMs)) return rows;
    let skipBelow = Infinity;
    for (const member of descendants(index, followUp.id)) {
      if (member.depth > skipBelow) continue;
      skipBelow = listed.has(member.followUp.id) ? member.depth : Infinity;
      if (skipBelow === Infinity) rows.push(member);
    }
    return rows;
  });
}

/** Like work, but a group waits while the parent or every part Start would claim waits. */
function compareGroups(index: Index) {
  const order = compareWork(index);
  const blocked = (group: FollowUpGroup) => {
    const claimable = group.members.filter((member) => isClaimablePart(member.followUp));
    return (
      group.parent.blocked ||
      (claimable.length > 0 && claimable.every((member) => member.followUp.blocked))
    );
  };
  return (left: FollowUpGroup, right: FollowUpGroup) =>
    priorityRank(left.parent.priority) - priorityRank(right.parent.priority) ||
    Number(blocked(left)) - Number(blocked(right)) ||
    right.unblocks - left.unblocks ||
    order(left.parent, right.parent);
}

/**
 * Sorts open follow-ups into the board. Parts of a shown parent stay inside it, except questions
 * for the user, which also get their card, and ideas and parts moved to later, which leave it.
 * `matches` keeps a follow-up, or a parent any of whose parts it keeps.
 */
export function buildFollowUpBoard(
  followUps: ReadonlyArray<FollowUp>,
  nowMs: number,
  matches: (followUp: FollowUp) => boolean = () => true,
): FollowUpBoard {
  const index = indexActive(followUps, nowMs);
  const order = compareWork(index);
  const active = [...index.byId.values()];
  // A held-out part leaves its group, and a question's card shows no parts, so their parts take
  // their own place. A question that is itself part of a group keeps its parts in that group.
  const isPart = (followUp: FollowUp) => {
    const seen = new Set<FollowUpId>();
    let current = followUp;
    while (!seen.has(current.id)) {
      seen.add(current.id);
      const parent = current.parentId === null ? undefined : index.byId.get(current.parentId);
      if (parent === undefined || isHeldOut(parent, nowMs)) return false;
      if (!(parent.status === "open" && parent.lane === "you" && !isLater(parent, nowMs))) {
        return true;
      }
      current = parent;
    }
    return false;
  };
  const shown = (followUp: FollowUp) =>
    matches(followUp) ||
    [...subtreeIds(index, followUp.id)].some((id) => matches(index.byId.get(id)!));

  // A question that came back keeps its card, so it can still be answered.
  const backNow = active
    .filter(
      (f) =>
        f.status === "open" &&
        f.returnedAt !== null &&
        f.lane !== "you" &&
        f.lane !== "idea" &&
        shown(f),
    )
    .sort(newestFirst((f) => f.returnedAt));
  const needsYou = active
    .filter((f) => f.status === "open" && f.lane === "you" && !isLater(f, nowMs) && shown(f))
    .sort(compareQuestions);

  const readyGroups: Array<FollowUpGroup> = [];
  const ready: Array<FollowUp> = [];
  const unsorted: Array<FollowUp> = [];
  const pickedUp: Array<FollowUp> = [];
  const laterList: Array<FollowUp> = [];
  const checks: Array<FollowUp> = [];
  const ideas: Array<FollowUp> = [];
  for (const followUp of active) {
    if (!shown(followUp)) continue;
    // Held-out parts leave their parent, so they show here at any depth.
    if (followUp.status === "open" && followUp.lane === "idea") ideas.push(followUp);
    else if (followUp.lane !== "check" && isLater(followUp, nowMs)) laterList.push(followUp);
    else if (isPart(followUp)) continue;
    else if (followUp.status === "picked_up") pickedUp.push(followUp);
    else if (followUp.returnedAt !== null) continue;
    else if (followUp.lane === "check") checks.push(followUp);
    else if (followUp.lane === "you") continue;
    else if (followUp.lane === null) unsorted.push(followUp);
    else {
      const group = index.children.has(followUp.id) ? groupOf(index, followUp) : null;
      if (group !== null && group.members.length > 0) readyGroups.push(group);
      else ready.push(followUp);
    }
  }

  return {
    backNow,
    needsYou,
    readyGroups: readyGroups.sort(compareGroups(index)),
    ready: ready.sort(order),
    unsorted: unsorted.sort(order),
    pickedUp: pickedUp.sort(newestFirst((f) => f.updatedAt)),
    later: laterList.sort(compareDate),
    checks: checks.sort(compareDate),
    ideas: ideas.sort(newestFirst((f) => f.createdAt)),
  };
}

/** Whether a follow-up has open parts to show under it. */
export function hasOpenParts(followUp: FollowUp): boolean {
  return followUp.childCounts.open > 0;
}

/** Open and picked-up parts at any depth, which closing it with `cascade` closes too. */
export function countOpenDescendants(
  followUps: ReadonlyArray<FollowUp>,
  followUp: FollowUp,
): number {
  return followUp.childCounts.open === 0
    ? 0
    : subtreeIdsAll(indexActive(followUps, 0), followUp.id).size;
}

/** The follow-ups a parent's or a dependency's id names, in the given order, if shown. */
const byIdCache = new WeakMap<ReadonlyArray<FollowUp>, ReadonlyMap<FollowUpId, FollowUp>>();

export function followUpsByIds(
  followUps: ReadonlyArray<FollowUp>,
  ids: ReadonlyArray<FollowUpId>,
): ReadonlyArray<FollowUp> {
  if (ids.length === 0) return [];
  // Every row asks the same snapshot, so its index is built once.
  let byId = byIdCache.get(followUps);
  if (byId === undefined) {
    byId = new Map(followUps.map((followUp) => [followUp.id, followUp]));
    byIdCache.set(followUps, byId);
  }
  return ids.flatMap((id) => {
    const followUp = byId.get(id);
    return followUp === undefined ? [] : [followUp];
  });
}

export interface FollowUpMapColumn {
  /** The host, or null for the column of nodes that run on no host. */
  readonly host: FollowUpMapNode | null;
  readonly nodes: ReadonlyArray<FollowUpMapNode>;
}

export interface FollowUpMapLayout {
  /** One per host with what runs on it, then repositories and nodes on no host. */
  readonly columns: ReadonlyArray<FollowUpMapColumn>;
  /** Outside services, drawn at the edge. */
  readonly externals: ReadonlyArray<FollowUpMapNode>;
  /** Each node's ancestors, nearest first. */
  readonly ancestors: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly byId: ReadonlyMap<string, FollowUpMapNode>;
}

export function layoutFollowUpMap(map: FollowUpMap): FollowUpMapLayout {
  const byId = new Map(map.nodes.map((node) => [node.id, node]));
  const ancestors = new Map<string, ReadonlyArray<string>>();
  for (const node of map.nodes) {
    const chain: Array<string> = [];
    for (
      let parent = node.parent;
      parent !== undefined && byId.has(parent) && !chain.includes(parent) && parent !== node.id;
      parent = byId.get(parent)?.parent
    ) {
      chain.push(parent);
    }
    ancestors.set(node.id, chain);
  }
  const hostOf = (node: FollowUpMapNode) =>
    (ancestors.get(node.id) ?? []).find((id) => byId.get(id)?.kind === "host") ?? null;
  const hosts = map.nodes.filter((node) => node.kind === "host");
  const unhosted = map.nodes.filter(
    (node) => node.kind !== "host" && node.kind !== "external" && hostOf(node) === null,
  );
  return {
    columns: [
      ...hosts.map((host) => ({
        host,
        nodes: map.nodes.filter((node) => node.kind !== "external" && hostOf(node) === host.id),
      })),
      ...(unhosted.length > 0 ? [{ host: null, nodes: unhosted }] : []),
    ],
    externals: map.nodes.filter((node) => node.kind === "external"),
    ancestors,
    byId,
  };
}

/** The nodes a follow-up touches and every node they run on. */
function reachedNodes(layout: FollowUpMapLayout, touches: ReadonlyArray<string>) {
  const reached = new Set<string>();
  for (const id of touches) {
    if (!layout.byId.has(id)) continue;
    reached.add(id);
    for (const ancestor of layout.ancestors.get(id) ?? []) reached.add(ancestor);
  }
  return reached;
}

/** Whether a follow-up touches the node or anything on it, so a host filters its services too. */
export function followUpTouchesNode(
  layout: FollowUpMapLayout,
  followUp: Pick<FollowUp, "touches">,
  nodeId: string,
): boolean {
  return reachedNodes(layout, followUp.touches).has(nodeId);
}

/** How many of the follow-ups touch each node, counting a host for what runs on it. */
export function countFollowUpsByNode(
  layout: FollowUpMapLayout,
  followUps: ReadonlyArray<Pick<FollowUp, "touches">>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const followUp of followUps) {
    for (const id of reachedNodes(layout, followUp.touches)) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

/** The nodes a set of touches lights, with the nodes they run on. */
export function litFollowUpNodes(
  layout: FollowUpMapLayout,
  touches: ReadonlyArray<string>,
): ReadonlySet<string> {
  return reachedNodes(layout, touches);
}

/** Touches the map doesn't know; they stay plain tags. */
export function unmappedTouches(
  layout: FollowUpMapLayout | null,
  touches: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return layout === null ? touches : touches.filter((id) => !layout.byId.has(id));
}

export type FollowUpAgeBucket = "week" | "month" | "quarter" | "older";

const AGE_LIMITS_DAYS: ReadonlyArray<readonly [FollowUpAgeBucket, number]> = [
  ["week", 7],
  ["month", 30],
  ["quarter", 90],
  ["older", Number.POSITIVE_INFINITY],
];

/** How long the open follow-ups have waited, ideas aside, youngest bucket first. */
export function followUpAges(
  followUps: ReadonlyArray<FollowUp>,
  nowMs: number,
): ReadonlyArray<{ readonly bucket: FollowUpAgeBucket; readonly count: number }> {
  const counts = new Map<FollowUpAgeBucket, number>();
  for (const followUp of followUps) {
    if (isFollowUpClosed(followUp) || followUp.lane === "idea") continue;
    const days = (nowMs - Date.parse(followUp.createdAt)) / 86_400_000;
    const bucket = AGE_LIMITS_DAYS.find(([, limit]) => days < limit)![0];
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return AGE_LIMITS_DAYS.map(([bucket]) => ({ bucket, count: counts.get(bucket) ?? 0 }));
}

const PULL_REQUEST_URL = /https?:\/\/[^\s)<>\]]+\/pulls?\/\d+/g;

/** Pull request addresses a follow-up's own text names. */
export function followUpPullRequestUrls(
  followUp: Pick<FollowUp, "summary" | "next" | "body">,
): ReadonlyArray<string> {
  const text = [followUp.summary, followUp.next, followUp.body].join("\n");
  return [...new Set(text.match(PULL_REQUEST_URL) ?? [])];
}

/** `owner/repo#12` for a pull request address, or the address when it has no number. */
export function pullRequestLabel(url: string): string {
  const match = /\/([^/]+)\/([^/]+)\/pulls?\/(\d+)/.exec(url);
  return match === null ? url : `${match[2]}#${match[3]}`;
}
