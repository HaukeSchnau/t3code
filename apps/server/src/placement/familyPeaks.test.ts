import { describe, expect, it } from "@effect/vitest";

import { type FamilyThread, familyPeaks, projectPeak } from "./familyPeaks.ts";

const GiB = 1024 ** 3;
const thread = (
  threadId: string,
  parentThreadId: string | null = null,
  relationshipToParent: string | null = parentThreadId === null ? null : "subagent",
): FamilyThread => ({ threadId, projectId: "t3code", parentThreadId, relationshipToParent });
const slice = (threadId: string, currentGiB: number, peakGiB: number) => ({
  key: `key-${threadId}`,
  currentBytes: currentGiB * GiB,
  peakBytes: peakGiB * GiB,
});
const peaks = (slices: Parameters<typeof familyPeaks>[0], threads: ReadonlyArray<FamilyThread>) =>
  familyPeaks(slices, threads, (threadId) => `key-${threadId}`);

describe("familyPeaks", () => {
  it("counts a thread's delegated tasks, however deep, toward the thread that started them", () => {
    expect(
      peaks(
        [slice("parent", 1, 2), slice("child", 2, 3), slice("grandchild", 2, 2)],
        [thread("parent"), thread("child", "parent"), thread("grandchild", "child")],
      ),
    ).toEqual([{ familyThreadId: "parent", projectId: "t3code", peakBytes: 5 * GiB }]);
  });

  it("keeps a member's own peak when the family holds less now", () => {
    expect(peaks([slice("parent", 1, 6)], [thread("parent")])).toEqual([
      { familyThreadId: "parent", projectId: "t3code", peakBytes: 6 * GiB },
    ]);
  });

  it("gives a fork a family of its own", () => {
    expect(
      peaks(
        [slice("original", 1, 1), slice("fork", 2, 2)],
        [thread("original"), thread("fork", "original", "fork")],
      ).map((family) => family.familyThreadId),
    ).toEqual(["original", "fork"]);
  });

  it("files a delegated task whose parent runs elsewhere under that parent", () => {
    expect(peaks([slice("child", 2, 2)], [thread("child", "remote-parent")])).toEqual([
      { familyThreadId: "remote-parent", projectId: "t3code", peakBytes: 2 * GiB },
    ]);
  });

  it("leaves out threads without a slice", () => {
    expect(peaks([], [thread("parent")])).toEqual([]);
  });
});

describe("projectPeak", () => {
  it("is the 75th percentile once a project has three families", () => {
    expect(projectPeak([1, 2])).toBeUndefined();
    expect(projectPeak([4, 1, 3, 2])).toBe(3);
  });
});
