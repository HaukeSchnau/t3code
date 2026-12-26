import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

/** A page in a thread, by its render id. */
export interface HtmlRenderOpenTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly renderId: string;
}

/** One version of a page: the one a control outside the frame shows or opens. */
export interface HtmlRenderVersionTarget extends HtmlRenderOpenTarget {
  readonly attachmentId: string;
}

// The page's frame owns which version it shows, its full-screen dialog and the bridge the page
// answers through, so a control outside the frame (the thread's ask line, its Pages list) asks
// the frame to show one version and maybe open it. A request for a frame the timeline has not
// mounted yet waits until it registers.
const frames = new Map<string, (attachmentId: string) => void>();
const openers = new Map<string, () => void>();
let pending: {
  readonly frame: string;
  readonly version: string;
  readonly attachmentId: string;
  readonly open: boolean;
} | null = null;

const frameKey = (target: HtmlRenderOpenTarget) =>
  `${target.environmentId}\u0000${target.threadId}\u0000${target.renderId}`;
const versionKey = (target: HtmlRenderVersionTarget) =>
  `${frameKey(target)}\u0000${target.attachmentId}`;

/** Shows the version in its page's frame and, with `open`, opens that version full screen. */
export function requestHtmlRenderVersion(target: HtmlRenderVersionTarget, open: boolean): void {
  const request = {
    frame: frameKey(target),
    version: versionKey(target),
    attachmentId: target.attachmentId,
    open,
  };
  pending = request;
  const show = frames.get(request.frame);
  show?.(target.attachmentId);
  if (!open) {
    if (show !== undefined) pending = null;
    return;
  }
  const opener = openers.get(request.version);
  if (opener === undefined) return;
  pending = null;
  opener();
}

/** Registers a page's frame, which shows the requested version; a waiting request applies now. */
export function registerHtmlRenderFrame(
  target: HtmlRenderOpenTarget,
  show: (attachmentId: string) => void,
): () => void {
  const key = frameKey(target);
  frames.set(key, show);
  if (pending?.frame === key) {
    show(pending.attachmentId);
    if (!pending.open) pending = null;
  }
  return () => {
    if (frames.get(key) === show) frames.delete(key);
  };
}

/** Registers the shown version, which opens at once when a request to open it waits. */
export function registerHtmlRenderOpener(
  target: HtmlRenderVersionTarget,
  open: () => void,
): () => void {
  const key = versionKey(target);
  openers.set(key, open);
  if (pending?.open === true && pending.version === key) {
    pending = null;
    // A frame that remounts before the microtask replaces this registration; open that one.
    queueMicrotask(() => openers.get(key)?.());
  }
  return () => {
    if (openers.get(key) === open) openers.delete(key);
  };
}
