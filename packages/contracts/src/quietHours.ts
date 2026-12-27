import * as Schema from "effect/Schema";

/**
 * Whether a device stays silent from 22:00 to 08:00, and the time zone its clock is in. Once they
 * end, one summary says what still waits (patches/needs-you.md).
 */
export const QuietHours = Schema.Struct({
  enabled: Schema.Boolean,
  /** Absent for a device that named none: the clock of the machine that asks. */
  timeZone: Schema.optional(Schema.String),
});
export type QuietHours = typeof QuietHours.Type;

/** What a device remembers of its nights, to know what it is still owed after one. */
export const NightRecord = Schema.Struct({
  hours: QuietHours,
  /** Since when it keeps these hours, in epoch milliseconds. An end before this was not a night. */
  since: Schema.Number,
  /** When the last night before `since` ended, also because the hours changed during it. */
  endedBefore: Schema.NullOr(Schema.Number),
  /** When the device took a summary that named the need, by `needKey`, since the last night's end. */
  told: Schema.Record(Schema.String, Schema.Number),
});
export type NightRecord = typeof NightRecord.Type;
