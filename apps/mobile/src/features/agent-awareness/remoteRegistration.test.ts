import { beforeEach, vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

import type {
  AgentAwarenessDeviceRegistrationInput,
  AgentAwarenessRegistrationResult,
  AgentAwarenessSnapshot,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import {
  loadAgentAwarenessDeviceId,
  loadOrCreateAgentAwarenessDeviceId,
  saveAgentAwarenessRegistrationRecord,
  loadAgentAwarenessRegistrationRecord,
  loadPreferences,
} from "../../persistence/imperative";
import {
  MobilePreferencesLoadError,
  MobilePreferencesStore,
  type Preferences,
} from "../../persistence/mobile-preferences";
import { MobileSecureStorageError } from "../../persistence/mobile-secure-storage";
import * as MobileStorage from "../../persistence/mobile-storage";
import type {
  AgentAwarenessEnvironmentTransport,
  AgentAwarenessRegistrationServices,
} from "./remoteRegistration";
import {
  __resetAgentAwarenessRemoteRegistrationForTest,
  AgentAwarenessDeliveryUnavailableError,
  agentAwarenessNotificationsReady,
  armAgentAwarenessLiveActivityForLocalWork,
  getAgentAwarenessRegistrationStatus,
  mergeAgentAwarenessRegistrationPreferences,
  readAppIconCount,
  refreshActiveLiveActivityRemoteRegistration,
  registerLiveActivityPushToken,
  releaseAgentAwarenessEnvironmentTransport,
  retryAgentAwarenessRegistration,
  setAgentAwarenessEnvironmentTransport,
  unregisterAgentAwarenessDeviceFromEnvironment,
  updateAgentAwarenessRegistrationPreferences,
} from "./remoteRegistration";
import {
  configureAndroidAgentNotifications,
  clearAndroidAgentNotifications,
} from "./androidNotifications";

const activityMocks = vi.hoisted(() => ({
  dismissEnded: vi.fn(),
  getInstances: vi.fn(() => []),
  start: vi.fn(() => ({})),
}));
const publishWidgetMock = vi.hoisted(() => vi.fn((_source: unknown) => Promise.resolve()));
const environmentConfigsMock = vi.hoisted(() => ({
  configs: new Map<
    string,
    { environment: { capabilities: { agentActivityPublishing?: boolean } } }
  >(),
}));
const registrationRecord = vi.hoisted(() => ({
  value: null as {
    readonly environments: Readonly<Record<string, string>>;
    readonly owner?: string;
  } | null,
}));

vi.mock("expo-constants", () => ({
  default: {
    deviceName: "Hauke's iPhone",
    expoConfig: {
      version: "1.0.0",
      ios: { bundleIdentifier: "dev.schnau.t3code" },
      extra: { apnsEnvironment: "sandbox", appVariant: "production" },
    },
  },
}));

vi.mock("expo-widgets", () => ({
  addPushToStartTokenListener: vi.fn(() => ({ remove: vi.fn() })),
}));

vi.mock("../../widgets/publishAgentActivityWidget", () => ({
  publishAgentActivityWidget: publishWidgetMock,
}));

vi.mock("./agentLiveActivity", () => ({
  dismissEndedAgentLiveActivities: activityMocks.dismissEnded,
  getAgentLiveActivities: activityMocks.getInstances,
  startAgentLiveActivity: activityMocks.start,
}));
vi.mock("expo-notifications", () => ({
  AndroidImportance: { NONE: 0, HIGH: 4 },
  getNotificationChannelAsync: vi.fn(() => Promise.resolve(null)),
  addPushTokenListener: vi.fn(() => ({ remove: vi.fn() })),
  getDevicePushTokenAsync: vi.fn(() => Promise.resolve({ type: "ios", data: "apns-token" })),
  getPermissionsAsync: vi.fn(() => Promise.resolve({ granted: true })),
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return "ios";
    },
    get Version() {
      return 27;
    },
  },
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));

vi.mock("./androidNotifications", () => ({
  configureAndroidAgentNotifications: vi.fn(),
  clearAndroidAgentNotifications: vi.fn(),
  supportsAndroidAgentNotifications: vi.fn(() => true),
}));

vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: () => environmentConfigsMock.configs,
  },
}));

vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: Symbol("environmentServerConfigsAtom"),
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

// The mock preserves the production runtime's Promise-returning boundary and its persistence.
// oxlint-disable t3code/no-manual-effect-runtime-in-tests
vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: <A, E>(operation: Effect.Effect<A, E, AgentAwarenessRegistrationServices>) =>
      Effect.runPromiseExit(Effect.provide(operation, layerPersistenceTest)),
    runPromise: <A, E>(operation: Effect.Effect<A, E, AgentAwarenessRegistrationServices>) =>
      Effect.runPromise(Effect.provide(operation, layerPersistenceTest)),
  },
}));
// oxlint-enable t3code/no-manual-effect-runtime-in-tests

vi.mock("../../persistence/imperative", () => ({
  loadAgentAwarenessDeviceId: vi.fn(() => Promise.resolve("device-1")),
  loadOrCreateAgentAwarenessDeviceId: vi.fn(() => Promise.resolve("device-1")),
  loadPreferences: vi.fn(() => Promise.resolve({ liveActivitiesEnabled: true })),
  loadAgentAwarenessRegistrationRecord: vi.fn(() => Promise.resolve(registrationRecord.value)),
  saveAgentAwarenessRegistrationRecord: vi.fn((value) => {
    registrationRecord.value = value;
    return Promise.resolve();
  }),
  clearAgentAwarenessRegistrationRecord: vi.fn(() => {
    registrationRecord.value = null;
    return Promise.resolve();
  }),
}));

const environmentIds = (...ids: string[]) => ids as EnvironmentId[];

/** A server that can deliver APNs and sets the count only when asked to. */
const pushCapableServer = (
  _environmentId: EnvironmentId,
  input: AgentAwarenessDeviceRegistrationInput,
): Promise<AgentAwarenessRegistrationResult> =>
  Promise.resolve({
    accepted: true as const,
    deliveryConfigured: true,
    setsBadge: input.setsBadge !== false,
  });

function transport(
  overrides: Partial<AgentAwarenessEnvironmentTransport> = {},
): AgentAwarenessEnvironmentTransport {
  return {
    environmentIds: environmentIds("env-1"),
    registerDevice: vi.fn(pushCapableServer),
    unregisterDevice: vi.fn(() => Promise.resolve()),
    registerLiveActivity: vi.fn(() =>
      Promise.resolve({ accepted: true as const, deliveryConfigured: true }),
    ),
    getSnapshot: vi.fn(() => Promise.resolve({ aggregate: null })),
    ...overrides,
  };
}

const storageFailure = (cause: unknown) =>
  new MobileSecureStorageError({ operation: "read", key: "test", cause });
const unexpectedStorage = () => Effect.die("Unexpected storage request");

// Delegates to the persistence/imperative mocks so each test steers both paths the same way.
const layerPersistenceTest = Layer.merge(
  Layer.succeed(
    MobileStorage.MobileStorage,
    MobileStorage.MobileStorage.of({
      loadOrCreateAgentAwarenessDeviceId: Effect.tryPromise({
        try: () => loadOrCreateAgentAwarenessDeviceId(),
        catch: storageFailure,
      }),
      loadOrCreateAnalyticsDeviceId: Effect.succeed("analytics-device-1"),
      loadAgentAwarenessDeviceId: Effect.tryPromise({
        try: () => loadAgentAwarenessDeviceId(),
        catch: storageFailure,
      }),
      loadAgentAwarenessRegistrationRecord: Effect.tryPromise({
        try: () => loadAgentAwarenessRegistrationRecord(),
        catch: storageFailure,
      }),
      saveAgentAwarenessRegistrationRecord: (record) =>
        Effect.tryPromise({
          try: () => saveAgentAwarenessRegistrationRecord(record),
          catch: storageFailure,
        }),
      clearAgentAwarenessRegistrationRecord: unexpectedStorage(),
      loadRecentThreadShortcuts: unexpectedStorage(),
      saveRecentThreadShortcuts: unexpectedStorage,
    }),
  ),
  Layer.succeed(
    MobilePreferencesStore,
    MobilePreferencesStore.of({
      load: Effect.tryPromise({
        try: () => loadPreferences(),
        catch: (cause) => new MobilePreferencesLoadError({ cause }),
      }),
      savePatch: unexpectedStorage,
      update: unexpectedStorage,
    }),
  ),
);

