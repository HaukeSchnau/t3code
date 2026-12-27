import { beforeEach, vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import type {
  AgentAwarenessRegistrationResult,
  AgentAwarenessSnapshot,
} from "@t3tools/contracts/agentAwareness";
import {
  loadAgentAwarenessDeviceId,
  loadAgentAwarenessRegistrationRecord,
  loadOrCreateAgentAwarenessDeviceId,
  loadPreferences,
  saveAgentAwarenessRegistrationRecord,
} from "../../persistence/imperative";
import {
  MobilePreferencesLoadError,
  MobilePreferencesStore,
  type Preferences,
} from "../../persistence/mobile-preferences";
import { MobileSecureStorageError } from "../../persistence/mobile-secure-storage";
import * as MobileStorage from "../../persistence/mobile-storage";
import {
  __resetAgentAwarenessRemoteRegistrationForTest,
  agentAwarenessNotificationsReady,
  getAgentAwarenessRegistrationStatus,
  refreshActiveLiveActivityRemoteRegistration,
  registerLiveActivityPushToken,
  type AgentAwarenessRegistrationServices,
  type AgentAwarenessEnvironmentTransport,
  AgentAwarenessDeliveryUnavailableError,
  armAgentAwarenessLiveActivityForLocalWork,
  mergeAgentAwarenessRegistrationPreferences,
  releaseAgentAwarenessEnvironmentTransport,
  retryAgentAwarenessRegistration,
  setAgentAwarenessEnvironmentTransport,
  unregisterAgentAwarenessDeviceFromEnvironment,
  updateAgentAwarenessRegistrationPreferences,
} from "./remoteRegistration";
import { runtime } from "../../lib/runtime";
import {
  configureAndroidAgentNotifications,
  clearAndroidAgentNotifications,
} from "./androidNotifications";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

const activityMocks = vi.hoisted(() => ({
  dismissEnded: vi.fn(),
  getInstances: vi.fn(() => []),
  start: vi.fn(() => ({})),
}));
const publishWidgetMock = vi.hoisted(() => vi.fn((_source: unknown) => Promise.resolve()));
const environmentConfigsMock = vi.hoisted(() => ({
  configs: new Map<
    string,
    {
      environment: {
        capabilities: {
          agentActivityPublishing?: boolean;
          appIconBadge?: "own" | "sum" | "none";
          quietHours?: boolean;
        };
      };
    }
  >(),
}));
const registrationRecord = vi.hoisted(() => ({
  value: null as { readonly environments: Readonly<Record<string, string>> } | null,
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

/** A server that can deliver APNs. */
const pushCapableServer = (): Promise<AgentAwarenessRegistrationResult> =>
  Promise.resolve({ accepted: true as const, deliveryConfigured: true });

function transport(
  overrides: Partial<AgentAwarenessEnvironmentTransport> = {},
): AgentAwarenessEnvironmentTransport {
  return {
    environmentIds: environmentIds("env-1"),
    registerDevice: vi.fn(pushCapableServer),
    registerLiveActivity: vi.fn(pushCapableServer),
    getSnapshot: vi.fn(() => Promise.resolve({ aggregate: null })),
    ...overrides,
  };
}

/** A transport with these environments switched on. */
const fleet = (...ids: string[]) => transport({ environmentIds: environmentIds(...ids) });

const registeredWith = (environment: AgentAwarenessEnvironmentTransport) =>
  vi.mocked(environment.registerDevice).mock.calls.map(([id]) => id);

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

  it("registers with every server the same way, and asks one without APNs again", async () => {
    const environment = fleet("env-a", "env-b", "env-c");
    vi.mocked(environment.registerDevice).mockImplementation((environmentId) =>
      Promise.resolve({ accepted: true as const, deliveryConfigured: environmentId !== "env-c" }),
    );
    setAgentAwarenessEnvironmentTransport(environment);

    await vi.waitFor(() => expect(registrationRecord.value).not.toBeNull());
    expect(registeredWith(environment)).toEqual(["env-a", "env-b", "env-c"]);
    const [first, ...others] = vi.mocked(environment.registerDevice).mock.calls.map(([, i]) => i);
    for (const input of others) expect(input).toEqual(first);
    // env-c has no APNs key: it holds the registration and is asked again.
    expect(registrationRecord.value).toEqual({
      environments: { "env-a": expect.any(String), "env-b": expect.any(String), "env-c": "" },
    });
    expect(getAgentAwarenessRegistrationStatus()).toBe("registered");

    retryAgentAwarenessRegistration();
    await vi.waitFor(() => expect(environment.registerDevice).toHaveBeenCalledTimes(4));
    expect(vi.mocked(environment.registerDevice).mock.calls[3]?.[0]).toBe("env-c");
  });

  it("sends its quiet hours again once a server that did not know them does", async () => {
    const environment = fleet("env-1");
    const runs = (capabilities: { quietHours?: boolean }) =>
      environmentConfigsMock.configs.set("env-1", { environment: { capabilities } });
    runs({});
    setAgentAwarenessEnvironmentTransport(environment);
    await vi.waitFor(() => expect(registrationRecord.value).not.toBeNull());
    const reconnect = async () => {
      retryAgentAwarenessRegistration();
      await runtime.runPromiseExit(updateAgentAwarenessRegistrationPreferences({}));
    };
    await reconnect();
    expect(environment.registerDevice).toHaveBeenCalledTimes(1);
    // It updates; until its config loads again, what it holds is unknown.
    environmentConfigsMock.configs.clear();
    await reconnect();
    expect(environment.registerDevice).toHaveBeenCalledTimes(1);
    runs({ quietHours: true });
    await reconnect();
    await reconnect();
    expect(environment.registerDevice).toHaveBeenCalledTimes(2);
  });

  it("tells a server that slept while the phone travelled its new time zone once they connect", async () => {
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions");
    const travelTo = (timeZone: string) =>
      zone.mockReturnValue({ timeZone } as Intl.ResolvedDateTimeFormatOptions);
    let asleep = false;
    const environment = fleet("sum", "worker");
    vi.mocked(environment.registerDevice).mockImplementation((environmentId) =>
      asleep && environmentId === "worker"
        ? Promise.reject(new Error("It sleeps."))
        : Promise.resolve({ accepted: true as const, deliveryConfigured: true }),
    );
    const reconnect = async () => {
      retryAgentAwarenessRegistration();
      await runtime.runPromiseExit(updateAgentAwarenessRegistrationPreferences({}));
      return vi
        .mocked(environment.registerDevice)
        .mock.calls.splice(0)
        .map(([id, input]) => [id, input.preferences.quietHours?.timeZone]);
    };
    try {
      travelTo("Europe/Berlin");
      setAgentAwarenessEnvironmentTransport(environment);
      await reconnect();
      asleep = true;
      travelTo("America/Los_Angeles");
      expect(new Set((await reconnect()).map(([, sent]) => sent))).toEqual(
        new Set(["America/Los_Angeles"]),
      );
      asleep = false;
      expect(await reconnect()).toEqual([["worker", "America/Los_Angeles"]]);
      expect(await reconnect()).toEqual([]);
    } finally {
      zone.mockRestore();
    }
  });

  it("registers with a server that connects while another one's registration is under way", async () => {
    let awake = false;
    let answerB!: () => void;
    const environment = fleet("env-a", "env-b");
    vi.mocked(environment.registerDevice).mockImplementation((environmentId) => {
      if (environmentId === "env-a" && !awake) {
        return Promise.reject(new Error("env-a is not connected."));
      }
      if (environmentId === "env-b") {
        return new Promise((resolve) => {
          answerB = () => resolve({ accepted: true as const, deliveryConfigured: true });
        });
      }
      return pushCapableServer();
    });
    setAgentAwarenessEnvironmentTransport(environment);
    await vi.waitFor(() => expect(environment.registerDevice).toHaveBeenCalledTimes(2));

    // env-a connects while env-b has not answered yet.
    awake = true;
    retryAgentAwarenessRegistration();
    answerB();

    await vi.waitFor(() =>
      expect(registeredWith(environment)).toEqual(["env-a", "env-b", "env-a"]),
    );
    await vi.waitFor(() =>
      expect(Object.keys(registrationRecord.value?.environments ?? {})).toEqual(["env-a", "env-b"]),
    );
  });

  it("sends a preference change only after the registration under way", async () => {
    let answerB: (() => void) | undefined;
    const environment = fleet("env-a", "env-b");
    vi.mocked(environment.registerDevice).mockImplementation((environmentId) =>
      environmentId === "env-b" && answerB === undefined
        ? new Promise((resolve) => {
            answerB = () => resolve({ accepted: true as const, deliveryConfigured: true });
          })
        : pushCapableServer(),
    );
    const liveActivitiesSent = () =>
      vi
        .mocked(environment.registerDevice)
        .mock.calls.map(([id, input]) => `${id}:${input.preferences.liveActivitiesEnabled}`);
    vi.useFakeTimers();
    try {
      setAgentAwarenessEnvironmentTransport(environment);
      await vi.waitFor(() => expect(liveActivitiesSent()).toEqual(["env-a:true", "env-b:true"]));

      const change = runtime.runPromiseExit(
        updateAgentAwarenessRegistrationPreferences({ liveActivitiesEnabled: false }),
      );
      await vi.runAllTimersAsync();
      expect(liveActivitiesSent()).toHaveLength(2);

      answerB?.();
      await vi.runAllTimersAsync();
      expect((await change)._tag).toBe("Success");
      expect(liveActivitiesSent().slice(2)).toEqual(["env-a:false", "env-b:false"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a changed preference for a server that wakes before Settings saved it", async () => {
    let awake = false;
    const environment = fleet("env-a", "env-b");
    vi.mocked(environment.registerDevice).mockImplementation((environmentId) =>
      environmentId === "env-b" && !awake
        ? Promise.reject(new Error("env-b is asleep."))
        : pushCapableServer(),
    );
    setAgentAwarenessEnvironmentTransport(environment);
    await vi.waitFor(() => expect(registrationRecord.value).not.toBeNull());

    // Settings saves the preference only after this returns; the store still says true.
    const change = await runtime.runPromiseExit(
      updateAgentAwarenessRegistrationPreferences({ liveActivitiesEnabled: false }),
    );
    expect(change._tag).toBe("Success");
    awake = true;
    retryAgentAwarenessRegistration();

    await vi.waitFor(() => expect(registrationRecord.value?.environments["env-b"]).toBeDefined());
    expect(
      vi
        .mocked(environment.registerDevice)
        .mock.calls.slice(4)
        .map(([id, input]) => `${id}:${input.preferences.liveActivitiesEnabled}`),
    ).toEqual(["env-b:false"]);
  });

  it("forgets this device on one server and keeps it registered on the others", async () => {
    const environment = fleet("env-a", "env-b", "env-c");
    setAgentAwarenessEnvironmentTransport(environment);
    await vi.waitFor(() =>
      expect(Object.keys(registrationRecord.value?.environments ?? {})).toHaveLength(3),
    );

    // Switching two off at once: each forgets the device, and neither stays recorded.
    const unregister = vi.fn(() => Promise.resolve());
    await Promise.all([
      unregisterAgentAwarenessDeviceFromEnvironment("env-a" as EnvironmentId, unregister),
      unregisterAgentAwarenessDeviceFromEnvironment("env-c" as EnvironmentId, unregister),
    ]);
    expect(unregister).toHaveBeenCalledTimes(2);
    expect(registrationRecord.value).toEqual({ environments: { "env-b": expect.any(String) } });
    const remaining = fleet("env-b");
    setAgentAwarenessEnvironmentTransport(remaining);
    // It learns that it is the only one now, so its summary leaves its name out.
    await vi.waitFor(() => expect(registeredWith(remaining)).toEqual(["env-b"]));
    expect(vi.mocked(remaining.registerDevice).mock.calls[0]?.[1].onlyServer).toBe(true);

    // Switching them back on registers both again, and the third hears that it has company.
    const all = fleet("env-a", "env-b", "env-c");
    setAgentAwarenessEnvironmentTransport(all);
    await vi.waitFor(() => expect(registeredWith(all)).toEqual(["env-a", "env-b", "env-c"]));
    expect(vi.mocked(all.registerDevice).mock.calls[1]?.[1].onlyServer).toBe(false);
  });

  it("registers the Live Activity with every server until one that drives the card took it", async () => {
    environmentConfigsMock.configs.set("env-sum", {
      environment: { capabilities: { appIconBadge: "sum" } },
    });
    environmentConfigsMock.configs.set("env-none", {
      environment: { capabilities: { appIconBadge: "none" } },
    });
    let restarted = false;
    const environment = fleet("env-sum", "env-none");
    vi.mocked(environment.registerLiveActivity).mockImplementation((environmentId) =>
      environmentId === "env-sum" && !restarted
        ? Promise.reject(new Error("env-sum is restarting."))
        : pushCapableServer(),
    );
    activityMocks.getInstances.mockReturnValue([
      {
        getId: () => "activity-1",
        getPushToken: vi.fn(() => Promise.resolve("activity-token")),
        addPushTokenListener: vi.fn(),
      },
    ] as never);
    const takenBy = () =>
      vi.mocked(environment.registerLiveActivity).mock.calls.map(([id, input]) => {
        expect(input).toEqual({ deviceId: "device-1", activityPushToken: "activity-token" });
        return id;
      });
    vi.useFakeTimers();
    try {
      setAgentAwarenessEnvironmentTransport(environment);
      await vi.waitFor(() => expect(takenBy()).toEqual(["env-sum", "env-none"]));

      // env-none never drives the card, whatever it answers, so the phone asks again.
      restarted = true;
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(takenBy()).toHaveLength(4));
      expect(takenBy().slice(2)).toEqual(["env-sum", "env-none"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again for a card started for a sent message until a server that drives it took it", async () => {
    environmentConfigsMock.configs.set("env-sum", {
      environment: { capabilities: { appIconBadge: "sum" } },
    });
    environmentConfigsMock.configs.set("env-none", {
      environment: { capabilities: { appIconBadge: "none" } },
    });
    let restarted = false;
    const environment = fleet("env-sum", "env-none");
    vi.mocked(environment.registerLiveActivity).mockImplementation((environmentId) =>
      environmentId === "env-sum" && !restarted
        ? Promise.reject(new Error("env-sum is restarting."))
        : pushCapableServer(),
    );
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn(),
    };
    activityMocks.start.mockReturnValueOnce(activity as never);
    const takenBy = () => vi.mocked(environment.registerLiveActivity).mock.calls.map(([id]) => id);
    vi.useFakeTimers();
    try {
      setAgentAwarenessEnvironmentTransport(environment);
      // With no card yet, the refresh on activation registers nothing and asks for no retry.
      await vi.runAllTimersAsync();

      armAgentAwarenessLiveActivityForLocalWork({
        environmentId: "env-sum" as EnvironmentId,
        threadTitle: "Fix the flaky test",
        projectTitle: "t3code",
      });
      await vi.waitFor(() => expect(takenBy()).toEqual(["env-sum", "env-none"]));

      activityMocks.getInstances.mockReturnValue([activity] as never);
      restarted = true;
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(takenBy()).toHaveLength(4));
      expect(takenBy().slice(2)).toEqual(["env-sum", "env-none"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't keep asking when no switched-on server drives the card", async () => {
    environmentConfigsMock.configs.set("env-a", {
      environment: { capabilities: { appIconBadge: "none" } },
    });
    environmentConfigsMock.configs.set("env-b", {
      environment: { capabilities: { appIconBadge: "none" } },
    });
    const environment = fleet("env-a", "env-b");
    activityMocks.getInstances.mockReturnValue([
      {
        getId: () => "activity-1",
        getPushToken: vi.fn(() => Promise.resolve("activity-token")),
        addPushTokenListener: vi.fn(),
      },
    ] as never);
    vi.useFakeTimers();
    try {
      setAgentAwarenessEnvironmentTransport(environment);
      await vi.waitFor(() => expect(environment.registerLiveActivity).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(45_000);
      expect(environment.registerLiveActivity).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again for a rotated card token that no server that drives the card took", async () => {
    environmentConfigsMock.configs.set("env-sum", {
      environment: { capabilities: { appIconBadge: "sum" } },
    });
    let restarting = false;
    const environment = fleet("env-sum");
    vi.mocked(environment.registerLiveActivity).mockImplementation(() =>
      restarting ? Promise.reject(new Error("env-sum is restarting.")) : pushCapableServer(),
    );
    let token = "activity-token";
    let rotate!: (event: { readonly pushToken: string }) => void;
    activityMocks.getInstances.mockReturnValue([
      {
        getId: () => "activity-1",
        getPushToken: vi.fn(() => Promise.resolve(token)),
        addPushTokenListener: vi.fn((listener: typeof rotate) => {
          rotate = listener;
          return { remove: vi.fn() };
        }),
      },
    ] as never);
    const tokens = () =>
      vi
        .mocked(environment.registerLiveActivity)
        .mock.calls.map(([, input]) => input.activityPushToken);
    vi.useFakeTimers();
    try {
      setAgentAwarenessEnvironmentTransport(environment);
      await vi.waitFor(() => expect(tokens()).toEqual(["activity-token"]));
      await vi.waitFor(() => expect(rotate).toBeDefined());

      // iOS rotates the token while env-sum restarts.
      restarting = true;
      token = "rotated-token";
      rotate({ pushToken: token });
      await vi.waitFor(() => expect(tokens()).toEqual(["activity-token", "rotated-token"]));

      restarting = false;
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(tokens()).toHaveLength(3));
      expect(tokens()[2]).toBe("rotated-token");
    } finally {
      vi.useRealTimers();
    }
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
      expect(environment.registerLiveActivity).toHaveBeenCalledWith("env-1", {
        deviceId: "device-1",
        activityPushToken: "activity-token",
      });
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
        vi.mocked(environment.registerLiveActivity).mock.calls.map(([, input]) => input),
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
          registerDevice: vi.fn(() => {
            markRegistered();
            return pushCapableServer();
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

    it.effect("reads the snapshot from a server known to set the count first", () =>
      Effect.gen(function* () {
        environmentConfigsMock.configs.set("env-a", {
          environment: { capabilities: { appIconBadge: "none" } },
        });
        environmentConfigsMock.configs.set("env-b", {
          environment: { capabilities: { appIconBadge: "sum" } },
        });
        // A server whose config has not loaded may be set to none.
        const environment = fleet("env-unloaded", "env-a", "env-b");
        setAgentAwarenessEnvironmentTransport(environment);

        yield* refreshActiveLiveActivityRemoteRegistration();
        const readFrom = vi.mocked(environment.getSnapshot).mock.calls.map(([id]) => id);
        expect(new Set(readFrom)).toEqual(new Set(["env-b"]));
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
