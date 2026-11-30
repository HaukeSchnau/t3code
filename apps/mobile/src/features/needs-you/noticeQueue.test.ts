import { describe, expect, it } from "vite-plus/test";

import { makeNoticeQueue } from "./noticeQueue";

describe("makeNoticeQueue", () => {
  it("shows two notices raised together one after the other", () => {
    const shown: Array<{ readonly notice: string; readonly closed: () => void }> = [];
    const notify = makeNoticeQueue<string>((notice, closed) => shown.push({ notice, closed }));
    notify("Approve the release?");
    notify("Rotate the token?");
    expect(shown.map(({ notice }) => notice)).toEqual(["Approve the release?"]);
    shown[0]!.closed();
    // Closing it twice, by its button and as dismissed, moves on once.
    shown[0]!.closed();
    expect(shown.map(({ notice }) => notice)).toEqual([
      "Approve the release?",
      "Rotate the token?",
    ]);
    shown[1]!.closed();
    notify("Ship it?");
    expect(shown.map(({ notice }) => notice)).toEqual([
      "Approve the release?",
      "Rotate the token?",
      "Ship it?",
    ]);
  });
});
