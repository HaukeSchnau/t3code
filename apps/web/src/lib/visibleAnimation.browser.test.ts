import { describe, expect, it, vi } from "vite-plus/test";

import { observeVisibleAnimation, trackWindowAnimationState } from "./visibleAnimation";

describe("observeVisibleAnimation", () => {
  // An on-screen element's state resolves through the root's, so focus needs no per-element work.
  it("runs only while on screen and the window is visible and focused", async () => {
    let focused = true;
    using _focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using cleanup = new DisposableStack();
    cleanup.defer(trackWindowAnimationState());
    const element = document.createElement("div");
    element.style.height = "10px";
    document.body.append(element);
    cleanup.defer(() => element.remove());
    const stopObserving = observeVisibleAnimation(element);
    if (stopObserving) cleanup.defer(stopObserving);
    const state = () =>
      getComputedStyle(element).getPropertyValue("--visible-animation-state").trim();

    await vi.waitFor(() => expect(state()).toBe("running"));
    focused = false;
    window.dispatchEvent(new Event("blur"));
    expect(state()).toBe("paused");
    focused = true;
    window.dispatchEvent(new Event("focus"));
    expect(state()).toBe("running");
  });
});
