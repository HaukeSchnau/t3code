import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadAskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { makeThreadShellFixture } from "../../test-fixtures";
import { triageDeckThreads, triagePageView } from "./triageDeck";

const NOW = "2026-06-01T12:00:00.000Z";

function project(environment: string, id: string, isScratch: boolean): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environment),
    id: ProjectId.make(id),
    title: isScratch ? "No project" : id,
    workspaceRoot: `/${environment}/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...(isScratch ? { isScratch: true } : {}),
  };
}

describe("triageDeckThreads", () => {
  it("deals the Needs you rows under the list's project filter, a legacy scratch key included", () => {
    const projects = [
      project("local", "scratch-local", true),
      project("remote", "scratch-remote", true),
      project("remote", "ordinary", false),
    ];
    const threads = projects.map((owner) =>
      makeThreadShellFixture({
        environmentId: owner.environmentId,
        projectId: owner.id,
        id: ThreadId.make(`thread-${owner.id}`),
        title: owner.id,
        openAsks: [
          {
            id: ThreadAskId.make(`turn_end:${owner.id}`),
            source: { type: "turn_end", runId: RunId.make(`run-${owner.id}`) },
            text: "Which one?",
            // One of them is in the list's folded "Older" group.
            raisedAt: owner.isScratch ? "2026-06-01T10:00:00.000Z" : "2026-05-01T10:00:00.000Z",
          },
        ],
      }),
    );
    const deck = (selectedProjectKey: string | null, all = false) =>
      triageDeckThreads({
        all,
        threads,
        projects,
        options: {
          selectedEnvironmentId: null,
          selectedProjectKey,
          projectGroupingMode: "separate",
        },
        now: NOW,
      })
        .map((thread) => thread.id)
        .sort();

    expect(deck(null)).toHaveLength(3);
    // The summary after a night counted them all, so a tap on it deals them all.
    expect(deck(derivePhysicalProjectKey(projects[2]!))).toHaveLength(1);
    expect(deck(derivePhysicalProjectKey(projects[2]!), true)).toHaveLength(3);
    // A "No project" filter saved before scratch homes were shared names one host's scratch
    // project; Home reads it as every scratch thread, and so does triage.
    expect(deck(derivePhysicalProjectKey(projects[0]!))).toEqual([
      "thread-scratch-local",
      "thread-scratch-remote",
    ]);
  });
});

describe("triageDeckThreads, opened from an ask line", () => {
  it("deals the snoozed thread whose ask line was tapped", () => {
    const owner = project("local", "app", false);
    const snoozed = makeThreadShellFixture({
      environmentId: owner.environmentId,
      projectId: owner.id,
      id: ThreadId.make("thread-snoozed"),
      title: "Snoozed",
      snoozedAt: "2026-06-01T11:00:00.000Z",
      snoozedUntil: "2026-06-02T00:00:00.000Z",
      openAsks: [
        {
          id: ThreadAskId.make("turn_end:snoozed"),
          source: { type: "turn_end", runId: RunId.make("run-snoozed") },
          text: "Ship it?",
          raisedAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    });
    const deck = (include?: { environmentId: string; threadId: string }) =>
      triageDeckThreads({
        threads: [snoozed],
        projects: [owner],
        options: {
          selectedEnvironmentId: null,
          selectedProjectKey: null,
          projectGroupingMode: "separate",
        },
        now: NOW,
        ...(include === undefined ? {} : { include }),
      }).map((thread) => thread.id);
    expect(deck()).toEqual([]);
    expect(deck({ environmentId: owner.environmentId, threadId: snoozed.id })).toEqual([
      snoozed.id,
    ]);
  });
});

describe("triagePageView", () => {
  it("keeps the page's picked version and heights, and starts another page at its newest", () => {
    const onA = { renderId: "page-a", selected: 0, heights: new Map([["page-a-v1", 320]]) };
    expect(triagePageView(onA, "page-a")).toBe(onA);
    expect(triagePageView(onA, "page-b")).toEqual({
      renderId: "page-b",
      selected: undefined,
      heights: new Map(),
    });
  });
});
