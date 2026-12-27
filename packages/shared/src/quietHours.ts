import type { QuietHours } from "@t3tools/contracts/quietHours";

/** A summary this late, after a machine slept or was down past the end, is skipped. */
const SUMMARY_LATE_MINUTES = 2 * 60;

const formatters = new Map<string | undefined, Intl.DateTimeFormat>();

function formatterFor(timeZone: string | undefined): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached !== undefined) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      ...(timeZone === undefined ? {} : { timeZone }),
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    // A zone this runtime does not know reads as the machine's own.
    formatter = formatterFor(undefined);
  }
  formatters.set(timeZone, formatter);
  return formatter;
}

/** What a clock on the wall shows, so a clock change needs no rule of its own. */
function wallClock(atMs: number, timeZone: string | undefined) {
  const parts = new Map(
    formatterFor(timeZone)
      .formatToParts(atMs)
      .map((part) => [part.type, part.value]),
  );
  return {
    date: `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}`,
    minutes: Number(parts.get("hour")) * 60 + Number(parts.get("minute")),
  };
}

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** Whether the moment falls into the quiet hours, in `timeZone` or the machine's own. */
export function isQuietAt(hours: QuietHours, atMs: number, timeZone?: string): boolean {
  const start = minutesOf(hours.start);
  const end = minutesOf(hours.end);
  if (!hours.enabled || start === end) return false;
  const { minutes } = wallClock(atMs, timeZone);
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/**
 * Whether an alert about something that happened at `atMs` stays silent now. What happened in the
 * quiet hours stays silent after them too: their summary covers it.
 */
export function quietHoursHold(
  hours: QuietHours,
  atMs: number,
  nowMs: number,
  timeZone?: string,
): boolean {
  return isQuietAt(hours, nowMs, timeZone) || isQuietAt(hours, atMs, timeZone);
}

/** The local date whose quiet hours ended lately, so their summary is due; null otherwise. */
export function quietHoursSummaryDay(
  hours: QuietHours,
  nowMs: number,
  timeZone?: string,
): string | null {
  if (!hours.enabled || hours.start === hours.end || isQuietAt(hours, nowMs, timeZone)) return null;
  const { date, minutes } = wallClock(nowMs, timeZone);
  const late = minutes - minutesOf(hours.end);
  return late >= 0 && late < SUMMARY_LATE_MINUTES ? date : null;
}
