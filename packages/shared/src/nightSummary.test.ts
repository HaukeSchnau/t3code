import { expect, it } from "vite-plus/test";

import { keepHours, nightSummary, toldSummary } from "./nightSummary.ts";

it("names every need once, also when they do not fit one push", () => {
  const at = (time: string) => Date.parse(`2026-12-28T${time}:00Z`);
  let night = keepHours(
    undefined,
    { enabled: true, timeZone: "UTC" },
    Date.parse("2026-12-27T12:00:00Z"),
  );
  const waiting = Array.from({ length: 90 }, (_, index) => ({
    id: `t${index}`,
    title: `Thread ${index} \u{1F600} with a long title that goes on and on`,
    needs: [{ id: "ask:a", since: at("01:00") + index, text: `Decide "${index}"?` }],
  }));
  const named: Array<string> = [];
  for (let sends = 0; sends < 10; sends += 1) {
    const summary = nightSummary(night, waiting, at("08:00"));
    if (summary === null) break;
    // APNs refuses a payload over 4096 bytes; the other fields take under 700.
    expect(new TextEncoder().encode(JSON.stringify(summary.body)).length).toBeLessThan(3_300);
    expect(summary.threads).toHaveLength(90);
    for (const key of summary.named) if (!named.includes(key)) named.push(key);
    night = toldSummary(night, summary.named, at("08:00"));
  }
  expect(nightSummary(night, waiting, at("08:01"))).toBeNull();
  // The newest first.
  expect(named).toEqual(waiting.map(({ id }) => `${id}/ask:a`).toReversed());
});
