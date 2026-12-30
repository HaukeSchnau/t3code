import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { NEEDS_YOU_WS_METHODS, type NeedsYouSubject } from "@t3tools/contracts/needsYou";
import type {
  DesktopThreadNotification,
  DesktopThreadNotificationEvent,
} from "@t3tools/contracts/ipc";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { fakeTimers, stubGlobal } from "../../test/render";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  onlyWhenNeeded: false,
  quietHours: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
      get quietThreadShellsAtom() {
        return listedShellsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/needsYou"), () => ({
  needsYouSubjectsAtom: ((target: { readonly environmentId: string }) =>
    subjectsAtom(target.environmentId)) as never,
}));
vi.mock(import("../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentProjects: {
      ...actual.environmentProjects,
      get projectsAtom() {
        return projectsAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  isClientSettingsHydrated: () => true,
  subscribeClientSettingsHydration: () => () => undefined,
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
    notificationsOnlyWhenNeeded: state.onlyWhenNeeded,
    quietHours: state.quietHours,
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { createLayoutState, findLayoutTab } from "../layout/layoutModel";
import { useLayoutStore } from "../layout/layoutStore";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { useUiStateStore } from "../uiStateStore";
import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const subjectsAtom = Atom.family((_id: string) =>
  Atom.make<AsyncResult.AsyncResult<{ readonly subjects: ReadonlyArray<NeedsYouSubject> }>>(
    AsyncResult.initial(),
  ),
);
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make<ReadonlyMap<string, "approval" | "user_input">>(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
const listedShellsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
const projectsAtom = Atom.make(
  ["project", "other"].map((id) => ({
    id,
    environmentId: "one",
    title: id,
    workspaceRoot: `/repo/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
    scripts: [],
  })),
);
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  /** The browser rejects the next one, as some do although they grant the permission. */
  static rejectNext = false;
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    if (TestNotification.rejectNext) {
      TestNotification.rejectNext = false;
      throw new TypeError("Illegal constructor");
    }
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
  snoozedAt: null as string | null,
  snoozedUntil: null as string | null,
  // The asks the subjects below are about, open until a test answers them.
  openAsks: ["a", "turn_end:r", "r-one", "r-two"] as ReadonlyArray<string>,
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    openAsks: input.openAsks.map((id) => ({
      id,
      source: { type: "turn_end", runId: "turn" },
      text: "Pick one?",
      raisedAt: "2026-09-13T07:04:00.000Z",
    })),
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    snoozedAt: input.snoozedAt ? DateTime.makeUnsafe(input.snoozedAt) : null,
    snoozedUntil: input.snoozedUntil ? DateTime.makeUnsafe(input.snoozedUntil) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
/** Waits until every tab released the claims lock, so their presentations are done. */
async function claimsSettled() {
  await navigator.locks.request("t3code:needs-you-claims", () => undefined);
}

/** Holds the claims lock, as another tab does, until the returned function releases it. */
async function holdClaims() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await new Promise<void>((granted) => {
    void navigator.locks.request("t3code:needs-you-claims", () => {
      granted();
      return released;
    });
  });
  return release;
}

const savedCursor = (environmentId: string) =>
  window.localStorage.getItem(`t3code:needs-you-cursor:${environmentId}`);

const PUBLISHED_AT = "2026-09-13T07:05:00.000Z";

const subject = (
  id: string,
  version: number,
  overrides: Partial<NeedsYouSubject> = {},
): NeedsYouSubject => ({
  id,
  version,
  source: "request",
  kind: "input",
  threadId: ThreadId.make("thread"),
  at: PUBLISHED_AT,
  publishedAt: PUBLISHED_AT,
  resolved: false,
  superseded: false,
  ...overrides,
});

/** The environment's subjects as its server streams them. */
function stream(environmentId: string, ...subjects: ReadonlyArray<NeedsYouSubject>) {
  registry.set(subjectsAtom(environmentId), AsyncResult.success({ subjects }));
}

/** The environment's subjects as its server streams them, then the presentations they cause. */
async function publish(environmentId: string, ...subjects: ReadonlyArray<NeedsYouSubject>) {
  stream(environmentId, ...subjects);
  await claimsSettled();
}

const titles = () => TestNotification.sent.map(({ title }) => title);

// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.onlyWhenNeeded = false;
  state.quietHours = false;
  state.settingsListeners.clear();
  const unfiltered = { sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] };
  useUiStateStore.setState(unfiltered);
  stack.defer(() => useUiStateStore.setState(unfiltered));
  registry.set(environmentIdsAtom, ["one", "two"]);
  registry.set(noRequestsAtom, new Map());
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  TestNotification.rejectNext = false;
  window.localStorage.removeItem("t3code:needs-you-claims");
  window.localStorage.removeItem("t3code:needs-you-night");
  // This browser watched both environments before, so what they publish now is new.
  for (const id of ["one", "two"])
    window.localStorage.setItem(`t3code:needs-you-cursor:${id}`, "0");
  // Alerts older than ten minutes are history; the shells below happen just before this.
  vi.setSystemTime(new Date("2026-09-13T07:06:00.000Z"));
  stack.defer(() => void vi.useRealTimers());
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it.each([
  ["approval", "Approval needed"],
  ["input", "Input needed"],
] as const)(
  "presents a request for %s, opens it on click, and closes it when notifications are disabled",
  async (kind, title) => {
    await using app = setup();
    app.start();
    await publish("one", subject("request:q", 1, { kind }));
    const notification = TestNotification.sent[0]!;
    expect(notification.title).toBe(title);
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(notification.close).toHaveBeenCalled();
  },
);

/** The Windows desktop app's native notifications, which report back through `emit`. */
function windowsDesktop() {
  const show = vi.fn<(notification: DesktopThreadNotification) => Promise<boolean>>(
    async () => true,
  );
  const close = vi.fn(async () => undefined);
  const revealWindow = vi.fn(async () => undefined);
  const listeners = new Set<(event: DesktopThreadNotificationEvent) => void>();
  const bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "win32",
    getLocalEnvironmentEnabled: () => true,
    threadNotifications: {
      show,
      close,
      setReady: async () => undefined,
      onEvent: (listener: (event: DesktopThreadNotificationEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    revealWindow,
    onNotificationBadgeClear: () => () => undefined,
  });
  return {
    show,
    close,
    revealWindow,
    emit: (event: DesktopThreadNotificationEvent) => {
      for (const listener of listeners) listener(event);
    },
    [Symbol.dispose]: () => bridge[Symbol.dispose](),
  };
}

it("uses native Windows completion notifications without a persistent browser banner", async () => {
  await using app = setup();
  using desktop = windowsDesktop();
  const { show, close, revealWindow, emit } = desktop;
  state.shells.set("one", withSideChat());
  app.start();
  await publish("one", sideChatDone);
  expect(show).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: "one",
      threadId: "side-chat",
      sideChatParentId: "parent",
      title: "Thread completed",
      body: "Side question",
      tag: expect.stringMatching(/^[a-f0-9]{16}$/),
    }),
  );
  expect(TestNotification.sent).toEqual([]);
  const shown = show.mock.calls[0]![0];
  const parent = { environmentId: shown.environmentId, threadId: ThreadId.make("parent") };
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => useRightPanelStore.getState().removeThread(parent));

  // A saved remote can load before the primary environment and its threads.
  app.setEnvironmentIds(["two"]);
  state.shells.set("one", { status: "empty", snapshot: Option.none() });
  close.mockClear();
  const clicked = { ...shown, id: "c815595b-7739-4ff0-aef9-ec101a341639" };
  emit({ type: "restore", notifications: [clicked] });
  emit({ type: "activated", target: clicked });
  expect(revealWindow).toHaveBeenCalledTimes(1);
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: parent,
  });
  expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, parent)?.id).toBe(
    "thread:side-chat",
  );

  const retained = { ...shown, id: "36dd0c75-70bf-4123-a79f-53444c5b3ab7" };
  emit({ type: "restore", notifications: [retained] });
  app.setEnvironmentIds(["two", "one"]);
  state.shells.set("one", withSideChat());
  expect(close).not.toHaveBeenCalled();
  app.setEnvironmentIds(["two"]);
  expect(close).toHaveBeenCalledWith(retained.id);
  emit({ type: "failed", notification: retained });
  expect(TestNotification.sent).toEqual([]);
});

it("withdraws a restored Windows notification once its need ended or its finished turn was read", async () => {
  await using app = setup();
  using desktop = windowsDesktop();
  const { show, close, emit } = desktop;
  // A thread has one notification, so the finished turn is in a thread of its own.
  const readId = ThreadId.make("read");
  state.shells.set("one", shell({}, { id: readId }));
  app.start();
  const done = subject("run:r", 2, { source: "run", kind: "completed", threadId: readId });
  await publish("one", subject("request:q", 1), done);
  const [need, finished] = show.mock.calls.map(([notification]) => notification);
  // The page reloads: the desktop app hands back what it still shows.
  app.setEnvironmentIds([]);
  close.mockClear();
  emit({ type: "restore", notifications: [need!, finished!] });
  app.setEnvironmentIds(["one"]);
  expect(close).not.toHaveBeenCalled();
  state.shells.set("one", {
    status: "live",
    snapshot: Option.some({
      threads: [
        toV2ThreadShell(thread),
        {
          ...toV2ThreadShell({ ...thread, id: readId }),
          lastVisitedAt: DateTime.makeUnsafe("2026-09-13T07:05:30.000Z"),
        },
      ],
    }),
  });
  expect(close.mock.calls).toEqual([[finished!.id]]);
  await publish("one", subject("request:q", 3, { resolved: true }), done);
  expect(close.mock.calls).toEqual([[finished!.id], [need!.id]]);
});

it("falls back to a tracked browser notification when native delivery fails", async () => {
  await using app = setup();
  using desktop = windowsDesktop();
  const { show, close, emit } = desktop;
  state.mode = "notifications-and-sound";
  app.start();
  await publish("one", subject("request:q", 1, { kind: "approval" }));
  expect(show).toHaveBeenCalledTimes(1);
  const shown = show.mock.calls[0]![0];
  expect(TestNotification.sent).toHaveLength(0);
  emit({ type: "failed", notification: shown });
  emit({ type: "failed", notification: shown });
  expect(TestNotification.sent).toHaveLength(1);
  const notification = TestNotification.sent[0]!;
  expect(notification.title).toBe("Approval needed");
  expect(notification.options).toMatchObject({
    body: "Test thread",
    tag: expect.stringContaining(shown.tag),
  });
  expect(state.sound).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledWith(shown.id);
  expect(notification.close).not.toHaveBeenCalled();
  state.mode = "off";
  app.changeSettings();
  expect(notification.close).toHaveBeenCalledOnce();
});

it("asks for the user when a finished run ended on blocked tool calls, also when only notifying on need", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  state.onlyWhenNeeded = true;
  const latestTurn = {
    turnId: "blocked",
    state: "completed",
    completedAt: "2026-09-13T07:05:00.000Z",
  };
  state.shells.set("one", {
    status: "live",
    snapshot: Option.some({
      threads: [
        {
          ...toV2ThreadShell({ ...thread, latestTurn, openAsks: [] }),
          latestRunPermissionDenied: true,
        },
      ],
    }),
  });
  app.start();
  await publish("one", subject("run:blocked", 1, { source: "run", kind: "completed" }));
  expect(titles()).toEqual(["Input needed"]);
  expect(state.sound.mock.calls).toEqual([["input", expect.any(Function)]]);
});

const listed = (
  id: string,
  flags: Partial<typeof thread>,
  waitingSince = SHELL_NOW,
  environmentId = "one",
) => {
  const raw = toV2ThreadShell({ ...thread, id, title: `Thread ${id}`, openAsks: [], ...flags });
  return presentThreadShell(EnvironmentId.make(environmentId), {
    ...raw,
    pendingRuntimeRequest: raw.pendingRuntimeRequest && {
      ...raw.pendingRuntimeRequest,
      createdAt: waitingSince,
    },
  } as never);
};

it("badges how many threads need you, through focus and notification modes", async () => {
  await using app = setup();
  app.start();
  expect(state.badge).toHaveBeenLastCalledWith(0);
  registry.set(listedShellsAtom, [
    listed("approval", { hasPendingApprovals: true }),
    listed("question", { hasPendingUserInput: true }),
    listed("working", {}),
  ]);
  expect(state.badge).toHaveBeenLastCalledWith(2);
  window.dispatchEvent(new Event("focus"));
  state.mode = "off";
  app.changeSettings();
  expect(state.badge).toHaveBeenLastCalledWith(2);
  registry.set(listedShellsAtom, [listed("question", { hasPendingUserInput: true })]);
  expect(state.badge.mock.calls).toEqual([[0], [2], [1]]);
});

it("presents each subject once per browser, across reconnects, a second tab and a reload", async () => {
  await using app = setup();
  app.start();
  await publish("one", subject("request:q", 1));
  // The stream sends its snapshot again after a reconnect.
  await publish("one", subject("request:q", 1));
  // A second tab finds the same snapshot.
  app.start();
  await claimsSettled();
  expect(titles()).toEqual(["Input needed"]);
  // A page loaded later resumes from the version this browser saw last.
  app.start();
  await publish(
    "one",
    subject("request:q", 1),
    subject("run:r", 2, { source: "run", kind: "completed" }),
  );
  expect(titles()).toEqual(["Input needed", "Thread completed"]);
});

it("treats what a first-time browser finds as history, then presents what comes after", async () => {
  await using app = setup();
  window.localStorage.removeItem("t3code:needs-you-cursor:one");
  app.start();
  await publish("one", subject("request:q", 1));
  expect(titles()).toEqual([]);
  await publish("one", subject("request:q", 1), subject("request:q2", 2));
  expect(titles()).toEqual(["Input needed"]);
});

it("an ask that replaces its run's completion takes its place without a second sound", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  app.start();
  const done = subject("run:r", 1, { source: "run", kind: "completed" });
  await publish("one", done);
  await publish(
    "one",
    done,
    subject("ask:turn_end:r", 2, { source: "ask", text: "Pick one?", replaces: "run:r" }),
  );
  expect(titles()).toEqual(["Thread completed", "Input needed"]);
  const [completion, ask] = TestNotification.sent;
  expect(ask!.tag).toBe(completion!.tag);
  expect(state.sound).toHaveBeenCalledTimes(1);
  expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
});

it("stays quiet for finished turns but still alerts requests when only notifying on need", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  state.onlyWhenNeeded = true;
  app.start();
  await publish("one", subject("run:r", 1, { source: "run", kind: "completed" }));
  await publish("two", subject("request:q", 1, { kind: "approval" }));
  expect(titles()).toEqual(["Approval needed"]);
  expect(state.sound.mock.calls).toEqual([["input", expect.any(Function)]]);
});

it("notifies for a request added while a cursor-only snapshot keeps an older server's thread list", async () => {
  await using app = setup();
  const initial = shell({ openAsks: [] });
  state.shells.set("one", initial);
  app.start();
  registry.set(
    subjectsAtom("one"),
    AsyncResult.failure(Cause.die(`Unknown request tag: ${NEEDS_YOU_WS_METHODS.subscribe}`)),
  );

  state.shells.set("one", {
    ...initial,
    snapshot: Option.map(initial.snapshot, (value) => ({ ...value, snapshotSequence: 1 })),
  });
  registry.set(noRequestsAtom, new Map([["thread", "approval"]]));
  await claimsSettled();
  expect(titles()).toEqual(["Approval needed"]);
});

it("keeps macOS banners clickable through focus, until their thread opens", async () => {
  await using app = setup();
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "darwin",
    revealWindow: async () => {},
  });
  app.start();
  await publish("one", subject("request:q", 1));
  const first = TestNotification.sent[0]!;
  window.dispatchEvent(new Event("focus"));
  expect(first.close).not.toHaveBeenCalled();
  first.dispatchEvent(new Event("click"));
  expect(first.close).toHaveBeenCalledOnce();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
  });

  const done = subject("run:r", 1, { source: "run", kind: "completed" });
  await publish("two", done);
  await publish("two", done, subject("ask:turn_end:r", 2, { source: "ask", replaces: "run:r" }));
  const [, completion, ask] = TestNotification.sent;
  expect(ask!.tag).not.toBe(completion!.tag);
  completion!.dispatchEvent(new Event("close"));
  app.openThread("two", "thread");
  expect(ask!.close).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("focus"));
  app.openThread("two", "thread");
  expect(ask!.close).toHaveBeenCalledOnce();
});

it("gives each Windows notification its own tag and closes the one it replaces", async () => {
  await using app = setup();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  app.start();
  const done = subject("run:r", 1, { source: "run", kind: "completed" });
  await publish("one", done);
  await publish("one", done, subject("ask:turn_end:r", 2, { source: "ask", replaces: "run:r" }));
  const [completion, ask] = TestNotification.sent;
  expect(ask!.tag).not.toBe(completion!.tag);
  expect(completion!.close).toHaveBeenCalled();
  ask!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
  });
});

it("catching up, presents an ask in place of the Done it superseded, with its sound, or neither once it ended", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  app.start();
  const done = subject("run:r", 3, { source: "run", kind: "completed", superseded: true });
  const ask = subject("ask:turn_end:r", 2, { source: "ask", text: "Pick one?", replaces: "run:r" });
  await publish("one", ask, done);
  expect(titles()).toEqual(["Input needed"]);
  expect(state.sound.mock.calls).toEqual([["input", expect.any(Function)]]);
  // Skip before this browser caught up: it presents neither.
  await publish(
    "two",
    { ...done, threadId: ThreadId.make("thread") },
    subject("ask:turn_end:r", 4, { source: "ask", replaces: "run:r", resolved: true }),
  );
  expect(titles()).toEqual(["Input needed"]);
});

it("waits for a subject's thread to load, and an ask to open, before presenting it, and a reload starts before it", async () => {
  await using app = setup();
  state.shells.set("one", { status: "live", snapshot: Option.none() });
  app.start();
  await publish("one", subject("request:q", 1));
  expect(titles()).toEqual([]);
  expect(savedCursor("one")).toBe("0");
  state.shells.set("one", shell());
  await claimsSettled();
  expect(titles()).toEqual(["Input needed"]);
  expect(savedCursor("one")).toBe("1");
  // After a reconnect two snapshots queue behind another tab's claims. The first saves only the
  // versions it went through, not the second's, whose thread is not loaded yet.
  const release = await holdClaims();
  const loaded = subject("request:q2", 2);
  stream("one", subject("request:q", 1), loaded);
  const betweenSnapshots = navigator.locks.request("t3code:needs-you-claims", () =>
    savedCursor("one"),
  );
  stream(
    "one",
    subject("request:q", 1),
    loaded,
    subject("request:q3", 3, { threadId: ThreadId.make("other") }),
  );
  release();
  expect(await betweenSnapshots).toBe("2");
  await claimsSettled();
  expect(titles()).toEqual(["Input needed", "Input needed"]);
  expect(savedCursor("one")).toBe("2");
  state.shells.set("one", shell({}, { id: "other" }));
  await claimsSettled();
  expect(titles()).toEqual(["Input needed", "Input needed", "Input needed"]);
  expect(savedCursor("one")).toBe("3");
  // The shell shows an ask answered before the stream resolves it, or open only after its
  // subject came. Either way the ask waits until the shell shows it open.
  await publish("one", subject("ask:b", 4, { source: "ask" }));
  expect(titles()).toHaveLength(3);
  await publish("one", subject("ask:b", 5, { source: "ask", resolved: true }));
  expect(savedCursor("one")).toBe("5");
  await publish("one", subject("ask:c", 6, { source: "ask" }));
  expect(titles()).toHaveLength(3);
  state.shells.set("one", shell({ openAsks: ["c"] }, { id: "other" }));
  await claimsSettled();
  expect(titles()).toHaveLength(4);
  expect(savedCursor("one")).toBe("6");
});

it("presents a failure on a thread snoozed before it, also while a queued wake runs", async () => {
  await using app = setup();
  state.shells.set(
    "one",
    shell({ snoozedAt: "2026-09-13T07:04:00.000Z", snoozedUntil: "2026-09-13T09:00:00.000Z" }),
  );
  app.start();
  await publish(
    "one",
    subject("run:failed@1", 1, { source: "run", kind: "failed", at: "2026-09-13T07:05:00.000Z" }),
    // Anything else waits for the snooze to end.
    subject("request:q", 2),
  );
  expect(titles()).toEqual(["Thread failed"]);
});

it("presents nothing that was resolved, and closes what it presented once it is", async () => {
  await using app = setup();
  app.start();
  await publish("one", subject("request:q", 1));
  const notification = TestNotification.sent[0]!;
  await publish(
    "one",
    subject("request:q", 2, { resolved: true }),
    subject("ask:a", 3, { resolved: true }),
  );
  expect(notification.close).toHaveBeenCalled();
  expect(titles()).toEqual(["Input needed"]);
  // A subject waits for its thread, or behind another tab's claims, where its resolution, the
  // thread's load and a snapshot without it queue too: it stays unpresented. So it does when only
  // that snapshot leaves it out, as for an ask answered and cancelled in one go.
  for (const [environmentId, id, version, thread, resolves] of [
    ["one", "r-one", 4, "loads last", true],
    ["two", "r-two", 1, "loads first", true],
    ["two", "turn_end:r", 3, "loaded", true],
    ["one", "turn_end:r", 6, "loads first", false],
  ] as const) {
    const waiting = subject(`ask:${id}`, version, { source: "ask" });
    if (thread !== "loaded") {
      state.shells.set(environmentId, { status: "live", snapshot: Option.none() });
      await publish(environmentId, waiting);
    }
    const release = await holdClaims();
    if (thread === "loaded") stream(environmentId, waiting);
    if (thread === "loads first") state.shells.set(environmentId, shell());
    if (resolves) stream(environmentId, { ...waiting, version: version + 1, resolved: true });
    if (thread === "loads last") state.shells.set(environmentId, shell());
    stream(environmentId);
    release();
    await claimsSettled();
  }
  expect(titles()).toEqual(["Input needed"]);
});

it("archiving and unarchiving a thread presents nothing again, and an archived thread nothing", async () => {
  await using app = setup();
  app.start();
  const ask = subject("ask:a", 1, { source: "ask" });
  await publish("one", ask);
  state.shells.set("one", shell({ archivedAt: "2026-09-13T07:05:30.000Z" }));
  state.shells.set("one", shell());
  await publish("one", ask);
  expect(titles()).toEqual(["Input needed"]);
  state.shells.set("one", shell({ archivedAt: "2026-09-13T07:05:30.000Z" }));
  await publish("one", ask, subject("request:q", 2));
  expect(titles()).toEqual(["Input needed"]);
});

/**
 * A browser with sound on, in its quiet hours at 07:36 on its own clock.
 * Two threads have waited since the night. `until` runs each minute up to a time.
 */
function setupNight() {
  const stack = new AsyncDisposableStack();
  const app = stack.use(setup());
  const at = (time: string) => new Date(`2026-09-13T${time}`);
  let now = at("07:36:00").getTime();
  stack.use(fakeTimers({ now }));
  state.quietHours = true;
  state.mode = "notifications-and-sound";
  const waits = (id: string, since: string, environmentId?: string) =>
    listed(id, { hasPendingApprovals: true }, DateTime.makeUnsafe(at(since)), environmentId);
  const night = [waits("first", "05:40:00"), waits("later", "07:35:00")];
  registry.set(listedShellsAtom, night);
  return {
    ...app,
    at,
    waits,
    night,
    until: async (time: string) => {
      for (; now < at(time).getTime(); now += 60_000) {
        vi.advanceTimersByTime(60_000);
        // Each tab's turn at the claims.
        await claimsSettled();
        await claimsSettled();
      }
    },
    shown: () => TestNotification.sent.map(({ title, options }) => `${title}: ${options.body}`),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}
const TWO = "2 threads need you: Thread later: Approval\nThread first: Approval";

it("stays silent in the quiet hours, then says once what still waits, and opens all it named", async () => {
  await using app = setupNight();
  app.start();
  app.start();
  await publish("one", subject("request:q", 1));
  await app.until("07:59:00");
  expect(app.shown()).toEqual([]);
  expect(state.sound).not.toHaveBeenCalled();
  await app.until("08:10:00");
  expect(app.shown()).toEqual([TWO]);
  expect(state.sound).toHaveBeenCalledOnce();
  // The first was answered since, and a filter hides the other from the list.
  registry.set(listedShellsAtom, app.night.slice(1));
  useUiStateStore.setState({ sidebarProjectScopeKeys: ["other"] });
  expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
  TestNotification.sent[0]!.dispatchEvent(new Event("click"));
  expect(state.navigate.mock.calls).toEqual([[{ to: "/triage", search: { all: true } }]]);
});

it("owes the summary until the browser showed it, and changes it when a server adds to it", async () => {
  await using app = setupNight();
  app.start();
  await app.until("07:50:00");
  // No server answers at the end of the night, then the browser refuses the notification.
  state.shells.set("one", { status: "connecting", snapshot: Option.none() });
  state.shells.set("two", { status: "connecting", snapshot: Option.none() });
  await app.until("08:50:00");
  expect(app.shown()).toEqual([]);
  TestNotification.rejectNext = true;
  state.shells.set("one", shell());
  await app.until("08:52:00");
  expect(app.shown()).toEqual([TWO]);
  // Another server connects with one from the night. What started since alerted on its own.
  registry.set(listedShellsAtom, [...app.night, app.waits("third", "07:40:00", "two")]);
  await app.until("08:55:00");
  expect(app.shown()).toEqual([TWO]);
  state.shells.set("two", shell());
  await app.until("09:00:00");
  registry.set(listedShellsAtom, [
    ...app.night,
    app.waits("third", "07:40:00", "two"),
    app.waits("fresh", "08:59:00"),
  ]);
  await app.until("09:10:00");
  expect(app.shown()).toEqual([
    TWO,
    // What it adds comes first.
    "3 threads need you: Thread third: Approval\nThread later: Approval\nThread first: Approval",
  ]);
  expect(new Set(TestNotification.sent.map(({ tag }) => tag)).size).toBe(1);
});

it("names what starts right after the night once, in the summary, and switching off ends it", async () => {
  await using app = setupNight();
  app.start();
  await app.until("07:45:00");
  state.quietHours = false;
  app.changeSettings();
  const fresh = app.waits("thread", "07:45:10");
  registry.set(listedShellsAtom, [...app.night, fresh]);
  const request = `request:${fresh.source.pendingRuntimeRequest!.id}`;
  vi.setSystemTime(app.at("07:45:10"));
  const startedAt = app.at("07:45:10").toISOString();
  await publish("one", subject(request, 1, { at: startedAt, publishedAt: startedAt }));
  await app.until("08:10:00");
  expect(app.shown()).toEqual([
    "3 threads need you: Thread later: Approval\nThread first: Approval\nThread thread: Approval",
  ]);
  expect(state.sound).toHaveBeenCalledOnce();
});

it("keeps the native Windows summary over a page reload, opens all it named, and leaves out a hidden environment", async () => {
  await using app = setupNight();
  using desktop = windowsDesktop();
  registry.set(listedShellsAtom, [...app.night, app.waits("hidden", "05:00:00", "two")]);
  useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [EnvironmentId.make("two")] });
  app.start();
  await app.until("08:02:00");
  const shown = desktop.show.mock.calls.map(([notification]) => notification);
  expect(shown.map(({ title, body, tag }) => [`${title}: ${body}`, tag])).toEqual([
    [TWO, expect.stringMatching(/^[a-f0-9]{16}$/)],
  ]);
  const restored = { ...shown[0]!, id: "c815595b-7739-4ff0-aef9-ec101a341639" };
  desktop.emit({ type: "activated", target: shown[0]! });
  desktop.emit({ type: "restore", notifications: [restored] });
  desktop.emit({ type: "activated", target: restored });
  const triage = [{ to: "/triage", search: { all: true } }];
  expect(state.navigate.mock.calls).toEqual([triage, triage]);
});

it("shows the summary once while the browser cannot save that it did", async () => {
  await using app = setupNight();
  app.start();
  await app.until("07:50:00");
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Full", "QuotaExceededError");
  });
  try {
    await app.until("08:06:00");
    expect(app.shown()).toEqual([TWO]);
  } finally {
    full.mockRestore();
  }
  // Saved once it can be, so another tab does not show it either.
  await app.until("08:08:00");
  app.start();
  await app.until("08:12:00");
  expect(app.shown()).toEqual([TWO]);
});

it("changes a thread's one notification, and keeps it when an earlier alert ends", async () => {
  await using app = setup();
  app.start();
  await publish("one", subject("request:q", 1));
  await publish(
    "one",
    subject("request:q", 1),
    subject("run:r", 2, { source: "run", kind: "failed" }),
  );
  const [first, second] = TestNotification.sent;
  expect(second!.tag).toBe(first!.tag);
  await publish("one", subject("request:q", 3, { resolved: true }));
  expect(second!.close).not.toHaveBeenCalled();
});

it("leaves a reminder, or an alert the browser would not show, to a tab that can present it, such as this one once focused, or a toast", async () => {
  await using app = setup();
  // A background tab with system notifications off and toasts on cannot present it.
  state.mode = "off";
  state.inApp = true;
  app.start();
  await publish("one", subject("remind:ask:a", 1, { source: "reminder", text: "Pick a?" }));
  expect(state.toast).not.toHaveBeenCalled();
  focused = true;
  window.dispatchEvent(new Event("focus"));
  await claimsSettled();
  expect(state.toast.mock.calls.map(([toast]) => [toast.title, toast.description])).toEqual([
    ["Still waiting for you", "Test thread: Pick a?"],
  ]);
  // A background tab claims an alert only once its system notification was shown.
  state.mode = "notifications";
  app.changeSettings();
  focused = false;
  TestNotification.rejectNext = true;
  await publish("one", subject("request:q", 2));
  expect(titles()).toEqual([]);
  focused = true;
  window.dispatchEvent(new Event("focus"));
  await claimsSettled();
  expect(state.toast.mock.calls.map(([toast]) => toast.title)).toEqual([
    "Still waiting for you",
    "Input needed",
  ]);
  // A focused tab shows a reminder as a toast when the browser would not show it as a system
  // notification.
  TestNotification.rejectNext = true;
  await publish("one", subject("remind:request:q", 3, { source: "reminder", text: "Question" }));
  expect(titles()).toEqual([]);
  expect(state.toast.mock.calls.map(([toast]) => toast.title)).toEqual([
    "Still waiting for you",
    "Input needed",
    "Still waiting for you",
  ]);
});

it.each([
  {
    client: "desktop app",
    when: "at startup",
    bridge: { getClientPlatform: () => "linux" },
    beforeGesture: 1,
  },
  { client: "browser", when: "on the first gesture", bridge: undefined, beforeGesture: 0 },
])("readies notification sound in the $client $when", async ({ bridge, beforeGesture }) => {
  await using app = setup();
  using _bridge = stubGlobal("desktopBridge", bridge);
  state.mode = "sound";
  app.start();
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture);
  document.dispatchEvent(new Event("pointerdown"));
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture + 1);
});

it("opening a thread or removing its environment closes only its in-app toasts, and disabling notifications closes the rest", async () => {
  await using app = setup();
  state.inApp = true;
  focused = true;
  state.toast
    .mockReturnValueOnce("one-approval")
    .mockReturnValueOnce("one-other")
    .mockReturnValueOnce("two-completed");
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  const completed = (id: string, version: number, threadId = "thread") =>
    subject(id, version, { source: "run", kind: "completed", threadId: ThreadId.make(threadId) });
  await publish(
    "one",
    subject("request:q", 1, { kind: "approval" }),
    completed("run:o", 2, "other"),
  );
  await publish("two", completed("run:r", 1));
  expect(state.toast).toHaveBeenCalledTimes(3);

  app.openThread("one", "thread");
  expect(state.closeToast.mock.calls).toEqual([["one-approval"]]);

  app.setEnvironmentIds(["one"]);
  expect(state.closeToast.mock.calls.slice(1)).toEqual([["two-completed"]]);

  state.mode = "off";
  state.inApp = false;
  app.changeSettings();
  expect(state.closeToast.mock.calls.slice(2)).toEqual([["one-other"]]);
});

it("suppresses approval toasts for an on-screen sibling pane, but shows them when scrolled offscreen", async () => {
  await using app = setup();
  const previousLayout = useLayoutStore.getState().layout;
  const previousScrolledOff = useLayoutStore.getState().scrolledOffTabIds;
  using _restoreLayout = {
    [Symbol.dispose]: () =>
      useLayoutStore.setState({
        layout: previousLayout,
        scrolledOffTabIds: previousScrolledOff,
      }),
  };

  state.inApp = true;
  focused = true;
  const envOne = EnvironmentId.make("one");
  const chatA = {
    kind: "chat" as const,
    target: { kind: "server" as const, threadRef: scopeThreadRef(envOne, ThreadId.make("chat-a")) },
  };
  const chatB = {
    kind: "chat" as const,
    target: { kind: "server" as const, threadRef: scopeThreadRef(envOne, ThreadId.make("chat-b")) },
  };
  useLayoutStore.setState({ layout: createLayoutState(), scrolledOffTabIds: new Set() });
  useLayoutStore.getState().openTab(chatA, { placement: "active-pane", position: "end" });
  useLayoutStore.getState().openTab(chatB, { placement: "new-column", position: "end" });
  const chatATab = findLayoutTab(useLayoutStore.getState().layout, (tab) => tab.content === chatA)!;
  const chatBTab = findLayoutTab(useLayoutStore.getState().layout, (tab) => tab.content === chatB)!;
  useLayoutStore.getState().focusTab(chatATab.tab.id);
  app.openThread("one", "chat-a");

  state.shells.set("one", shell({ id: "chat-a" }, { id: "chat-b" }));
  app.start();
  const approval = (id: string, version: number) =>
    subject(id, version, { kind: "approval", threadId: ThreadId.make("chat-b") });

  // On-screen sibling pane suppresses the in-app approval toast.
  await publish("one", approval("request:onscreen", 1));
  expect(state.toast).not.toHaveBeenCalled();

  // Once chat B scrolls offscreen, a new approval shows an in-app toast.
  useLayoutStore.getState().setScrolledOffTabIds(new Set([chatBTab.tab.id]));
  await publish("one", approval("request:offscreen", 2));
  expect(state.toast.mock.calls.map(([toast]) => toast.title)).toContain("Approval needed");
});

it("follows this tab's project filter without replaying suppressed alerts", async () => {
  await using app = setup();
  app.start();
  const first = subject("run:r", 1, { source: "run", kind: "completed" });

  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  await publish("one", first);
  expect(titles()).toEqual([]);
  expect(state.sound).not.toHaveBeenCalled();

  useUiStateStore.setState({ sidebarProjectScopeKeys: [] });
  await claimsSettled();
  expect(titles()).toEqual([]);

  await publish("one", first, subject("run:next", 2, { source: "run", kind: "completed" }));
  expect(titles()).toEqual(["Thread completed"]);

  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
});

it("stays quiet for environments hidden in the sidebar", async () => {
  await using app = setup();
  useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [EnvironmentId.make("two")] });
  app.start();

  state.shells.set("two", shell({ title: "Hidden" }));
  state.shells.set("one", shell({ title: "Visible" }));
  await publish(
    "two",
    subject("request:q", 1),
    subject("digest:2026-09-13", 2, { source: "digest", kind: "digest" }),
  );
  await publish("one", subject("request:q", 1));
  expect(TestNotification.sent.map(({ options }) => options.body)).toEqual(["Visible"]);

  useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [EnvironmentId.make("one")] });
  expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
});

it("notifies like the sidebar when the filtered project has not loaded", async () => {
  await using app = setup();
  useUiStateStore.setState({ sidebarProjectScopeKeys: ["offline:/repo/elsewhere"] });
  app.start();
  await publish("one", subject("run:r", 1, { source: "run", kind: "completed" }));
  expect(titles()).toEqual(["Thread completed"]);
});

/** The thread as a parent with a side chat, whose result the server publishes as its own subject. */
const withSideChat = () => ({
  status: "live",
  snapshot: Option.some({
    threads: [
      toV2ThreadShell({ ...thread, id: "parent" }),
      {
        ...toV2ThreadShell({ ...thread, id: "side-chat", title: "Side question", openAsks: [] }),
        lineage: {
          rootThreadId: "parent",
          parentThreadId: "parent",
          relationshipToParent: "fork",
          sideChat: true,
        },
      },
    ],
  }),
});
const sideChatDone = subject("run:side", 1, {
  source: "run",
  kind: "completed",
  threadId: ThreadId.make("side-chat"),
});

it("opens a finished side chat's notification in its parent", async () => {
  await using app = setup();
  state.shells.set("one", withSideChat());
  app.start();
  await publish("one", sideChatDone);
  expect(titles()).toEqual(["Thread completed"]);
  expect(TestNotification.sent[0]?.options.body).toBe("Side question");
  TestNotification.sent[0]!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "parent" },
  });
});

it.each([
  ["completed", "Thread completed"],
  ["failed", "Thread failed"],
] as const)(
  "notifies once when a finished side chat's follow-up %s offline",
  async (kind, title) => {
    await using app = setup();
    state.shells.set("one", withSideChat());
    // This browser already saw the first result.
    window.localStorage.setItem("t3code:needs-you-cursor:one", "1");
    const first = { ...sideChatDone, kind };
    const followUp = { ...first, id: "run:follow-up", version: 2 };
    app.start();
    await publish("one", first);
    expect(titles()).toEqual([]);
    // Each reconnect sends the snapshot again.
    await publish("one", first, followUp);
    await publish("one", first, followUp);
    expect(titles()).toEqual([title]);
  },
);

it.each(["macOS notification", "toast"])(
  "closes a side chat's %s when its parent opens with it in a pane",
  async (surface) => {
    await using app = setup();
    using _bridge = stubGlobal("desktopBridge", {
      getClientPlatform: () => "darwin",
      revealWindow: async () => {},
    });
    const parentRef = {
      environmentId: EnvironmentId.make("one"),
      threadId: ThreadId.make("parent"),
    };
    const previousLayout = useLayoutStore.getState().layout;
    useRightPanelStore.getState().openThread(parentRef, ThreadId.make("side-chat"));
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => {
      useRightPanelStore.getState().removeThread(parentRef);
      useLayoutStore.setState({ layout: previousLayout });
    });
    useLayoutStore.setState({ layout: createLayoutState(), scrolledOffTabIds: new Set() });
    state.inApp = true;
    focused = surface === "toast";
    state.toast.mockReturnValue("side-chat-toast");
    state.shells.set("one", withSideChat());
    app.start();
    app.openThread("one", "elsewhere");
    await publish("one", sideChatDone);
    const sent = surface === "toast" ? state.toast.mock.calls : TestNotification.sent;
    expect(sent).toHaveLength(1);

    focused = true;
    window.dispatchEvent(new Event("focus"));
    app.openThread("one", "parent");
    useLayoutStore
      .getState()
      .openTab(
        { kind: "surface", threadRef: parentRef, surfaceId: "thread:side-chat" },
        { placement: "new-column", position: "end" },
      );
    if (surface === "toast") expect(state.closeToast).toHaveBeenCalledWith("side-chat-toast");
    else expect(TestNotification.sent[0]!.close).toHaveBeenCalledOnce();
  },
);
