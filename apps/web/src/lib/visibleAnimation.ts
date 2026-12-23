import { getDocumentActivity, subscribeDocumentActivity } from "./documentActivity";

interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  document: Document;
  intersecting: boolean;
}

const animations = new Map<Element, ObservedAnimation>();
const activityWatches = new Map<Document, { count: number; readonly unsubscribe: () => void }>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;

/**
 * A running CSS animation makes Chromium draw every frame, even with steps() timing, so indicators
 * pause while the window is hidden or another app has focus. Looping theme animations read
 * `--window-animation-state` in their `animation` shorthand; `observeVisibleAnimation` follows
 * the element's own window, which a thread pop-out has.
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
  const { visible, focused } = getDocumentActivity(animation.document.defaultView ?? window);
  const running = animation.intersecting && visible && focused && !reducedMotion?.matches;
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation);
}

function watchActivity(ownerDocument: Document) {
  const watch = activityWatches.get(ownerDocument);
  if (watch) {
    watch.count += 1;
    return;
  }
  const unsubscribe = subscribeDocumentActivity(
    updateAnimations,
    ownerDocument.defaultView ?? window,
  );
  activityWatches.set(ownerDocument, { count: 1, unsubscribe });
}

function releaseActivity(ownerDocument: Document) {
  const watch = activityWatches.get(ownerDocument);
  if (!watch) return;
  watch.count -= 1;
  if (watch.count > 0) return;
  activityWatches.delete(ownerDocument);
  watch.unsubscribe();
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

  const ownerDocument = element.ownerDocument;
  const previous = animations.get(element);
  if (previous?.document !== ownerDocument) {
    if (previous) releaseActivity(previous.document);
    watchActivity(ownerDocument);
  }
  const animation = { element, document: ownerDocument, intersecting: false };
  animations.set(element, animation);
  observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    releaseActivity(animation.document);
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
