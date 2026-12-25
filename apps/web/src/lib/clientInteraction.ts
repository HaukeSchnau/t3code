const INTERACTION_EVENTS = ["pointermove", "keydown", "wheel", "touchstart"] as const;
// Capture, since the terminal stops the keys it handles from bubbling.
const LISTENER_OPTIONS = { capture: true, passive: true } as const;

const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

/** Counts what someone does in `view` as use of this client. A thread pop-out is its own window. */
export function trackInteraction(view: Window): () => void {
  for (const event of INTERACTION_EVENTS) view.addEventListener(event, notify, LISTENER_OPTIONS);
  return () => {
    for (const event of INTERACTION_EVENTS) {
      view.removeEventListener(event, notify, LISTENER_OPTIONS);
    }
  };
}

/** Calls `listener` on every interaction in any tracked window. */
export function onInteraction(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
