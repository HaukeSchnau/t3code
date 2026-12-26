import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import {
  buildVoiceIntentProjectsCatalog,
  createVoiceIntentHandler,
  isPinnedVoiceThreadRequest,
  resolveVoiceIntentPressAction,
  resolveVoiceThreadProject,
  type VoiceThreadIntentRequest,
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
  request: {},
  lastThreadProject: undefined,
};

describe("choosing a voice thread project", () => {
  it("uses both IDs from a pinned shortcut and prefers a live match over an archived copy", () => {
    const request = ref(other);
    expect(isPinnedVoiceThreadRequest(request)).toBe(true);
    expect(isPinnedVoiceThreadRequest({})).toBe(false);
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

  it("returns null instead of silently redirecting when a pinned project is unavailable", () => {
    expect(
      resolveVoiceThreadProject({
        ...list,
        request: ref(project("Removed")),
        lastThreadProject: ref(alpha),
      }),
    ).toBeNull();
  });

  it("prefers lastThreadProject for unpinned requests and falls back to latest activity", () => {
    expect(
      resolveVoiceThreadProject({
        ...list,
        lastThreadProject: ref(alpha),
      }),
    ).toBe(alpha);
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

  it("publishes only pickable projects sorted stably by title then environment label", () => {
    const catalog = buildVoiceIntentProjectsCatalog({
      ...list,
      projects: [...list.projects, project("Charlie"), { ...project("Hidden"), isScratch: true }],
      environmentLabel: (id) => (id === other.environmentId ? "Laptop" : "Server"),
    });
    expect(catalog.projects).toEqual([
      { environmentId: "away", projectId: "Alpha", title: "Alpha", environmentLabel: "Laptop" },
      { environmentId: "home", projectId: "Alpha", title: "Alpha", environmentLabel: "Server" },
      { environmentId: "home", projectId: "Beta", title: "Beta", environmentLabel: "Server" },
      { environmentId: "home", projectId: "Charlie", title: "Charlie", environmentLabel: "Server" },
    ]);
  });
});

describe("pressing the Action Button", () => {
  const base = { startPending: false, sendPending: false, hasSendHandler: true };

  it("starts from idle or error, and cancels if a start is armed or preparing", () => {
    for (const phase of ["idle", "error"] as const) {
      expect(resolveVoiceIntentPressAction({ ...base, phase }).kind).toBe("startNewThread");
      expect(resolveVoiceIntentPressAction({ ...base, phase, startPending: true }).kind).toBe(
        "cancel",
      );
    }
    expect(resolveVoiceIntentPressAction({ ...base, phase: "preparing" }).kind).toBe("cancel");
  });

  it("queues a send when a send handler is registered and ignores extra presses once send is queued", () => {
    for (const phase of ["recording", "transcribing", "post-processing"] as const) {
      expect(resolveVoiceIntentPressAction({ ...base, phase }).kind).toBe("queueSend");
      expect(resolveVoiceIntentPressAction({ ...base, phase, sendPending: true }).kind).toBe(
        "noop",
      );
    }
  });

  it("falls back to stop when recording has no send handler, and no-ops during transcription", () => {
    expect(
      resolveVoiceIntentPressAction({ ...base, phase: "recording", hasSendHandler: false }).kind,
    ).toBe("stop");
    for (const phase of ["transcribing", "post-processing"] as const) {
      expect(resolveVoiceIntentPressAction({ ...base, phase, hasSendHandler: false }).kind).toBe(
        "noop",
      );
    }
  });

  it("handles synchronous settlement without leaving a stale cancel handler", () => {
    let armed = false;
    const events: string[] = [];
    const handler = createVoiceIntentHandler({
      getState: () => ({ phase: "idle", ownerKey: null, ownerFocused: false, sendPending: false }),
      isAutoRecordArmed: () => armed,
      clearAutoRecord: () => {
        armed = false;
      },
      getSendHandler: () => undefined,
      startNewThread: (request: VoiceThreadIntentRequest, onSettled) => {
        onSettled();
        if (request.projectId === "Removed") {
          events.push("picker");
        } else {
          armed = true;
          events.push("draft");
        }
        return () => events.push("cancelled-start");
      },
      openDraft: () => {},
      stop: () => {},
      cancel: () => events.push("cancel"),
    });

    handler.handle(ref(project("Removed")));
    handler.handle({});
    handler.handle({});
    expect(events).toEqual(["picker", "draft", "cancel"]);
  });

  it("cancels an in-flight asynchronous start on a second press", () => {
    const events: string[] = [];
    const settlements: Array<() => void> = [];
    const handler = createVoiceIntentHandler({
      getState: () => ({ phase: "idle", ownerKey: null, ownerFocused: false, sendPending: false }),
      isAutoRecordArmed: () => false,
      clearAutoRecord: () => {},
      getSendHandler: () => undefined,
      startNewThread: (_request, onSettled) => {
        events.push("start");
        settlements.push(onSettled);
        return () => events.push("cancelled-start");
      },
      openDraft: () => {},
      stop: () => {},
      cancel: () => events.push("cancel"),
    });

    handler.handle({});
    handler.handle({});
    settlements[0]?.();
    handler.handle({});
    expect(events).toEqual(["start", "cancelled-start", "cancel", "start"]);
  });
});
