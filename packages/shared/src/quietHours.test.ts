import { DEFAULT_QUIET_HOURS } from "@t3tools/contracts/quietHours";
import { describe, expect, it } from "vite-plus/test";

import { isQuietAt, quietHoursSummaryDay } from "./quietHours.ts";

const BERLIN = "Europe/Berlin";

describe("quiet hours", () => {
  // The clocks go forward at 01:00 UTC on March 28, 2027 and back at 01:00 UTC on October 31.
  it.each([
    ["before the clocks go forward", "2027-03-27T21:00:00Z", "2027-03-28T06:00:00Z", "2027-03-28"],
    ["before the clocks go back", "2027-10-30T20:00:00Z", "2027-10-31T07:00:00Z", "2027-10-31"],
  ])("run from 22:00 to 08:00 on the wall clock the night %s", (_, starts, ends, day) => {
    const start = Date.parse(starts);
    const end = Date.parse(ends);
    const minute = 60_000;
    expect(isQuietAt(DEFAULT_QUIET_HOURS, start - minute, BERLIN)).toBe(false);
    expect(isQuietAt(DEFAULT_QUIET_HOURS, start, BERLIN)).toBe(true);
    expect(isQuietAt(DEFAULT_QUIET_HOURS, end - minute, BERLIN)).toBe(true);
    expect(quietHoursSummaryDay(DEFAULT_QUIET_HOURS, end - minute, BERLIN)).toBeNull();
    expect(isQuietAt(DEFAULT_QUIET_HOURS, end, BERLIN)).toBe(false);
    expect(quietHoursSummaryDay(DEFAULT_QUIET_HOURS, end, BERLIN)).toBe(day);
    // A machine that wakes hours later is past the summary.
    expect(quietHoursSummaryDay(DEFAULT_QUIET_HOURS, end + 120 * minute, BERLIN)).toBeNull();
  });
});
