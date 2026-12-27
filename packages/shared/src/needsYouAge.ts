import type * as DateTime from "effect/DateTime";

/**
 * A need that waited this long takes no part in alerts and summaries. A thread that waits only on
 * such questions moves to the folded "Older" group and leaves the count.
 */
const OLDER_AFTER_MS = 7 * 24 * 60 * 60_000;
/** A need that still waits this long after it started, or after its snooze, reminds once. */
export const REMINDER_AFTER_MS = 60 * 60_000;

type Time = string | DateTime.Utc;

/** The snooze a thread has or last had. */
export interface NeedSnooze {
  readonly snoozedAt?: Time | null | undefined;
  readonly snoozedUntil?: Time | null | undefined;
  readonly lastSnoozeWakeAt?: Time | null | undefined;
}

const millis = (value: Time | null | undefined): number | null => {
  if (value == null) return null;
  if (typeof value !== "string") return value.epochMilliseconds;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};

/**
 * Since when a need waits where the user can see it: its start, or the end of a snooze that
 * covered it, also when the user woke the thread early.
 */
export function needWaitsSince(since: number, snooze: NeedSnooze): number {
  const snoozedAt = millis(snooze.snoozedAt);
  const snoozedUntil = millis(snooze.snoozedUntil);
  const lastWake = millis(snooze.lastSnoozeWakeAt);
  let start = since;
  if (snoozedAt !== null && snoozedUntil !== null && since <= snoozedAt) {
    start = Math.max(start, snoozedUntil);
  }
  if (lastWake !== null && since <= lastWake) start = Math.max(start, lastWake);
  return start;
}

/** Whether a need that waits since then, by `needWaitsSince`, is too old to alert. */
export const isOlderNeed = (waitsSince: number, nowMs: number) =>
  waitsSince + OLDER_AFTER_MS <= nowMs;

/**
 * When a thread that waits only on these questions becomes one of the "Older": a week after the
 * newest of them. Null when it waits on none, or on one without a readable time. Age closes none.
 */
export function olderQuestionsAt(
  askedAt: ReadonlyArray<Time | null | undefined>,
  snooze: NeedSnooze,
): number | null {
  let newest: number | null = null;
  for (const time of askedAt) {
    const since = millis(time);
    if (since === null) return null;
    newest = Math.max(newest ?? since, needWaitsSince(since, snooze));
  }
  return newest === null ? null : newest + OLDER_AFTER_MS;
}
