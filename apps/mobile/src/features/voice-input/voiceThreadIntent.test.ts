import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildVoiceIntentProjectsCatalog,
  canAutoStartVoiceRecording,
  resolveVoiceIntentPressAction,
  resolveVoiceThreadProject,
} from "./voiceThreadIntentModel";

function project(id: string, environment = "home"): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make(environment),
    title: id,
    workspaceRoot: "/work/" + id,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

const alpha = project("Alpha");
const other = project("Alpha", "away");
const beta = project("Beta");
const archived = { ...project("Archived"), archivedAt: "2026-05-01T00:00:00Z" };
const scratch = project("Temporary");
const ref = (p: EnvironmentProject) => ({ environmentId: p.environmentId, projectId: p.id });
const list = {
  projects: [archived, scratch, beta, alpha, other],
  threads: [
    { ...ref(other), updatedAt: "2026-03-01T00:00:00Z" },
    { ...ref(scratch), updatedAt: "2026-05-01T00:00:00Z" },
    { ...ref(other), updatedAt: "2026-01-01T00:00:00Z" },
    { ...ref(beta), updatedAt: "2026-02-01T00:00:00Z" },
    { ...ref(archived), updatedAt: "2026-06-01T00:00:00Z" },
    { ...ref(project("Removed")), updatedAt: "2026-07-01T00:00:00Z" },
  ],
  serverConfigs: new Map([
    [scratch.environmentId, { scratchWorkspaceRoot: scratch.workspaceRoot }],
  ]),
  request: { id: "press" },
  lastThreadProject: undefined,
};

describe("choosing a voice thread project", () => {
  it("uses both IDs from the shortcut and prefers a live match over an archived copy", () => {
    const request = { id: "press", ...ref(other) };
    const stale = { ...other, archivedAt: archived.archivedAt };
    expect(
      resolveVoiceThreadProject({
        ...list,
        request,
        projects: [alpha, stale, other],
        lastThreadProject: ref(alpha),
      }),
    ).toBe(other);
    expect(resolveVoiceThreadProject({ ...list, request, projects: [alpha, stale] })).toBe(stale);
  });

  it("prefers the last opened project to newer activity when a saved project is missing", () => {
    expect(
      resolveVoiceThreadProject({
        ...list,
        request: { id: "press", ...ref(project("Removed")) },
        lastThreadProject: ref(alpha),
      }),
    ).toBe(alpha);
  });

  it("skips missing, archived and scratch defaults and keeps the latest thread per environment", () => {
    for (const previous of [archived, scratch, project("Missing")]) {
      expect(resolveVoiceThreadProject({ ...list, lastThreadProject: ref(previous) })).toBe(other);
    }
    expect(resolveVoiceThreadProject({ ...list, threads: [] })).toBe(beta);
    expect(
      resolveVoiceThreadProject({
        ...list,
        projects: [archived, scratch, { ...beta, isScratch: true }],
      }),
    ).toBeNull();
  });

  it("publishes only pickable project IDs, names and environments in activity then title order", () => {
    const catalog = buildVoiceIntentProjectsCatalog({
      ...list,
      projects: [...list.projects, project("Charlie"), { ...project("Hidden"), isScratch: true }],
      environmentLabel: (id) => (id === other.environmentId ? "Laptop" : "Server"),
    });
    expect(catalog.projects).toEqual([
      { environmentId: "away", projectId: "Alpha", title: "Alpha", environmentLabel: "Laptop" },
      { environmentId: "home", projectId: "Beta", title: "Beta", environmentLabel: "Server" },
      { environmentId: "home", projectId: "Alpha", title: "Alpha", environmentLabel: "Server" },
      { environmentId: "home", projectId: "Charlie", title: "Charlie", environmentLabel: "Server" },
    ]);
  });
});

describe("pressing the Action Button", () => {
  const composer = { ownerKey: "draft", canSendAfterDictation: true, sendPending: false };
  const focused = { ownerKey: "draft", ownerFocused: true, composer };

  it("starts from idle or error and cancels while preparing", () => {
    for (const phase of ["idle", "error"] as const) {
      expect(resolveVoiceIntentPressAction({ ...focused, phase, ownerKey: null }).kind).toBe(
        "startNewThread",
      );
    }
    expect(resolveVoiceIntentPressAction({ ...focused, phase: "preparing" }).kind).toBe("cancel");
  });

  it("queues a send for the owner, reopening it first if necessary", () => {
    for (const phase of ["recording", "transcribing", "post-processing"] as const) {
      expect(resolveVoiceIntentPressAction({ ...focused, phase }).kind).toBe("queueSend");
      expect(resolveVoiceIntentPressAction({ ...focused, phase, ownerFocused: false }).kind).toBe(
        "openAndQueueSend",
      );
    }
  });

  it("stops a blocked recording and ignores extra presses once send is already queued", () => {
    for (const blocked of [
      undefined,
      { ...composer, ownerKey: "different" },
      { ...composer, canSendAfterDictation: false },
    ]) {
      const input = { ...focused, composer: blocked };
      expect(resolveVoiceIntentPressAction({ ...input, phase: "recording" }).kind).toBe("stop");
      expect(
        resolveVoiceIntentPressAction({ ...input, phase: "recording", ownerFocused: false }).kind,
      ).toBe("openAndStop");
      for (const phase of ["transcribing", "post-processing"] as const) {
        expect(resolveVoiceIntentPressAction({ ...input, phase }).kind).toBe("noop");
      }
    }
    for (const phase of ["recording", "transcribing", "post-processing"] as const) {
      expect(
        resolveVoiceIntentPressAction({
          ...focused,
          phase,
          composer: { ...composer, sendPending: true },
        }).kind,
      ).toBe("noop");
      expect(
        resolveVoiceIntentPressAction({ ...focused, phase, composer: undefined, sendPending: true })
          .kind,
      ).toBe("noop");
    }
  });
});

it("requires a foreground, focused, enabled composer with hydrated settings and a usable audio route", () => {
  const ready = {
    appActive: true,
    ownerFocused: true,
    disabled: false,
    preferencesLoaded: true,
    voiceGrantLoaded: true,
    hasRecordingHandler: false,
    isTranscriberAvailable: true,
  };
  expect(canAutoStartVoiceRecording(ready)).toBe(true);
  expect(
    canAutoStartVoiceRecording({
      ...ready,
      isTranscriberAvailable: false,
      hasRecordingHandler: true,
    }),
  ).toBe(true);
  for (const blocked of [
    { appActive: false },
    { ownerFocused: false },
    { disabled: true },
    { preferencesLoaded: false },
    { voiceGrantLoaded: false },
    { isTranscriberAvailable: false },
  ]) {
    expect(canAutoStartVoiceRecording({ ...ready, ...blocked })).toBe(false);
  }
});
