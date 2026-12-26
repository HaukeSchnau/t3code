import type { ThreadAskId } from "@t3tools/contracts/baseSchemas";

/**
 * The asks whose option went out with this one, or null when it already had: a second click while
 * the first is on its way, or after it went out, sends nothing until the ask ends.
 */
export function startAskOption(
  answering: ReadonlySet<ThreadAskId>,
  askId: ThreadAskId,
): ReadonlySet<ThreadAskId> | null {
  return answering.has(askId) ? null : new Set(answering).add(askId);
}

/** A send that failed frees its ask for another try. */
export function failAskOption(
  answering: ReadonlySet<ThreadAskId>,
  askId: ThreadAskId,
): ReadonlySet<ThreadAskId> {
  const next = new Set(answering);
  next.delete(askId);
  return next;
}
