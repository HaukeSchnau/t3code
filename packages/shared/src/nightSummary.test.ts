import { expect, it } from "vite-plus/test";

import {
  keepHours,
  nextSummaryCounts,
  nightSummary,
  summaryCovers,
  toldSummary,
} from "./nightSummary.ts";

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

it("comes only when the night held back an alert or a reminder, once, and then counts all that waits", () => {
  const at = (day: number, time: string) => Date.parse(`2026-12-${day}T${time}:00Z`);
  const hours = { enabled: true, timeZone: "UTC" };
  const night = {
    ...keepHours(undefined, hours, at(20, "12:00")),
    told: { "srv-1": at(27, "08:00") },
  };
  const thread = (title: string, since: number) => ({
    environmentId: "srv-1",
    title,
    needs: [{ since, text: "Which?" }],
  });
  const old = thread("Old", at(24, "15:00"));
  const yesterday = thread("Yesterday", at(27, "15:00"));
  const evening = thread("Evening", at(27, "21:30"));
  const early = thread("Early", at(28, "04:30"));

  // Each alerted by itself, and so did its reminder.
  expect(nightSummary(night, [old, yesterday], at(28, "08:00"))).toBeNull();
  // Its reminder was due at 22:30.
  expect(nightSummary(night, [evening], at(28, "08:00"))?.threads).toEqual([evening]);
  const summary = nightSummary(night, [old, early], at(28, "08:00"))!;
  expect(summary.threads).toEqual([early, old]);
  const told = toldSummary(night, summary, at(28, "08:00") + 14_000);
  expect(nightSummary(told, [old, early], at(29, "08:00"))).toBeNull();
  // A server that slept for two nights still owes what the first one held back.
  expect(nightSummary(night, [early], at(30, "09:00"))?.threads).toEqual([early]);
  // Landing where it is day ends the night that held it back.
  const landed = keepHours(night, { enabled: true, timeZone: "Asia/Tokyo" }, at(28, "05:00"));
  expect(nightSummary(landed, [early], at(28, "05:01"))?.threads).toEqual([early]);
});

it("covers an alert only when a summary counts it", () => {
  const at = (day: number, time: string) => Date.parse(`2026-12-${day}T${time}:00Z`);
  const night = keepHours(undefined, { enabled: true, timeZone: "UTC" }, at(20, "12:00"));
  const covers = (source: string, raised: number) =>
    summaryCovers(night, "srv-1", { source, at: raised, publishedAt: raised }, at(28, "08:00"));
  expect(covers("ask", at(28, "04:30"))).toBe(true);
  expect(covers("reminder", at(28, "08:15"))).toBe(true);
  // APNs never took it before the night, so it still goes out by itself.
  expect(covers("ask", at(27, "15:00"))).toBe(false);
  expect(covers("reminder", at(27, "16:00"))).toBe(false);
  expect(nextSummaryCounts(night, "srv-1", { source: "ask", at: at(27, "15:00") })).toBe(false);
});
