import type { NightRecord, QuietHours } from "@t3tools/contracts/quietHours";

import { REMINDER_AFTER_MS } from "./needsYouAge.ts";
import { isQuietAt, quietHoursEndBefore } from "./quietHours.ts";

/** A thread that waits, with when each of its needs started. */
export interface WaitingNeeds {
  readonly id: string;
  readonly needs: ReadonlyArray<number>;
}

/** When the device's last night ended; null during one, and before its first. */
function nightEndedAt(night: NightRecord, nowMs: number): number | null {
  if (isQuietAt(night.hours, nowMs, night.timeZone)) return null;
  const end = quietHoursEndBefore(night.hours, nowMs, night.timeZone);
  return end !== null && end > night.since ? end : night.endedBefore;
}

/**
 * The record for the hours the device keeps now. Changing them during a night ends it, and hours
 * never turn time from before they were set into a night.
 */
export function keepHours(
  night: NightRecord | undefined,
  hours: QuietHours,
  timeZone: string | undefined,
  nowMs: number,
): NightRecord {
  if (night === undefined) {
    return { hours, timeZone, since: nowMs, endedBefore: null, summary: null };
  }
  if (
    night.timeZone === timeZone &&
    night.hours.enabled === hours.enabled &&
    night.hours.start === hours.start &&
    night.hours.end === hours.end
  ) {
    return night;
  }
  const endedBefore = isQuietAt(night.hours, nowMs, night.timeZone)
    ? nowMs
    : nightEndedAt(night, nowMs);
  return { ...night, hours, timeZone, since: nowMs, endedBefore };
}

/** What a summary after the last night named, by thread. */
const namedSince = (night: NightRecord, end: number) =>
  night.summary !== null && night.summary.at >= end ? night.summary.named : {};

/** The threads whose need the night left and no summary since has named. */
export function owedAfterNight<T extends WaitingNeeds>(
  night: NightRecord,
  waiting: ReadonlyArray<T>,
  nowMs: number,
): ReadonlyArray<T> {
  const end = nightEndedAt(night, nowMs);
  if (end === null) return [];
  const named = namedSince(night, end);
  return waiting.filter(({ id, needs }) =>
    needs.some((since) => since < end && since > (named[id] ?? -Infinity)),
  );
}

/**
 * Whether the summary speaks for an alert, which then makes no sound of its own: what it is about
 * started before the night's end, or a summary named its thread since. A reminder comes due an hour
 * after its need started, and one from after the night still reminds once a summary named it.
 */
export function summaryCovers(
  night: NightRecord,
  alert: { readonly threadId: string; readonly source: string; readonly at: number },
  nowMs: number,
): boolean {
  const end = nightEndedAt(night, nowMs);
  if (end === null) return false;
  if (alert.source === "reminder") return alert.at - REMINDER_AFTER_MS < end;
  return alert.at < end || alert.at <= (namedSince(night, end)[alert.threadId] ?? -Infinity);
}

/** The record once the device took a summary of these threads. */
export function summarized(
  night: NightRecord,
  waiting: ReadonlyArray<WaitingNeeds>,
  nowMs: number,
): NightRecord {
  const end = nightEndedAt(night, nowMs);
  const named = { ...(end === null ? {} : namedSince(night, end)) };
  for (const { id, needs } of waiting) named[id] = Math.max(named[id] ?? 0, ...needs);
  return { ...night, summary: { at: nowMs, named } };
}
