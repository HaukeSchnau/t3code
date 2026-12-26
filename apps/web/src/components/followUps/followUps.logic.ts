import { isFollowUpClosed } from "@t3tools/client-runtime/state/follow-ups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  FollowUp,
  FollowUpStatus,
  FollowUpThreadRef,
  FollowUpPriority,
} from "@t3tools/contracts/followUps";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { mSource, msg, type Msg } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { formatUpcomingTimestamp } from "../../timestampFormat";

export const PRIORITY_LABELS: Readonly<Record<FollowUpPriority, string | Msg>> = {
  urgent: msg({ context: "follow-up priority" })`Urgent`,
  high: msg({ context: "follow-up priority" })`High`,
  medium: msg({ context: "follow-up priority" })`Medium`,
  low: msg({ context: "follow-up priority" })`Low`,
};

const STATUS_LABELS: Record<FollowUpStatus, string | Msg> = {
  open: msg({ context: "follow-up status" })`Open`,
  picked_up: msg("Picked up"),
  done: msg({ context: "follow-up status" })`Done`,
  dropped: msg({ context: "follow-up status" })`Dropped`,
  merged: msg({ context: "follow-up status" })`Merged`,
};

// When a follow-up closed, as "Done 2h ago"; `time` is a relative time label.
const CLOSED_AT_LABELS: Partial<Record<FollowUpStatus, (time: string) => string | Msg>> = {
  done: (time) => msg`Done ${{ time }}`,
  dropped: (time) => msg`Dropped ${{ time }}`,
  merged: (time) => msg`Merged ${{ time }}`,
};

export function followUpStatusLabel(
  status: FollowUpStatus,
  resolve: MessageResolver = mSource,
): string {
  return resolve(STATUS_LABELS[status]);
}

/** The one line that says when a follow-up matters: back, due, a condition, or how it closed. */
export function followUpWhenLabel(
  followUp: FollowUp,
  timestampFormat: TimestampFormat,
  nowMs: number,
  resolve: MessageResolver = mSource,
): string | null {
  if (isFollowUpClosed(followUp)) {
    const closedAt = CLOSED_AT_LABELS[followUp.status];
    return followUp.closedAt === null || closedAt === undefined
      ? resolve(STATUS_LABELS[followUp.status])
      : resolve(closedAt(formatRelativeTimeLabel(followUp.closedAt, resolve, nowMs)));
  }
  if (followUp.status === "picked_up") return resolve(STATUS_LABELS.picked_up);
  if (followUp.returnedAt !== null) {
    return resolve(
      msg`Back ${{ time: formatRelativeTimeLabel(followUp.returnedAt, resolve, nowMs) }}`,
    );
  }
  if (followUp.dueAt !== null) {
    return resolve(
      msg`Due ${{ time: formatUpcomingTimestamp(followUp.dueAt, timestampFormat, nowMs, undefined, resolve) }}`,
    );
  }
  return followUp.condition;
}

export type FollowUpGraphNode =
  | {
      readonly kind: "followUp";
      readonly key: string;
      readonly homeEnvironmentId: EnvironmentId;
      readonly followUp: FollowUp;
    }
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly thread: FollowUpThreadRef;
      /** The title an origin recorded, for threads this client has no shell for. */
      readonly recordedTitle: string | null;
    };

interface FollowUpGraphEdge {
  readonly key: string;
  readonly from: string;
  readonly to: string;
  /** Every relation from one node to the other, so they share one line. */
  readonly labels: ReadonlyArray<string>;
}

export interface FollowUpGraph {
  /** Threads first, so follow-ups draw on top of them. */
  readonly nodes: ReadonlyArray<FollowUpGraphNode>;
  readonly edges: ReadonlyArray<FollowUpGraphEdge>;
  /** Changes only when a node or edge comes or goes, which is all the layout depends on. */
  readonly shape: string;
}

export function followUpGraphKey(homeEnvironmentId: EnvironmentId, id: string): string {
  return `followUp:${homeEnvironmentId}:${id}`;
}

/**
 * Follow-ups and the threads they name, joined by their parent, what they wait on, their links,
 * origin, pick-up and merge. Closed follow-ups join only when shown; relations to follow-ups that
 * are not shown drop out, and so do threads unless `showThreads`.
 */
export function buildFollowUpGraph(
  stores: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly followUps: ReadonlyArray<FollowUp>;
  }>,
  showClosed: boolean,
  showThreads = true,
): FollowUpGraph {
  const followUpNodes = new Map<string, Extract<FollowUpGraphNode, { kind: "followUp" }>>();
  for (const store of stores) {
    for (const followUp of store.followUps) {
      if (!showClosed && isFollowUpClosed(followUp)) continue;
      const key = followUpGraphKey(store.environmentId, followUp.id);
      followUpNodes.set(key, {
        kind: "followUp",
        key,
        homeEnvironmentId: store.environmentId,
        followUp,
      });
    }
  }
  const threadNodes = new Map<string, Extract<FollowUpGraphNode, { kind: "thread" }>>();
  const edges = new Map<string, { key: string; from: string; to: string; labels: string[] }>();
  const thread = (ref: FollowUpThreadRef, recordedTitle: string | null = null) => {
    const key = `thread:${ref.environmentId}:${ref.threadId}`;
    const existing = threadNodes.get(key);
    if (existing === undefined || (existing.recordedTitle === null && recordedTitle !== null)) {
      threadNodes.set(key, {
        kind: "thread",
        key,
        thread: { environmentId: ref.environmentId, threadId: ref.threadId },
        recordedTitle,
      });
    }
    return key;
  };
  const relate = (from: string, to: string, label: string) => {
    if (from === to) return;
    const key = `${from}>${to}`;
    const edge = edges.get(key);
    if (edge === undefined) edges.set(key, { key, from, to, labels: [label] });
    else if (!edge.labels.includes(label)) edge.labels.push(label);
  };
  for (const node of followUpNodes.values()) {
    const { followUp, homeEnvironmentId } = node;
    const shownFollowUp = (id: string) => {
      const key = followUpGraphKey(homeEnvironmentId, id);
      return followUpNodes.has(key) ? key : null;
    };
    const parent = followUp.parentId === null ? null : shownFollowUp(followUp.parentId);
    if (parent !== null) relate(node.key, parent, "part of");
    for (const dependency of followUp.dependsOn) {
      const target = shownFollowUp(dependency);
      if (target !== null) relate(node.key, target, "waits on");
    }
    if (showThreads && followUp.origin !== null) {
      relate(node.key, thread(followUp.origin, followUp.origin.threadTitle), "came from");
    }
    if (showThreads && followUp.pickedUpThread !== null) {
      relate(node.key, thread(followUp.pickedUpThread), "picked up in");
    }
    const mergedInto = followUp.mergedInto === null ? null : shownFollowUp(followUp.mergedInto);
    if (mergedInto !== null) relate(node.key, mergedInto, "merged into");
    for (const link of followUp.links) {
      if (link.target.type === "thread" && !showThreads) continue;
      const target =
        link.target.type === "thread" ? thread(link.target) : shownFollowUp(link.target.followUpId);
      if (target !== null) relate(node.key, target, link.kind);
    }
  }
  const nodes = [...threadNodes.values(), ...followUpNodes.values()];
  const edgeList = [...edges.values()];
  return {
    nodes,
    edges: edgeList,
    shape: [
      ...nodes.map((node) => node.key).toSorted(),
      "",
      ...edgeList.map((edge) => edge.key).toSorted(),
    ].join("\n"),
  };
}
