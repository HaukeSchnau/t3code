import { describe, expect, it } from "vite-plus/test";

import { floatingStatusTakesTouches } from "./floating-working-status";

describe("floatingStatusTakesTouches", () => {
  it("lets the ask line take a tap, so it opens the ask's card", () => {
    const onPress = () => undefined;
    expect(
      floatingStatusTakesTouches({
        kind: "ask",
        page: false,
        label: "Ship it?",
        onPress,
        action: null,
      }),
    ).toBe(true);
    expect(
      floatingStatusTakesTouches({
        kind: "stop",
        label: "Working",
        unresponsive: false,
        action: null,
      }),
    ).toBe(false);
    expect(floatingStatusTakesTouches(null)).toBe(false);
  });
});
