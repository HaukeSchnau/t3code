import { expect, it } from "vite-plus/test";

import { keepHours, nightSummary, toldSummary } from "./nightSummary.ts";

it("names the five newest needs and counts the rest, once after each night", () => {
  const at = (time: string) => Date.parse(`2026-12-28T${time}:00Z`);
  const night = keepHours(
    undefined,
    { enabled: true, timeZone: "UTC" },
    Date.parse("2026-12-27T12:00:00Z"),
  );
  const waiting = Array.from({ length: 7 }, (_, index) => ({
    environmentId: "srv-1",
    title: `Thread ${index}`,
    needs: [{ since: at("01:00") + index, text: "Which?" }],
  }));
  const summary = nightSummary(night, waiting, at("08:00"))!;
  expect(summary.lines).toEqual([6, 5, 4, 3, 2].map((index) => `Thread ${index}: Which?`));
  expect([summary.threads.length, summary.more]).toEqual([7, 2]);
  const told = toldSummary(night, summary, at("08:00"));
  expect(nightSummary(told, waiting, at("08:01"))).toBeNull();
});
