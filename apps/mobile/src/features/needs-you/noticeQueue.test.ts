import { describe, expect, it } from "vite-plus/test";

import { makeNoticeQueue } from "./noticeQueue";

describe("makeNoticeQueue", () => {
  it("shows notices one at a time, each once no other dialog is on screen", () => {
    // A stand-in for the shared dialog host: a confirmation the user has not answered yet.
    let busy = true;
    let waiting: Array<() => void> = [];
    const whenIdle = (run: () => void) => (busy ? waiting.push(run) : run());
    const free = () => {
      busy = false;
      const runs = waiting;
      waiting = [];
      for (const run of runs) run();
    };
    const shown: Array<{ readonly notice: string; readonly closed: (read: boolean) => void }> = [];
    const notify = makeNoticeQueue<string>({
      whenIdle,
      present: (notice, closed) => shown.push({ notice, closed }),
    });

    notify("Approve the release?");
    notify("Rotate the token?");
    expect(shown).toEqual([]);
    free();
    expect(shown.map(({ notice }) => notice)).toEqual(["Approve the release?"]);

    // Another dialog replaced it before it was read: it comes back once that one is answered.
    busy = true;
    shown[0]!.closed(false);
    shown[0]!.closed(true);
    expect(shown).toHaveLength(1);
    free();
    expect(shown.map(({ notice }) => notice)).toEqual([
      "Approve the release?",
      "Approve the release?",
    ]);
    shown[1]!.closed(true);
    expect(shown.map(({ notice }) => notice).at(-1)).toBe("Rotate the token?");
  });
});
