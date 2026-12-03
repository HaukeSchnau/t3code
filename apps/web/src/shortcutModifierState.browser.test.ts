import { createElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../test/render";
import { shortcutModifierStore, useShortcutModifierSelector } from "./shortcutModifierState";

it("tracks physical modifiers and clears a missed release on the next shortcut", () => {
  using _subscription = { [Symbol.dispose]: shortcutModifierStore.subscribe(() => {}) };
  const send = (type: "keydown" | "keyup", init: KeyboardEventInit) => {
    window.dispatchEvent(new KeyboardEvent(type, init));
    return shortcutModifierStore.getSnapshot();
  };
  const leftShift = { key: "Shift", code: "ShiftLeft" };
  const rightShift = { key: "Shift", code: "ShiftRight" };
  const meta = { key: "Meta", code: "MetaLeft" };

  send("keydown", leftShift);
  send("keydown", rightShift);
  expect(send("keyup", rightShift).shiftKey).toBe(true);

  // The window missed the left Shift release before Command was pressed.
  expect(send("keydown", meta)).toMatchObject({ metaKey: true, shiftKey: false });
  expect(send("keydown", { ...rightShift, metaKey: true })).toMatchObject({
    metaKey: true,
    shiftKey: true,
  });
  expect(send("keyup", { ...meta, metaKey: true, shiftKey: true })).toMatchObject({
    metaKey: false,
    shiftKey: true,
  });
  expect(send("keyup", { ...rightShift, shiftKey: true }).shiftKey).toBe(false);
});

function HeldControl() {
  const shown = useShortcutModifierSelector((modifiers, held) => held && modifiers.ctrlKey);
  return createElement("output", null, shown ? "shown" : "hidden");
}

describe("useShortcutModifierSelector", () => {
  it("waits for the delay again on a second hold", async () => {
    await using screen = await render(createElement(HeldControl), {
      // A bare hook host; nothing here links or navigates.
      router: false,
    });
    using _timers = fakeTimers();
    const control = (type: "keydown" | "keyup") =>
      act(() => window.dispatchEvent(new KeyboardEvent(type, { key: "Control", ctrlKey: true })));

    await control("keydown");
    await expect.element(screen.getByRole("status")).toHaveTextContent("hidden");
    await act(() => vi.advanceTimersByTime(1_000));
    await expect.element(screen.getByRole("status")).toHaveTextContent("shown");

    await control("keyup");
    await expect.element(screen.getByRole("status")).toHaveTextContent("hidden");

    await control("keydown");
    await expect.element(screen.getByRole("status")).toHaveTextContent("hidden");
    await act(() => vi.advanceTimersByTime(1_000));
    await expect.element(screen.getByRole("status")).toHaveTextContent("shown");
  });
});
