import { getDocumentActivity, subscribeDocumentActivity } from "./documentActivity";

interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  intersecting: boolean;
}

const animations = new Map<Element, ObservedAnimation>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;

/**
 * A running CSS animation makes Chromium draw every frame, even with steps() timing, so indicators
 * pause while the window is hidden or another app has focus. Looping animations read
 * `--window-animation-state` in their `animation` shorthand.
 */
export function trackWindowAnimationState() {
  const root = document.documentElement;
  const update = () => {
    const { visible, focused } = getDocumentActivity();
    root.style.setProperty("--window-animation-state", visible && focused ? "running" : "paused");
  };
  const unsubscribe = subscribeDocumentActivity(update);
  update();
  return () => {
    unsubscribe();
    root.style.removeProperty("--window-animation-state");
  };
}

function updateAnimation(animation: ObservedAnimation) {
  const running = animation.intersecting && !reducedMotion?.matches;
  animation.element.style.setProperty(
    "--visible-animation-state",
    running ? "var(--window-animation-state, running)" : "paused",
  );
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation);
}

export function observeVisibleAnimation(element: HTMLElement | SVGElement | null) {
  if (element === null) return;
  element.style.setProperty("--visible-animation-state", "paused");
  element.style.setProperty("--visible-animation-will-change", "auto");
  if (typeof IntersectionObserver === "undefined") return;

  if (observer === null) {
    reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion.addEventListener("change", updateAnimations);
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      for (const entry of entries) {
        const animation = animations.get(entry.target);
        if (!animation) continue;
        animation.intersecting = entry.isIntersecting;
        updateAnimation(animation);
      }
    });
  }

  const animation = { element, intersecting: false };
  animations.set(element, animation);
  observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    observer?.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    if (animations.size === 0) {
      observer?.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAnimations);
      reducedMotion = null;
    }
  };
}
