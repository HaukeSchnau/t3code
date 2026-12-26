import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeThreadShellFixture } from "../../test-fixtures";

const state = vi.hoisted(() => ({
  environmentIds: null as readonly string[] | null,
  values: new Map<unknown, unknown>(),
}));

vi.mock("./remoteRegistration", () => ({
  agentAwarenessEnvironmentIds: () => state.environmentIds,
}));
vi.mock("../../state/shell", () => ({
  environmentShell: { statusAtom: (environmentId: string) => `status:${environmentId}` },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { navigationThreadShellsAtom: "threads" },
}));
const native = vi.hoisted(() => ({
  setBadgeCountAsync: vi.fn(async (_count: number) => true),
  appStateListeners: [] as Array<(state: string) => void>,
}));

vi.mock("expo-notifications", () => ({ setBadgeCountAsync: native.setBadgeCountAsync }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      native.appStateListeners.push(listener);
      return { remove: () => native.appStateListeners.splice(0) };
    },
  },
}));

import { appIconCount, installAppIconBadge } from "./appIconBadge";

const registry = { get: (atom: unknown) => state.values.get(atom) } as never;

const waiting = (environment: string, id: string, extra: object = {}) =>
  makeThreadShellFixture({
    environmentId: EnvironmentId.make(environment),
    id: ThreadId.make(id),
    title: id,
    hasPendingUserInput: true,
    ...extra,
  });

describe("app icon count while the app runs", () => {
  it("counts each thread that needs the user once across the paired environments", () => {
    state.environmentIds = ["srv-2", "tower"];
    state.values = new Map<unknown, unknown>([
      ["status:srv-2", "live"],
      ["status:tower", "cached"],
      [
        "threads",
        [
          waiting("srv-2", "a", {
            move: { state: "arrived", moveId: "m1", at: "2026-12-09T10:00:00.000Z" },
          }),
          // tower sleeps: its cached rows are from before a moved to srv-2.
          waiting("tower", "a"),
          waiting("tower", "b"),
          // c moved on to a host this phone does not list; tower keeps its row and its ask.
          waiting("tower", "c", {
            move: { state: "moved", moveId: "m2", at: "2026-12-09T10:00:00.000Z" },
          }),
          makeThreadShellFixture({ environmentId: EnvironmentId.make("tower"), title: "idle" }),
        ],
      ],
    ]);
    expect(appIconCount(registry)).toBe(2);
  });

  it("waits until a server answered, and clears once none is paired", () => {
    state.environmentIds = null;
    expect(appIconCount(registry)).toBeNull();

    state.environmentIds = ["srv-2"];
    state.values = new Map<unknown, unknown>([
      ["status:srv-2", "cached"],
      ["threads", []],
    ]);
    expect(appIconCount(registry)).toBeNull();

    state.environmentIds = [];
    expect(appIconCount(registry)).toBe(0);
  });

  it("writes the count again when the app returns, over one a push set meanwhile", async () => {
    vi.useFakeTimers();
    state.environmentIds = ["srv-2"];
    state.values = new Map<unknown, unknown>([
      ["status:srv-2", "live"],
      ["threads", []],
    ]);
    const uninstall = installAppIconBadge({
      get: (atom: unknown) => state.values.get(atom),
      subscribe: (_atom: unknown, listener: () => void) => {
        listener();
        return () => {};
      },
    } as never);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(native.setBadgeCountAsync.mock.calls).toEqual([[0]]);

    // In the background, srv-2's push set the icon to 1; the app's own count is still 0.
    for (const listener of native.appStateListeners) listener("active");
    await vi.advanceTimersByTimeAsync(0);
    expect(native.setBadgeCountAsync.mock.calls).toEqual([[0], [0]]);
    uninstall();
    vi.useRealTimers();
  });

  it("writes the count again when the app returns while a write is under way", async () => {
    vi.useFakeTimers();
    native.setBadgeCountAsync.mockClear();
    state.environmentIds = ["srv-2"];
    state.values = new Map<unknown, unknown>([
      ["status:srv-2", "live"],
      ["threads", []],
    ]);
    let finishWrite = (_written: boolean) => {};
    native.setBadgeCountAsync.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishWrite = resolve;
        }),
    );
    const uninstall = installAppIconBadge({
      get: (atom: unknown) => state.values.get(atom),
      subscribe: (_atom: unknown, listener: () => void) => {
        listener();
        return () => {};
      },
    } as never);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(native.setBadgeCountAsync.mock.calls).toEqual([[0]]);

    // The app went to the background with that write under way, srv-2's push set the icon to 1,
    // and the app returned before the write finished.
    for (const listener of native.appStateListeners) listener("active");
    finishWrite(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(native.setBadgeCountAsync.mock.calls).toEqual([[0], [0]]);
    uninstall();
    vi.useRealTimers();
  });
});
