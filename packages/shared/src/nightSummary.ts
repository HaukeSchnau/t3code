import type { NightRecord, QuietHours } from "@t3tools/contracts/quietHours";

import { REMINDER_AFTER_MS } from "./needsYouAge.ts";
import { isQuietAt, quietHoursEndBefore } from "./quietHours.ts";

/** One thing a thread waits on the user for: an ask, a request or a guest's message. */
export interface WaitingNeed {
  /** The id of the subject that alerts about it, or `guestNeedId`. */
  readonly id: string;
  /** When it started, or its snooze ended, in epoch milliseconds. */
  readonly since: number;
  /** What it asks, in a line. */
  readonly text: string;
}

/** A thread that waits, with every need of it that summaries still name. */
export interface WaitingNeeds {
  readonly id: string;
  readonly title: string;
  readonly needs: ReadonlyArray<WaitingNeed>;
}

/** A thread's lists know a guest's message by its time alone. */
export const guestNeedId = (submittedAt: number) => `guest@${submittedAt}`;

/** A thread keeps its id when it moves to another host, and so do its needs. */
const needKey = (threadId: string, needId: string) => `${threadId}/${needId}`;

/** What fits into a push next to its other fields, in bytes. */
const SUMMARY_BYTES = 2_800;
const TITLE_LENGTH = 40;
const TEXT_LENGTH = 80;

const cut = (text: string, length: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= length ? line : `${line.slice(0, length - 1).trimEnd()}…`;
};

/** When the device's last night ended; null during one, and before its first. */
function nightEndedAt(night: NightRecord, nowMs: number): number | null {
  if (isQuietAt(night.hours, nowMs)) return null;
  const end = quietHoursEndBefore(night.hours, nowMs);
  return end !== null && end > night.since ? end : night.endedBefore;
}

/** Whether the night left the need, and no summary since has named it. */
const isOwed = (night: NightRecord, end: number, key: string, since: number) =>
  since < end && (night.told[key] ?? -Infinity) < end;

/**
 * The record for the hours the device keeps now. Changing them during a night ends it, and hours
 * never turn time from before they were set into a night.
 */
export function keepHours(
  night: NightRecord | undefined,
  hours: QuietHours,
  nowMs: number,
): NightRecord {
  if (night === undefined) return { hours, since: nowMs, endedBefore: null, told: {} };
  if (night.hours.timeZone === hours.timeZone && night.hours.enabled === hours.enabled) {
    return night;
  }
  const endedBefore = isQuietAt(night.hours, nowMs) ? nowMs : nightEndedAt(night, nowMs);
  return { ...night, hours, since: nowMs, endedBefore };
}

/** The one notification after a night: which needs it names, and what it says about them. */
export interface NightSummary<T> {
  /** The threads that wait, the one with the first line first. */
  readonly threads: readonly [T, ...ReadonlyArray<T>];
  readonly body: string;
  /** The needs with a line in `body`, which count as told once a device took it. */
  readonly named: ReadonlyArray<string>;
}

/**
 * What the device is owed after its last night, or null when that is nothing: a line for each need
 * that waits, those still owed first and the newest of them on top. What does not fit is not named,
 * so it stays owed.
 */
export function nightSummary<T extends WaitingNeeds>(
  night: NightRecord,
  waiting: ReadonlyArray<T>,
  nowMs: number,
): NightSummary<T> | null {
  const end = nightEndedAt(night, nowMs);
  if (end === null) return null;
  const needs = waiting.flatMap((thread) =>
    thread.needs.map(({ id, since, text }) => {
      const key = needKey(thread.id, id);
      return {
        thread,
        key,
        since,
        line: `${cut(thread.title, TITLE_LENGTH)}: ${cut(text, TEXT_LENGTH)}`,
        owed: isOwed(night, end, key, since),
      };
    }),
  );
  needs.sort((left, right) => Number(right.owed) - Number(left.owed) || right.since - left.since);
  const [first, ...rest] = new Set(needs.map(({ thread }) => thread));
  if (first === undefined || needs[0]?.owed !== true) return null;
  const encoder = new TextEncoder();
  let bytes = 0;
  const named = needs.filter(
    ({ line }) => (bytes += encoder.encode(line).length + 2) <= SUMMARY_BYTES,
  );
  return {
    threads: [first, ...rest],
    body: named.map(({ line }) => line).join("\n"),
    named: named.map(({ key }) => key),
  };
}

/**
 * Whether a summary speaks for an alert, which then makes no sound of its own: what it is about
 * started before the night's end, or a summary since named it. A reminder comes due an hour after
 * its need started, and one from after the night still reminds once a summary named it.
 */
export function summaryCovers(
  night: NightRecord,
  alert: {
    readonly id: string;
    readonly threadId: string;
    readonly source: string;
    readonly at: number;
  },
  nowMs: number,
): boolean {
  const end = nightEndedAt(night, nowMs);
  if (end === null) return false;
  if (alert.source === "reminder") return alert.at - REMINDER_AFTER_MS < end;
  const needId = alert.source === "guest" ? guestNeedId(alert.at) : alert.id;
  return alert.at < end || (night.told[needKey(alert.threadId, needId)] ?? -Infinity) >= end;
}

/** The record once the device took a summary that named these needs. */
export function toldSummary(
  night: NightRecord,
  named: ReadonlyArray<string>,
  nowMs: number,
): NightRecord {
  const end = nightEndedAt(night, nowMs) ?? -Infinity;
  return {
    ...night,
    told: {
      ...Object.fromEntries(Object.entries(night.told).filter(([, at]) => at >= end)),
      ...Object.fromEntries(named.map((key) => [key, nowMs])),
    },
  };
}

/** The record once another server took over telling the device what the night left in these threads. */
export const handedOver = (
  night: NightRecord,
  waiting: ReadonlyArray<WaitingNeeds>,
  nowMs: number,
): NightRecord => {
  const end = nightEndedAt(night, nowMs);
  if (end === null) return night;
  const handed = waiting.flatMap(({ id, needs }) =>
    needs.flatMap((need) => {
      const key = needKey(id, need.id);
      return isOwed(night, end, key, need.since) ? [key] : [];
    }),
  );
  return handed.length === 0 ? night : toldSummary(night, handed, nowMs);
};
