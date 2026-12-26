import "~/index.css";
import { describe, expect, it, vi } from "vite-plus/test";

import { observeVisibleAnimation, trackWindowAnimationState } from "./visibleAnimation";

describe("trackWindowAnimationState", () => {
  // Looping animations draw every frame, so indicators pause while the window is in the background.
  it("runs indicators only while the window is visible and focused", async () => {
    let focused = true;
    let visibility: DocumentVisibilityState = "visible";
    using _focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    using _visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility);
    using cleanup = new DisposableStack();
    cleanup.defer(trackWindowAnimationState());
    const pulse = document.createElement("span");
    pulse.className = "motion-safe:animate-status-pulse";
    const shine = document.createElement("span");
    shine.className = "live-activity-focus";
    shine.textContent = "Running";
    document.body.append(pulse, shine);
    cleanup.defer(() => {
      pulse.remove();
      shine.remove();
    });
    const stopObserving = observeVisibleAnimation(shine);
    if (stopObserving) cleanup.defer(stopObserving);
    const states = () =>
      [pulse, shine].map((element) => {
        const style = getComputedStyle(element);
        return `${style.animationName} ${style.animationPlayState}`;
      });
    const running = ["status-pulse running", "live-activity-focus running"];
    const paused = ["status-pulse paused", "live-activity-focus paused"];

    await vi.waitFor(() => expect(states()).toEqual(running));
    focused = false;
    window.dispatchEvent(new Event("blur"));
    expect(states()).toEqual(paused);
    focused = true;
    window.dispatchEvent(new Event("focus"));
    expect(states()).toEqual(running);
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(states()).toEqual(paused);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(states()).toEqual(running);
  });
});
