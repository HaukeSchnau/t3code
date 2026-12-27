import { DEFAULT_QUIET_HOURS } from "@t3tools/contracts/quietHours";
import { describe, expect, it, vi } from "vite-plus/test";

import { isQuietAt, quietHoursEndBefore, quietHoursStartAfter } from "./quietHours.ts";

const BERLIN = "Europe/Berlin";
const MINUTE = 60_000;

describe("quiet hours", () => {
  // The clocks go forward at 01:00 UTC on March 28, 2027 and back at 01:00 UTC on October 31.
  it.each([
    ["before the clocks go forward", "2027-03-27T21:00:00Z", "2027-03-28T06:00:00Z"],
    ["before the clocks go back", "2027-10-30T20:00:00Z", "2027-10-31T07:00:00Z"],
  ])("run from 22:00 to 08:00 on the wall clock the night %s", (_, starts, ends) => {
    const start = Date.parse(starts);
    const end = Date.parse(ends);
    expect(isQuietAt(DEFAULT_QUIET_HOURS, start - MINUTE, BERLIN)).toBe(false);
    expect(isQuietAt(DEFAULT_QUIET_HOURS, start, BERLIN)).toBe(true);
    expect(isQuietAt(DEFAULT_QUIET_HOURS, end - MINUTE, BERLIN)).toBe(true);
    expect(isQuietAt(DEFAULT_QUIET_HOURS, end, BERLIN)).toBe(false);
    for (const at of [end, end + 13 * 60 * MINUTE + 30_000]) {
      expect(quietHoursEndBefore(DEFAULT_QUIET_HOURS, at, BERLIN)).toBe(end);
    }
    expect(quietHoursStartAfter(DEFAULT_QUIET_HOURS, start - MINUTE / 2, BERLIN)).toBe(start);
    // Across the change itself.
    const early = { ...DEFAULT_QUIET_HOURS, end: "01:00" };
    const oneOClock = start + 3 * 60 * MINUTE;
    expect(quietHoursEndBefore(early, end, BERLIN)).toBe(oneOClock);
    expect(quietHoursStartAfter(DEFAULT_QUIET_HOURS, oneOClock, BERLIN)).toBe(
      end + 14 * 60 * MINUTE,
    );
  });

  it("follow a machine that travels while the app runs", () => {
    const at = Date.parse("2027-01-10T23:00:00Z");
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions");
    const inZone = (timeZone: string) => {
      zone.mockReturnValue({ timeZone } as Intl.ResolvedDateTimeFormatOptions);
      return isQuietAt(DEFAULT_QUIET_HOURS, at);
    };
    try {
      expect([inZone(BERLIN), inZone("Asia/Tokyo"), inZone("America/New_York")]).toEqual([
        true,
        false,
        false,
      ]);
    } finally {
      zone.mockRestore();
    }
  });
});
