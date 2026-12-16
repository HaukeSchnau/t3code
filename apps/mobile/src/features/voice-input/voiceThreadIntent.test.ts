import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildVoiceIntentProjectsCatalog,
  isPinnedVoiceThreadRequest,
  resolveVoiceIntentPressAction,
  resolveVoiceThreadProject,
  type VoiceThreadIntentRequest,
} from "./voiceThreadIntentModel";

const runtimeMocks = vi.hoisted(() => {
  const dispatched: unknown[] = [];
  let listener: ((request: VoiceThreadIntentRequest) => void) | null = null;
  const session = {
    getSnapshot: () => ({
      state: { phase: "idle" as const, error: null, errorAction: null },
      ownerKey: null as string | null,
      focusedOwners: new Set<string>(),
      pendingSendOwnerKey: null as string | null,
    }),
    openDraft: vi.fn(),
    stop: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(),
  };
  return {
    dispatched,
    getListener: () => listener,
    setListener: (next: ((request: VoiceThreadIntentRequest) => void) | null) => {
      listener = next;
    },
    session,
  };
});

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("@react-navigation/native", () => ({
  CommonActions: { navigate: (name: string) => ({ type: "NAVIGATE", payload: { name } }) },
  useRoute: () => ({ params: undefined }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => undefined }));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    addListener: (_event: string, fn: (request: VoiceThreadIntentRequest) => void) => {
      runtimeMocks.setListener(fn);
      return {
        remove: () => {
          if (runtimeMocks.getListener() === fn) runtimeMocks.setListener(null);
        },
      };
    },
    setVoiceIntentProjects: vi.fn(),
  }),
}));
vi.mock("../../lib/appState", () => ({ useAppActive: () => true }));
vi.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: { dispatch: (action: unknown) => runtimeMocks.dispatched.push(action) },
  whenRootNavigationReady: (callback: () => void) => callback(),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "req-1" }));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  markWorkspaceThreadReopened: vi.fn(),
}));
vi.mock("../threads/new-task-flow-state", () => ({
  INACTIVE_FLOW_KEY: "inactive",
  newTaskFlowKey: () => undefined,
  newTaskFlowStateAtom: () => Atom.make({ draftKey: null }),
}));
vi.mock("./VoiceInputProvider", () => ({
  voiceInputAtom: Atom.make({ session: runtimeMocks.session }),
  voiceInputAvailableAtom: Atom.make(true),
}));
vi.mock("./voiceDestination", () => ({ voiceGrantLoadedAtom: Atom.make(true) }));
vi.mock("../../state/shell", () => ({ shellCachesReadAtom: Atom.make(true) }));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make(AsyncResult.success({})),
}));
vi.mock("../../state/projects", () => ({
  environmentProjects: { projectsAtom: Atom.make<ReadonlyArray<EnvironmentProject>>([]) },
  projectEnvironment: { openScratch: {} },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellsAtom: Atom.make([]) },
}));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: Atom.make(new Map()),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: Atom.make(new Map()) },
}));
vi.mock("../../state/workspace", () => ({
  workspaceConnections: { environmentsAtom: Atom.make([]) },
  workspaceStateAtom: Atom.make({
    isLoadingConnections: false,
    hasPendingShellSnapshot: false,
    hasConnectingEnvironment: false,
    hasSyncingConnectedEnvironment: false,
  }),
}));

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
});

describe("installVoiceThreadIntent synchronous warm launch", () => {
  it("settles synchronously without leaving a stale cancel handler or throwing before initialization", async () => {
    const { appAtomRegistry } = await import("../../state/atom-registry");
    const { environmentProjects } = await import("../../state/projects");
    const { installVoiceThreadIntent } = await import("./voiceThreadIntent");
    appAtomRegistry.set(environmentProjects.projectsAtom, [alpha]);
    runtimeMocks.dispatched.length = 0;

    const dispose = installVoiceThreadIntent();
    try {
      const fire = runtimeMocks.getListener();
      expect(fire).toBeTypeOf("function");
      // Missing pinned project settles synchronously to NewTaskProject without arming auto-record.
      fire!(ref(project("Removed")));
      expect(runtimeMocks.dispatched).toEqual([{ type: "NAVIGATE", payload: { name: "NewTaskProject" } }]);

      // Next press must open a draft immediately rather than cancelling a stale start handler.
      fire!({});
      expect(runtimeMocks.dispatched).toHaveLength(2);
      expect(runtimeMocks.dispatched[1]).toMatchObject({
        type: "SELECT_WORKSPACE_DETAIL",
        payload: {
          detail: {
            name: "Thread",
            params: { draft: { environmentId: "home", projectId: "Alpha" } },
          },
        },
      });

      // A press while that draft's auto-record is still armed cancels instead of opening another draft.
      fire!({});
      expect(runtimeMocks.dispatched).toHaveLength(2);
      expect(runtimeMocks.session.cancel).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });
});
