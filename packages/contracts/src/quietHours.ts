import * as Schema from "effect/Schema";

/** A time of day on the wall clock, such as "22:00". */
const WallClockTime = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));

/**
 * When a device stays silent: from `start` to `end` on its own wall clock, usually over midnight.
 * Once they end, one summary says what still waits (patches/needs-you.md).
 */
export const QuietHours = Schema.Struct({
  enabled: Schema.Boolean,
  start: WallClockTime,
  end: WallClockTime,
});
export type QuietHours = typeof QuietHours.Type;

export const DEFAULT_QUIET_HOURS: QuietHours = { enabled: true, start: "22:00", end: "08:00" };
