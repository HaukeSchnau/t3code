import { ThreadAskId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { failAskOption, startAskOption } from "./askOptionOnce";

describe("startAskOption", () => {
  it("sends one reply for a double click, and frees the ask after a failed send", () => {
    const askId = ThreadAskId.make("turn_end:run-1");
    const sending = startAskOption(new Set(), askId);
    expect(sending).toEqual(new Set([askId]));
    // The second click, and any later one until the ask ends, sends nothing.
    expect(startAskOption(sending!, askId)).toBeNull();
    const other = ThreadAskId.make("turn_end:run-2");
    expect(startAskOption(sending!, other)).toEqual(new Set([askId, other]));
    expect(startAskOption(failAskOption(sending!, askId), askId)).toEqual(new Set([askId]));
  });
});
