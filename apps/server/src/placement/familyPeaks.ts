import type { ThreadSliceMemory } from "../resourceTelemetry/HostPressure.ts";

/**
 * What a project's threads need (patches/fleet-placement.md): a thread with the delegated tasks it
 * starts is one family, and placement sizes a project's next thread by what its families used at
 * their worst. Provider subagents run inside their parent's slice, so they count already.
 */

/** Families a project needs before its 75th percentile stands in for the host's. */
const MIN_FAMILIES = 3;

export interface FamilyThread {
  readonly threadId: string;
  readonly projectId: string;
  readonly parentThreadId: string | null;
  readonly relationshipToParent: string | null;
}

export interface FamilyPeak {
  readonly familyThreadId: string;
  readonly projectId: string;
  readonly peakBytes: number;
}

/**
 * Each family's memory now: the sum of what its members' slices hold, or the largest member's own
 * peak when that was higher. `sliceKey` names a thread's slice (`worldThreadKey` without `t3-`).
 */
export function familyPeaks(
  slices: ReadonlyArray<ThreadSliceMemory>,
  threads: ReadonlyArray<FamilyThread>,
  sliceKey: (threadId: string) => string,
): ReadonlyArray<FamilyPeak> {
  const byId = new Map(threads.map((thread) => [thread.threadId, thread]));
  const byKey = new Map(slices.map((slice) => [slice.key, slice]));
  const families = new Map<string, { projectId: string; current: number; peak: number }>();
  for (const thread of threads) {
    const slice = byKey.get(sliceKey(thread.threadId));
    if (slice === undefined) continue;
    const { familyThreadId, projectId } = familyOf(thread, byId);
    const family = families.get(familyThreadId) ?? { projectId, current: 0, peak: 0 };
    family.current += slice.currentBytes;
    family.peak = Math.max(family.peak, slice.peakBytes);
    families.set(familyThreadId, family);
  }
  return [...families].map(([familyThreadId, family]) => ({
    familyThreadId,
    projectId: family.projectId,
    peakBytes: Math.max(family.current, family.peak),
  }));
}

export function familyOf(
  thread: FamilyThread,
  byId: ReadonlyMap<string, FamilyThread>,
): { readonly familyThreadId: string; readonly projectId: string } {
  let root = thread;
  const seen = new Set([root.threadId]);
  while (root.relationshipToParent === "subagent" && root.parentThreadId !== null) {
    const parent = byId.get(root.parentThreadId);
    if (parent === undefined || seen.has(parent.threadId)) break;
    seen.add(parent.threadId);
    root = parent;
  }
  return {
    familyThreadId:
      root.relationshipToParent === "subagent" && root.parentThreadId !== null
        ? root.parentThreadId
        : root.threadId,
    projectId: root.projectId,
  };
}

/** The 75th percentile of the peaks, or undefined with fewer than `MIN_FAMILIES`. */
export function projectPeak(peaks: ReadonlyArray<number>): number | undefined {
  if (peaks.length < MIN_FAMILIES) return undefined;
  const sorted = peaks.toSorted((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.75) - 1];
}
