import type { NightRecord, QuietHours } from "@t3tools/contracts/quietHours";

import { REMINDER_AFTER_MS } from "./needsYouAge.ts";
import { isQuietAt, quietHoursEndBefore } from "./quietHours.ts";

/** One thing a thread waits on the user for: an ask, a request or a guest's message. */
export interface WaitingNeed {
  /** When it started, or its snooze ended, in epoch milliseconds. */
  readonly since: number;
  /** What it asks, in a line. */
  readonly text: string;
}

/** A thread that waits, with every need of it that summaries still count. */
export interface WaitingThread {
  readonly environmentId: string;
  readonly title: string;
  readonly needs: ReadonlyArray<WaitingNeed>;
}

/** The needs a summary names; it counts the rest. */
const NAMED = 5;
const TITLE_LENGTH = 40;
const TEXT_LENGTH = 80;
/** APNs takes 4,096 bytes of JSON, where a quote is two bytes and an emoji four. */
const BYTES_PER_CHARACTER = 4;

const encoder = new TextEncoder();

/** The text on one line, cut to so many characters, and to as many bytes as those take in JSON. */
export function cutForPush(text: string, length: number): string {
  const characters = [...text.replace(/\s+/g, " ").trim()];
  let bytes = 0;
  const end = characters.findIndex((character, index) => {
    bytes += encoder.encode(JSON.stringify(character)).length - 2;
    return index >= length || bytes > length * BYTES_PER_CHARACTER;
  });
  return end === -1 ? characters.join("") : `${characters.slice(0, end).join("").trimEnd()}…`;
}

/** When the device's last night ended; null during one, and before its first. */
function nightEndedAt(night: NightRecord, nowMs: number): number | null {
  if (isQuietAt(night.hours, nowMs)) return null;
  const end = quietHoursEndBefore(night.hours, nowMs);
  return end !== null && end > night.since ? end : night.endedBefore;
}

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

const toldAt = (night: NightRecord, environmentId: string) =>
  night.told[environmentId] ?? -Infinity;

/** An alert, or a reminder, which comes due an hour after its need started. */
interface Alert {
  readonly source: string;
  readonly at: number;
}

const startedAt = ({ source, at }: Alert) => (source === "reminder" ? at - REMINDER_AFTER_MS : at);

/**
 * Whether a night held back the alert of what started then, or its reminder. Everything from before the
 * device kept these hours counts, since a night by its earlier clock may have.
 */
function heldBack(night: NightRecord, since: number): boolean {
  const hours = { ...night.hours, enabled: true };
  return (
    since < night.since || isQuietAt(hours, since) || isQuietAt(hours, since + REMINDER_AFTER_MS)
  );
}

/** Whether the next summary counts an alert that a night holds back. The last one did if it started before. */
export const nextSummaryCounts = (night: NightRecord, environmentId: string, alert: Alert) =>
  heldBack(night, startedAt(alert)) && startedAt(alert) > toldAt(night, environmentId);

/**
 * The one notification after a night: the threads that wait, the one with the first line first, a
 * line for each of the newest needs, and how many needs wait beside those.
 */
export interface NightSummary<T> {
  readonly threads: readonly [T, ...ReadonlyArray<T>];
  readonly lines: ReadonlyArray<string>;
  readonly more: number;
}

/**
 * All that waits, or null when nothing of it is owed: a night held its alert or reminder back, and no
 * summary of its server counted it since. What is owed comes first, the newest on top.
 */
export function nightSummary<T extends WaitingThread>(
  night: NightRecord,
  waiting: ReadonlyArray<T>,
  nowMs: number,
): NightSummary<T> | null {
  const end = nightEndedAt(night, nowMs);
  if (end === null) return null;
  const needs = waiting.flatMap((thread) =>
    thread.needs.map(({ since, text }) => {
      const owed =
        since < end &&
        nextSummaryCounts(night, thread.environmentId, { source: "need", at: since });
      return { thread, since, text, owed };
    }),
  );
  needs.sort((left, right) => Number(right.owed) - Number(left.owed) || right.since - left.since);
  const [first, ...rest] = new Set(needs.map(({ thread }) => thread));
  if (first === undefined || needs[0]?.owed !== true) return null;
  const line = ({ thread, text }: (typeof needs)[number]) =>
    `${cutForPush(thread.title, TITLE_LENGTH)}: ${cutForPush(text, TEXT_LENGTH)}`;
  return {
    threads: [first, ...rest],
    lines: needs.slice(0, NAMED).map(line),
    more: Math.max(0, needs.length - NAMED),
  };
}

/** The record once the device took a summary of these threads. It counted all their servers had. */
export const toldSummary = (
  night: NightRecord,
  { threads }: NightSummary<WaitingThread>,
  nowMs: number,
): NightRecord => ({
  ...night,
  told: {
    ...night.told,
    ...Object.fromEntries(threads.map(({ environmentId }) => [environmentId, nowMs])),
  },
});

/**
 * Whether a summary speaks for an alert, which then makes no sound of its own: one since counted it,
 * or the one still to come will. One read only after the summary went out alerts by itself, and so does
 * one from the day before that APNs never took. A reminder of what started after the night still reminds.
 */
export function summaryCovers(
  night: NightRecord,
  environmentId: string,
  alert: Alert & { readonly publishedAt: number },
  nowMs: number,
): boolean {
  const end = nightEndedAt(night, nowMs);
  if (end === null) return false;
  const before = startedAt(alert) < end;
  if (alert.source === "reminder") return before && heldBack(night, startedAt(alert));
  return (
    toldAt(night, environmentId) >= alert.publishedAt ||
    (before && nextSummaryCounts(night, environmentId, alert))
  );
}
