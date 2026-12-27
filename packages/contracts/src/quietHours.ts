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

/** What a device remembers of its nights, to know what it is still owed after one. */
export const NightRecord = Schema.Struct({
  hours: QuietHours,
  /** Absent for a device that named none: the clock of the machine that keeps this. */
  timeZone: Schema.optional(Schema.String),
  /** Since when it keeps these hours, in epoch milliseconds. An end before this was not a night. */
  since: Schema.Number,
  /** When the last night before `since` ended, also because the hours changed during it. */
  endedBefore: Schema.NullOr(Schema.Number),
  /** The last summary the device took, and the start of the newest need it named in each thread. */
  summary: Schema.NullOr(
    Schema.Struct({ at: Schema.Number, named: Schema.Record(Schema.String, Schema.Number) }),
  ),
});
export type NightRecord = typeof NightRecord.Type;
