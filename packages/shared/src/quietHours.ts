import type { QuietHours } from "@t3tools/contracts/quietHours";

const DAY_MINUTES = 24 * 60;
const MINUTE_MS = 60_000;
/** Quiet hours run from 22:00 to 08:00, in minutes of the day. */
const START = 22 * 60;
const END = 8 * 60;

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The zone this machine is in now; it changes while the app runs, when its user travels. */
export const machineTimeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached !== undefined) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    // A zone this runtime does not know reads as the machine's own, which it does.
    return formatterFor(machineTimeZone());
  }
  formatters.set(timeZone, formatter);
  return formatter;
}

/** The minute of the day a clock on the wall shows. */
function wallMinutes(atMs: number, timeZone: string | undefined): number {
  const parts = formatterFor(timeZone ?? machineTimeZone()).formatToParts(atMs);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return read("hour") * 60 + read("minute");
}

/** Whether the moment falls into the quiet hours. */
export function isQuietAt({ enabled, timeZone }: QuietHours, atMs: number): boolean {
  if (!enabled) return false;
  const minutes = wallMinutes(atMs, timeZone);
  return minutes >= START || minutes < END;
}

/** When the wall clock shows `target` next to `atMs`: at or before it, or after it. */
function wallClockNear(
  target: number,
  atMs: number,
  side: "before" | "after",
  timeZone: string | undefined,
): number {
  const minute = Math.floor(atMs / MINUTE_MS) * MINUTE_MS;
  const passed = (wallMinutes(minute, timeZone) - target + DAY_MINUTES) % DAY_MINUTES;
  const guess = minute - (side === "before" ? passed : passed - DAY_MINUTES) * MINUTE_MS;
  // A clock change in between moves the guess by its shift; put it back.
  const off =
    ((wallMinutes(guess, timeZone) - target + DAY_MINUTES * 1.5) % DAY_MINUTES) - DAY_MINUTES / 2;
  return guess - off * MINUTE_MS;
}

/** When the quiet hours last ended, at or before `atMs`; null when they are off. */
export const quietHoursEndBefore = ({ enabled, timeZone }: QuietHours, atMs: number) =>
  enabled ? wallClockNear(END, atMs, "before", timeZone) : null;

/** When the quiet hours start next, after `atMs`; null when they are off. */
export const quietHoursStartAfter = ({ enabled, timeZone }: QuietHours, atMs: number) =>
  enabled ? wallClockNear(START, atMs, "after", timeZone) : null;