describe("accountless agent awareness registration", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
      type: "ios",
      data: "apns-token",
    });
    vi.stubGlobal("__DEV__", false);
    __resetAgentAwarenessRemoteRegistrationForTest();
    registrationRecord.value = null;
    environmentConfigsMock.configs.clear();
    activityMocks.getInstances.mockReset();
    activityMocks.getInstances.mockReturnValue([]);
    vi.clearAllMocks();
  });

  it("merges a settings override into persisted preferences", () => {
    expect(
      mergeAgentAwarenessRegistrationPreferences(
        { liveActivitiesEnabled: true, codeWordBreak: false },
        { liveActivitiesEnabled: false },
      ),
    ).toEqual({ liveActivitiesEnabled: false, codeWordBreak: false });
  });

  it("registers the APNs device through a paired environment", async () => {
    const environment = transport();
    setAgentAwarenessEnvironmentTransport(environment);

    await vi.waitFor(() => expect(environment.registerDevice).toHaveBeenCalledTimes(1));
    expect(environment.registerDevice).toHaveBeenCalledWith(
      "env-1",
      expect.objectContaining({
        deviceId: "device-1",
        bundleId: "dev.schnau.t3code",
        apsEnvironment: "sandbox",
        pushToken: "apns-token",
        setsBadge: true,
      }),
    );
    expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
  });

  it("reports notifications ready only once the device registered with a push token", async () => {
    vi.mocked(Notifications.getDevicePushTokenAsync).mockRejectedValue(new Error("no APNs token"));
    const environment = transport();
    setAgentAwarenessEnvironmentTransport(environment);

    // Live Activities register with their own tokens, so the device stays registered.
    await vi.waitFor(() => expect(getAgentAwarenessRegistrationStatus()).toBe("registered"));
    expect(agentAwarenessNotificationsReady()).toBe(false);
    expect(environment.registerDevice).toHaveBeenCalledWith(
      "env-1",
      expect.not.objectContaining({ pushToken: expect.anything() }),
    );

    const listener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)![0];
    listener({ type: "ios", data: "apns-token" } as never);

    await vi.waitFor(() => expect(agentAwarenessNotificationsReady()).toBe(true));
  });

  it("registers with every push-capable server, and only the owner sets the count", async () => {
    const environment = transport({
      environmentIds: environmentIds("env-a", "env-b", "env-c"),
      registerDevice: vi.fn((environmentId, input) =>
        environmentId === "env-c"
          ? Promise.resolve({ accepted: true as const, deliveryConfigured: false })
          : pushCapableServer(environmentId, input),
      ),
    });
    setAgentAwarenessEnvironmentTransport(environment);

    await vi.waitFor(() => expect(environment.registerDevice).toHaveBeenCalledTimes(3));
    expect(
      vi.mocked(environment.registerDevice).mock.calls.map(([id, input]) => [id, input.setsBadge]),
    ).toEqual([
      ["env-a", true],
      ["env-b", false],
      ["env-c", false],
    ]);
    await vi.waitFor(() => expect(registrationRecord.value).not.toBeNull());
    expect(registrationRecord.value?.owner).toBe("env-a");
    expect(Object.keys(registrationRecord.value?.environments ?? {})).toEqual(["env-a", "env-b"]);
    expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
    await readAppIconCount();
    expect(environment.getSnapshot).toHaveBeenLastCalledWith("env-a");

    // The server without push is asked again; the two that took the registration are not.
    retryAgentAwarenessRegistration();
    await vi.waitFor(() => expect(environment.registerDevice).toHaveBeenCalledTimes(4));
    expect(vi.mocked(environment.registerDevice).mock.calls[3]?.[0]).toBe("env-c");
  });

  it("leaves an older server that would set the count without the registration, unless it owns it", async () => {
    const olderServer = vi.fn(() =>
      Promise.resolve({ accepted: true as const, deliveryConfigured: true }),
    );
    const environment = transport({
      environmentIds: environmentIds("env-a", "env-b"),
      registerDevice: olderServer,
    });
    setAgentAwarenessEnvironmentTransport(environment);

    await vi.waitFor(() => expect(environment.unregisterDevice).toHaveBeenCalledTimes(1));
    expect(environment.unregisterDevice).toHaveBeenCalledWith("env-b", "device-1");
    await vi.waitFor(() => expect(registrationRecord.value).not.toBeNull());
    expect(registrationRecord.value).toEqual({ owner: "env-a", environments: expect.anything() });
    expect(Object.keys(registrationRecord.value?.environments ?? {})).toEqual(["env-a"]);
    expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
  });

  it("registers with a server that was unreachable once it connects, and an unreachable owner keeps the count", async () => {
    registrationRecord.value = { environments: {}, owner: "env-b" };
    let ownerAwake = false;
    const environment = transport({
      environmentIds: environmentIds("env-a", "env-b"),
      registerDevice: vi.fn((environmentId, input) =>
        environmentId === "env-b" && !ownerAwake
          ? Promise.reject(new Error("env-b is not connected."))
          : pushCapableServer(environmentId, input),
      ),
    });
    setAgentAwarenessEnvironmentTransport(environment);

    await vi.waitFor(() => expect(registrationRecord.value?.environments).toHaveProperty("env-a"));
    expect(registrationRecord.value?.owner).toBe("env-b");
    expect(getAgentAwarenessRegistrationStatus()).toBe("registered");

    ownerAwake = true;
    retryAgentAwarenessRegistration();
    await vi.waitFor(() => expect(registrationRecord.value?.environments).toHaveProperty("env-b"));
    expect(
      vi.mocked(environment.registerDevice).mock.calls.map(([id, input]) => [id, input.setsBadge]),
    ).toEqual([
      ["env-b", true],
      ["env-a", false],
      ["env-b", true],
    ]);
  });

  it("forgets this device on one server and keeps it registered on the others", async () => {
    const environment = transport({ environmentIds: environmentIds("env-a", "env-b") });
    setAgentAwarenessEnvironmentTransport(environment);
    await vi.waitFor(() =>
      expect(Object.keys(registrationRecord.value?.environments ?? {})).toEqual(["env-a", "env-b"]),
    );

    // Switching env-b off: only env-b forgets the device, and env-a is not asked again.
    const unregister = vi.fn(() => Promise.resolve());
    await unregisterAgentAwarenessDeviceFromEnvironment("env-b" as EnvironmentId, unregister);
    expect(unregister).toHaveBeenCalledWith("device-1");
    const remaining = transport({ environmentIds: environmentIds("env-a") });
    setAgentAwarenessEnvironmentTransport(remaining);
    await vi.waitFor(() => expect(getAgentAwarenessRegistrationStatus()).toBe("registered"));
    expect(remaining.registerDevice).not.toHaveBeenCalled();
    expect(registrationRecord.value).toEqual({
      owner: "env-a",
      environments: { "env-a": expect.any(String) },
    });

    // Switching env-b back on registers it again, without the count.
    const both = transport({ environmentIds: environmentIds("env-a", "env-b") });
    setAgentAwarenessEnvironmentTransport(both);
    await vi.waitFor(() => expect(both.registerDevice).toHaveBeenCalledTimes(1));
    expect(both.registerDevice).toHaveBeenCalledWith(
      "env-b",
      expect.objectContaining({ setsBadge: false }),
    );

    // Forgetting the owner hands the count to a server that is still paired.
    await unregisterAgentAwarenessDeviceFromEnvironment("env-a" as EnvironmentId, unregister);
    const onlyB = transport({ environmentIds: environmentIds("env-b") });
    setAgentAwarenessEnvironmentTransport(onlyB);
    await vi.waitFor(() => expect(registrationRecord.value?.owner).toBe("env-b"));
    expect(onlyB.registerDevice).toHaveBeenCalledWith(
      "env-b",
      expect.objectContaining({ setsBadge: true }),
    );
  });

  it("keeps reading the count from the owner after a relaunch and while it stays paired", async () => {
    setAgentAwarenessEnvironmentTransport(transport({ environmentIds: environmentIds("env-b") }));
    await vi.waitFor(() => expect(registrationRecord.value).toMatchObject({ owner: "env-b" }));
    // A relaunch finds its registration stored and does not register again.
    __resetAgentAwarenessRemoteRegistrationForTest();
    const relaunched = transport({ environmentIds: environmentIds("env-b") });
    setAgentAwarenessEnvironmentTransport(relaunched);
    await vi.waitFor(() => expect(getAgentAwarenessRegistrationStatus()).toBe("registered"));
    expect(relaunched.registerDevice).not.toHaveBeenCalled();
    await readAppIconCount();
    expect(relaunched.getSnapshot).toHaveBeenCalledWith("env-b");

    // A cold launch reads the count before its registration got as far as the stored record.
    __resetAgentAwarenessRemoteRegistrationForTest();
    vi.mocked(Notifications.getDevicePushTokenAsync).mockReturnValue(new Promise(() => {}));
    const coldLaunch = transport({ environmentIds: environmentIds("env-b") });
    setAgentAwarenessEnvironmentTransport(coldLaunch);
    await readAppIconCount();
    expect(coldLaunch.getSnapshot).toHaveBeenCalledWith("env-b");

    // Pairing another server keeps the owner.
    const another = transport({ environmentIds: environmentIds("env-a", "env-b") });
    setAgentAwarenessEnvironmentTransport(another);
    await readAppIconCount();
    expect(another.getSnapshot).toHaveBeenCalledWith("env-b");

    // Once the owner is gone, the next owner is not known until the registration finishes, so
    // the icon keeps its count.
    setAgentAwarenessEnvironmentTransport(transport({ environmentIds: environmentIds("env-a") }));
    expect(await readAppIconCount()).toBeNull();
  });

  it("keeps the owner of a record from when the phone registered with one server", async () => {
    // What the stored record from then loads as: its owner, and no server's registration.
    registrationRecord.value = { environments: {}, owner: "env-b" };
    const environment = transport({ environmentIds: environmentIds("env-a", "env-b") });
    setAgentAwarenessEnvironmentTransport(environment);

    await vi.waitFor(() => expect(environment.registerDevice).toHaveBeenCalledTimes(2));
    expect(
      vi.mocked(environment.registerDevice).mock.calls.map(([id, input]) => [id, input.setsBadge]),
    ).toEqual([
      ["env-b", true],
      ["env-a", false],
    ]);
    await vi.waitFor(() =>
      expect(Object.keys(registrationRecord.value?.environments ?? {})).toHaveLength(2),
    );
    expect(registrationRecord.value?.owner).toBe("env-b");
  });

  it("registers again with an environment that forgot this device", async () => {
    const environment = transport();
    setAgentAwarenessEnvironmentTransport(environment);
    await vi.waitFor(() => expect(registrationRecord.value).not.toBeNull());

    await unregisterAgentAwarenessDeviceFromEnvironment("env-1" as EnvironmentId, () =>
      Promise.resolve(),
    );
    setAgentAwarenessEnvironmentTransport(null);
    setAgentAwarenessEnvironmentTransport(environment);

    await vi.waitFor(() => expect(environment.registerDevice).toHaveBeenCalledTimes(2));
  });

  it("drops a registration still in flight when this device is forgotten", async () => {
    let finishRecordLoad!: () => void;
    vi.mocked(loadAgentAwarenessRegistrationRecord).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRecordLoad = () => resolve(null);
        }),
    );
    let rotateToken!: Parameters<typeof Notifications.addPushTokenListener>[0];
    vi.mocked(Notifications.addPushTokenListener).mockImplementationOnce((listener) => {
      rotateToken = listener;
      return { remove: vi.fn() };
    });
    const environment = transport();
    setAgentAwarenessEnvironmentTransport(environment);
    await vi.waitFor(() => expect(loadAgentAwarenessRegistrationRecord).toHaveBeenCalled());

    await unregisterAgentAwarenessDeviceFromEnvironment("env-1" as EnvironmentId, () =>
      Promise.resolve(),
    );
    rotateToken({ type: "ios", data: "rotated-token" });
    finishRecordLoad();

    await vi.waitFor(() =>
      expect(environment.registerDevice).toHaveBeenCalledWith(
        "env-1",
        expect.objectContaining({ pushToken: "rotated-token" }),
      ),
    );
    expect(environment.registerDevice).toHaveBeenCalledTimes(1);
  });

  it("ends Live Activities when the last environment goes away but not on release", async () => {
    const environment = transport();
    setAgentAwarenessEnvironmentTransport(environment);
    await vi.waitFor(() => expect(environment.registerDevice).toHaveBeenCalledTimes(1));
    const activity = { end: vi.fn(() => Promise.resolve()) };
    activityMocks.getInstances.mockReturnValue([activity] as never);

    releaseAgentAwarenessEnvironmentTransport();
    expect(activity.end).not.toHaveBeenCalled();

    setAgentAwarenessEnvironmentTransport(null);
    expect(activity.end).toHaveBeenCalledWith("immediate");
  });

  it("reports missing server APNs credentials as a failed registration", async () => {
    const environment = transport({
      registerDevice: vi.fn(() =>
        Promise.resolve({ accepted: true as const, deliveryConfigured: false }),
      ),
    });
    setAgentAwarenessEnvironmentTransport(environment);

    await vi.waitFor(() => expect(getAgentAwarenessRegistrationStatus()).toBe("failed"));
  });

  it("registers an Android push token through the paired environment", async () => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
    vi.spyOn(Platform, "Version", "get").mockReturnValue(36);
    vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
      type: "android",
      data: "fcm-token",
    });
    const environment = transport({ environmentIds: environmentIds("android-environment") });
    setAgentAwarenessEnvironmentTransport(environment);

    await vi.waitFor(() => expect(environment.registerDevice).toHaveBeenCalledTimes(1));
    expect(environment.registerDevice).toHaveBeenCalledWith(
      "android-environment",
      expect.objectContaining({
        platform: "android",
        androidApiLevel: 36,
        pushToken: "fcm-token",
      }),
    );
    expect(configureAndroidAgentNotifications).toHaveBeenCalledWith(
      "device-1",
      "android-environment",
      true,
    );
    expect(clearAndroidAgentNotifications).not.toHaveBeenCalled();
    expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
  });

  it.effect("surfaces missing APNs credentials as an actionable error", () => {
    const environment = transport({
      registerDevice: vi.fn(() =>
        Promise.resolve({ accepted: true as const, deliveryConfigured: false }),
      ),
    });
    setAgentAwarenessEnvironmentTransport(environment);

    return Effect.gen(function* () {
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(getAgentAwarenessRegistrationStatus()).toBe("failed")),
      );
      const error = yield* Effect.flip(
        updateAgentAwarenessRegistrationPreferences({ liveActivitiesEnabled: true }),
      );
      expect(error).toBeInstanceOf(AgentAwarenessDeliveryUnavailableError);
      expect((error as Error).message).toBe(
        "The paired server has no APNs provider credentials configured.",
      );
    }).pipe(Effect.provide(layerPersistenceTest));
  });

  it.effect("registers a Live Activity token with the paired environment", () => {
    const environment = transport();
    setAgentAwarenessEnvironmentTransport(environment);
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn(),
    } as never;

    return Effect.gen(function* () {
      expect(yield* registerLiveActivityPushToken({ activity })).toBe(true);
      // No server told it owns the device yet.
      expect(environment.registerLiveActivity).toHaveBeenCalledWith(
        { deviceId: "device-1", activityPushToken: "activity-token" },
        null,
      );
    }).pipe(Effect.provide(layerPersistenceTest));
  });

  it.effect("registers a Live Activity push token that rotates after registration", () => {
    const environment = transport();
    setAgentAwarenessEnvironmentTransport(environment);
    let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
        tokenListener = listener;
        return { remove: vi.fn() };
      }),
    };

    return Effect.gen(function* () {
      expect(yield* registerLiveActivityPushToken({ activity: activity as never })).toBe(true);
      tokenListener?.({ pushToken: "rotated-activity-token" });
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(environment.registerLiveActivity).toHaveBeenCalledTimes(2)),
      );
      expect(
        vi.mocked(environment.registerLiveActivity).mock.calls.map(([input]) => input),
      ).toEqual([
        { deviceId: "device-1", activityPushToken: "activity-token" },
        { deviceId: "device-1", activityPushToken: "rotated-activity-token" },
      ]);
      expect(activity.addPushTokenListener).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layerPersistenceTest));
  });

  it("skips the Live Activity seed when the environment reports publishing disabled", async () => {
    environmentConfigsMock.configs.set("env-1", {
      environment: { capabilities: { agentActivityPublishing: false } },
    });

    armAgentAwarenessLiveActivityForLocalWork({
      environmentId: "env-1" as EnvironmentId,
      threadTitle: "Fix the flaky test",
      projectTitle: "t3code",
    });

    expect(loadPreferences).not.toHaveBeenCalled();
    expect(activityMocks.start).not.toHaveBeenCalled();
  });

  it("seeds the Live Activity for publishing and pre-capability environments", async () => {
    environmentConfigsMock.configs.set("env-publishing", {
      environment: { capabilities: { agentActivityPublishing: true } },
    });

    vi.mocked(loadPreferences).mockResolvedValueOnce({
      liveActivitiesEnabled: true,
    } as Preferences);
    armAgentAwarenessLiveActivityForLocalWork({
      environmentId: "env-publishing" as EnvironmentId,
      threadTitle: "Fix the flaky test",
      projectTitle: "t3code",
    });
    await vi.waitFor(() => expect(activityMocks.start).toHaveBeenCalledTimes(1));

    activityMocks.start.mockClear();
    vi.mocked(loadPreferences).mockResolvedValueOnce({
      liveActivitiesEnabled: true,
    } as Preferences);
    armAgentAwarenessLiveActivityForLocalWork({
      environmentId: "env-pre-capability" as EnvironmentId,
      threadTitle: "Fix the flaky test",
      projectTitle: "t3code",
    });
    await vi.waitFor(() => expect(activityMocks.start).toHaveBeenCalledTimes(1));
  });

  describe("home-screen widget", () => {
    beforeEach(() => {
      // Most cases cover only the widget, so keep the Live Activity from priming.
      vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: false } as Preferences);
    });

    const aggregate: RelayAgentActivityAggregateState = {
      title: "T3 Code",
      subtitle: "Agent work in progress",
      activeCount: 1,
      updatedAt: "2026-10-18T10:00:00.000Z",
      activities: [
        {
          environmentId: "env-1" as EnvironmentId,
          threadId: "thread-1" as ThreadId,
          projectTitle: "t3code",
          threadTitle: "Fix the widget",
          modelTitle: "GPT-5.5",
          phase: "running",
          status: "Working",
          updatedAt: "2026-10-18T10:00:00.000Z",
          deepLink: "/threads/env-1/thread-1",
        },
      ],
    };

    // Activation refreshes in the background and registers the device. Its snapshot read never
    // answers, so each case drives the reads it lists, in order.
    function activate(reads: ReadonlyArray<() => Promise<AgentAwarenessSnapshot>>) {
      let markActivationRead = () => {};
      const activationRead = new Promise<void>((resolve) => {
        markActivationRead = resolve;
      });
      let markRegistered = () => {};
      const registered = new Promise<void>((resolve) => {
        markRegistered = resolve;
      });
      const getSnapshot = vi.fn<() => Promise<AgentAwarenessSnapshot>>();
      getSnapshot.mockImplementationOnce(() => {
        markActivationRead();
        return new Promise(() => {});
      });
      for (const read of reads) {
        getSnapshot.mockImplementationOnce(read);
      }
      setAgentAwarenessEnvironmentTransport(
        transport({
          getSnapshot,
          registerDevice: vi.fn((environmentId, input) => {
            markRegistered();
            return pushCapableServer(environmentId, input);
          }),
        }),
      );
      return Effect.promise(() => Promise.all([activationRead, registered]));
    }

    it.effect("publishes idle snapshots and keeps the last one when a read fails", () =>
      Effect.gen(function* () {
        yield* activate([
          () => Promise.resolve({ aggregate }),
          () => Promise.resolve({ aggregate: null }),
          () => Promise.reject(new Error("offline")),
        ]);

        yield* refreshActiveLiveActivityRemoteRegistration();
        yield* refreshActiveLiveActivityRemoteRegistration();
        yield* refreshActiveLiveActivityRemoteRegistration();

        expect(publishWidgetMock.mock.calls).toEqual([
          [{ kind: "snapshot", aggregate }],
          [{ kind: "snapshot", aggregate: null }],
        ]);
      }).pipe(Effect.provide(layerPersistenceTest)),
    );

    it.effect("keeps the newest rows when an older overlapping read finishes last", () =>
      Effect.gen(function* () {
        const newer = { ...aggregate, activeCount: 2 };
        let markOlderRequested = () => {};
        const olderRequested = new Promise<void>((resolve) => {
          markOlderRequested = resolve;
        });
        let answerOlder = (_snapshot: AgentAwarenessSnapshot) => {};
        yield* activate([
          () => {
            markOlderRequested();
            return new Promise((resolve) => {
              answerOlder = resolve;
            });
          },
          () => Promise.resolve({ aggregate: newer }),
        ]);

        const older = yield* Effect.forkChild(refreshActiveLiveActivityRemoteRegistration());
        yield* Effect.promise(() => olderRequested);
        yield* refreshActiveLiveActivityRemoteRegistration();
        answerOlder({ aggregate });
        yield* Fiber.join(older);

        expect(publishWidgetMock.mock.calls).toEqual([[{ kind: "snapshot", aggregate: newer }]]);
      }).pipe(Effect.provide(layerPersistenceTest)),
    );

    it.effect("does not prime a Live Activity from a read a newer one replaced", () =>
      Effect.gen(function* () {
        yield* activate([
          () => Promise.resolve({ aggregate }),
          () => Promise.resolve({ aggregate: { ...aggregate, activeCount: 0, activities: [] } }),
        ]);
        let markPreferencesRequested = () => {};
        const preferencesRequested = new Promise<void>((resolve) => {
          markPreferencesRequested = resolve;
        });
        let resolvePreferences = (_preferences: Preferences) => {};
        vi.mocked(loadPreferences).mockImplementationOnce(() => {
          markPreferencesRequested();
          return new Promise((resolve) => {
            resolvePreferences = resolve;
          });
        });

        const older = yield* Effect.forkChild(refreshActiveLiveActivityRemoteRegistration());
        yield* Effect.promise(() => preferencesRequested);
        yield* refreshActiveLiveActivityRemoteRegistration();
        resolvePreferences({ liveActivitiesEnabled: true } as Preferences);
        yield* Fiber.join(older);

        expect(activityMocks.start).not.toHaveBeenCalled();
      }).pipe(Effect.provide(layerPersistenceTest)),
    );
  });
});

describe("removing a paired environment", () => {
  it("asks that environment to forget this device", async () => {
    const unregister = vi.fn(() => Promise.resolve());

    await unregisterAgentAwarenessDeviceFromEnvironment("env-1" as EnvironmentId, unregister);

    expect(unregister).toHaveBeenCalledWith("device-1");
  });

  it("does not block removal when the environment rejects or never answers", async () => {
    await expect(
      unregisterAgentAwarenessDeviceFromEnvironment("env-1" as EnvironmentId, () =>
        Promise.reject(new Error("offline")),
      ),
    ).resolves.toBeUndefined();

    vi.useFakeTimers();
    try {
      const removal = unregisterAgentAwarenessDeviceFromEnvironment(
        "env-1" as EnvironmentId,
        () => new Promise(() => {}),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(removal).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
