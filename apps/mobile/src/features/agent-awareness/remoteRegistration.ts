import { type LiveActivity } from "expo-widgets";
import {
  configureAndroidAgentNotifications,
  clearAndroidAgentNotifications,
} from "./androidNotifications";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { AppState, Platform } from "react-native";
import { getMessages, msg } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { findErrorTraceId } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  AgentAwarenessDeviceRegistrationInput,
  AgentAwarenessLiveActivityRegistrationInput,
  AgentAwarenessRegistrationResult,
  AgentAwarenessSnapshot,
} from "@t3tools/contracts/agentAwareness";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { MobilePreferencesStore, type Preferences } from "../../persistence/mobile-preferences";
import * as MobileStorage from "../../persistence/mobile-storage";
import { loadPreferences } from "../../persistence/imperative";
import type { AgentActivityProps } from "../../widgets/AgentActivity";
import {
  agentActivityText,
  type AgentActivityWidgetSource,
} from "../../widgets/agentActivityWidgetTimeline";
import { publishAgentActivityWidget } from "../../widgets/publishAgentActivityWidget";
import {
  dismissEndedAgentLiveActivities,
  getAgentLiveActivities,
  startAgentLiveActivity,
} from "./agentLiveActivity";
import { supportsAgentAwarenessPush } from "./capabilities";
import {
  resolveApsEnvironment,
  makeAgentAwarenessDeviceRegistrationInput,
} from "./registrationPayload";

const REMOTE_ACTIVITY_REGISTRATION_RETRY_MS = 15_000;
const DEVICE_UNREGISTRATION_TIMEOUT = "5 seconds";

const AgentAwarenessOperation = Schema.Literals([
  "read-notification-permissions",
  "read-native-push-token",
  "register-device-with-environment",
  "unregister-device-with-environment",
  "register-live-activity-with-environment",
  "read-agent-awareness-snapshot",
  "load-device-registration-identifier",
  "load-device-registration-preferences",
  "load-device-unregistration-identifier",
  "read-live-activity-push-token",
  "load-live-activity-registration-identifier",
  "list-active-live-activities",
  "load-live-activity-prime-preferences",
  "prime-live-activity",
  "load-registration-record",
]);

export class AgentAwarenessOperationError extends Schema.TaggedError<AgentAwarenessOperationError>()(
  "AgentAwarenessOperationError",
  {
    operation: AgentAwarenessOperation,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Agent awareness operation ${this.operation} failed.`;
  }
}

export class AgentAwarenessDeliveryUnavailableError extends Schema.TaggedError<AgentAwarenessDeliveryUnavailableError>()(
  "AgentAwarenessDeliveryUnavailableError",
  {},
) {
  override get message(): string {
    return "The paired server has no APNs provider credentials configured.";
  }
}

export type AgentAwarenessRegistrationError =
  | AgentAwarenessOperationError
  | AgentAwarenessDeliveryUnavailableError;

export type AgentAwarenessRegistrationServices =
  | MobileStorage.MobileStorage
  | MobilePreferencesStore;

// ActivityKit returns new wrappers per id; serialize by id to prevent stale-token registration.
const activityPushTokenLocks = new Map<string, Semaphore.Semaphore>();
// Each accepted registration replays the server aggregate, repairing drifted or orphaned activities.
const ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS = 60_000;
// Match the paired server's STALE_AFTER_SECONDS (apps/server agentAwareness/ApnsProvider.ts) so
// activities expire even if registration fails.
const LIVE_ACTIVITY_STALE_AFTER_MS = 10 * 60_000;
const liveActivityStaleDate = () => new Date(Date.now() + LIVE_ACTIVITY_STALE_AFTER_MS);
const registeredActivityPushTokens = new Map<string, number>();
// Refreshes can overlap (environment activation, foreground, retry); only the newest read may
// repaint, so a slow older response never overwrites newer rows.
let widgetSnapshotReads = 0;
let androidDeviceReplayedAt: number | null = null;
let lastNativePushToken: string | null = null;
let registeredWithPushToken = false;
let nativePushTokenRotations = 0;
let pushTokenSubscription: { remove: () => void } | null = null;
let appStateSubscription: { remove: () => void } | null = null;

export type AgentAwarenessRegistrationStatus = "unknown" | "pending" | "registered" | "failed";
let registrationStatus: AgentAwarenessRegistrationStatus = "unknown";
const registrationStatusListeners = new Set<() => void>();

function setRegistrationStatus(
  next: AgentAwarenessRegistrationStatus,
  withPushToken = registeredWithPushToken,
): void {
  if (registrationStatus === next && registeredWithPushToken === withPushToken) {
    return;
  }
  registrationStatus = next;
  registeredWithPushToken = withPushToken;
  for (const listener of registrationStatusListeners) {
    listener();
  }
}

export function getAgentAwarenessRegistrationStatus(): AgentAwarenessRegistrationStatus {
  return registrationStatus;
}

// Live Activities use their own push tokens, so device registration alone does not mean
// the relay can deliver notifications.
export function agentAwarenessNotificationsReady(): boolean {
  return registrationStatus === "registered" && registeredWithPushToken;
}

export function subscribeAgentAwarenessRegistrationStatus(listener: () => void): () => void {
  registrationStatusListeners.add(listener);
  return () => {
    registrationStatusListeners.delete(listener);
  };
}
let activeLiveActivityRegistrationRetry: ReturnType<typeof setTimeout> | null = null;

export interface AgentAwarenessEnvironmentTransport {
  /** The switched-on environments the device registers with. */
  readonly environmentIds: readonly EnvironmentId[];
  readonly registerDevice: (
    environmentId: EnvironmentId,
    input: AgentAwarenessDeviceRegistrationInput,
  ) => Promise<AgentAwarenessRegistrationResult>;
  readonly registerLiveActivity: (
    environmentId: EnvironmentId,
    input: AgentAwarenessLiveActivityRegistrationInput,
  ) => Promise<AgentAwarenessRegistrationResult>;
  readonly getSnapshot: (environmentId: EnvironmentId) => Promise<AgentAwarenessSnapshot>;
}

function transportIdentity(transport: AgentAwarenessEnvironmentTransport): string {
  return transport.environmentIds.join("|");
}

let environmentTransport: AgentAwarenessEnvironmentTransport | null = null;
// One read and write of the registration record at a time, so forgetting several environments
// at once never writes back an entry another forget removed.
const registrationRecordLock = Semaphore.makeUnsafe(1);
// One registration pass at a time, Settings' included, so a server never takes an older pass's
// preferences after a newer one's while the record says it holds the newer ones.
const registrationPassLock = Semaphore.makeUnsafe(1);
// Settings registers a changed preference before it saves it (liveActivityPreferences.ts). Every
// later pass sends it too, so one that reads the store before the save never sends the old value.
let registrationPreferencesOverride: Partial<Preferences> = {};
// The last paired environment was removed, unlike a remount that releases the transport.
let pairedEnvironmentsRemoved = false;
let deviceRegistrationGeneration = 0;
let activeDeviceRegistration: {
  readonly input: DeviceRegistrationInput;
  operation: Promise<void>;
} | null = null;
let pendingDeviceRegistration: {
  readonly input: DeviceRegistrationInput;
  readonly context: string;
} | null = null;

interface DeviceRegistrationInput {
  readonly observedPushToken?: string;
}

export function mergeAgentAwarenessRegistrationPreferences(
  stored: Preferences,
  override: Partial<Preferences> | undefined,
): Preferences {
  return { ...stored, ...override };
}

function canRegisterRemoteLiveActivities(): boolean {
  return Platform.OS === "ios";
}

function canRegisterPushNotifications(): boolean {
  return Platform.OS === "ios" || Platform.OS === "android";
}

export function setAgentAwarenessEnvironmentTransport(
  transport: AgentAwarenessEnvironmentTransport | null,
): void {
  const isExistingIdentity =
    transport !== null &&
    environmentTransport !== null &&
    transportIdentity(environmentTransport) === transportIdentity(transport);
  if (!isExistingIdentity) {
    if (environmentTransport) {
      clearAndroidAgentNotifications();
    }
    androidDeviceReplayedAt = null;
    deviceRegistrationGeneration++;
    activeDeviceRegistration = null;
    pendingDeviceRegistration = null;
    registeredActivityPushTokens.clear();
  }
  environmentTransport = transport;
  pairedEnvironmentsRemoved = transport === null;
  if (!transport) {
    clearAndroidAgentNotifications();
    pushTokenSubscription?.remove();
    pushTokenSubscription = null;
    appStateSubscription?.remove();
    appStateSubscription = null;
    if (activeLiveActivityRegistrationRetry) {
      clearTimeout(activeLiveActivityRegistrationRetry);
      activeLiveActivityRegistrationRetry = null;
    }
    // With no paired environment left, nothing can update or end the activities.
    endLocalLiveActivities("live activity cleanup after removing the last environment failed");
    setRegistrationStatus("unknown");
    return;
  }
  ensurePushTokenListener();
  ensureAppStateListener();
  runRegistrationInBackground(
    refreshActiveLiveActivityRemoteRegistration(),
    "active live activity registration after paired environment activation failed",
  );
  if (isExistingIdentity) {
    // Reinstalling the same environment transport normally needs no
    // re-registration — but if the previous attempt never succeeded, this is
    // the only trigger that will retry it before the next cold start.
    if (registrationStatus !== "registered") {
      enqueueDeviceRegistration({}, "device registration retry after environment refresh failed");
    }
    return;
  }
  enqueueDeviceRegistration({}, "device registration after environment activation failed");
}

// Remounts and environment list changes keep the registration and lock-screen activities.
export function releaseAgentAwarenessEnvironmentTransport(): void {
  environmentTransport = null;
  deviceRegistrationGeneration++;
  activeDeviceRegistration = null;
  pendingDeviceRegistration = null;
  androidDeviceReplayedAt = null;
  pushTokenSubscription?.remove();
  pushTokenSubscription = null;
  appStateSubscription?.remove();
  appStateSubscription = null;
  if (activeLiveActivityRegistrationRetry) {
    clearTimeout(activeLiveActivityRegistrationRetry);
    activeLiveActivityRegistrationRetry = null;
  }
}

// Upstream's CloudAuthProvider hands T3 Connect credentials to relay-backed awareness through
// these hooks. Devices register with paired environments here, so account changes leave
// registration alone (patches/accountless-direct-agent-awareness.md).
export function setAgentAwarenessRelayTokenProvider(
  _provider: (() => Promise<string | null>) | null,
  _identity?: string,
): void {}

export function releaseAgentAwarenessRelayTokenProvider(): void {}

export function unregisterAgentAwarenessDeviceForCurrentUser(
  _tokenProvider: () => Promise<string | null>,
): Effect.Effect<void> {
  return Effect.void;
}

function iosMajorVersion(): number {
  const version = Platform.Version;
  if (typeof version === "number") {
    return Math.floor(version);
  }
  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  return Number.isFinite(major) ? major : 18;
}

const nativePushTokenRegistration = Effect.fn("remoteRegistration.nativePushTokenRegistration")(
  function* (observedPushToken?: string) {
    if (!canRegisterPushNotifications() || !supportsAgentAwarenessPush()) {
      return { notificationsEnabled: false, pushToken: null, notificationPermissionGranted: false };
    }
    const permissions = yield* Effect.tryPromise({
      try: () => Notifications.getPermissionsAsync(),
      catch: (cause) =>
        new AgentAwarenessOperationError({
          operation: "read-notification-permissions",
          cause,
        }),
    });
    // Android FCM data delivery is independent of notification presentation permission.
    if (!permissions.granted && Platform.OS !== "android") {
      return { notificationsEnabled: false, pushToken: null, notificationPermissionGranted: false };
    }
    const alertsEnabled =
      permissions.granted &&
      (Platform.OS === "android" && Number(Platform.Version) >= 26
        ? yield* Effect.tryPromise({
            try: () => Notifications.getNotificationChannelAsync("agent-alerts"),
            catch: (cause) =>
              new AgentAwarenessOperationError({
                operation: "read-notification-permissions",
                cause,
              }),
          }).pipe(
            Effect.map((channel) => channel?.importance !== Notifications.AndroidImportance.NONE),
            Effect.orElseSucceed(() => false),
          )
        : true);
    if (observedPushToken) {
      lastNativePushToken = observedPushToken;
      nativePushTokenRotations++;
      return {
        notificationsEnabled: alertsEnabled,
        pushToken: observedPushToken,
        notificationPermissionGranted: permissions.granted,
      };
    }
    const rotationsBeforeLookup = nativePushTokenRotations;
    const token = yield* Effect.tryPromise({
      try: () => Notifications.getDevicePushTokenAsync(),
      catch: (cause) =>
        new AgentAwarenessOperationError({
          operation: "read-native-push-token",
          cause,
        }),
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          logRegistrationError("native push token lookup failed", error);
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    const lookedUpPushToken =
      token?.type === Platform.OS && typeof token.data === "string" && token.data.trim().length > 0
        ? token.data.trim()
        : null;
    // A rotation observed while this lookup ran is newer than what the lookup returned.
    if (lookedUpPushToken && rotationsBeforeLookup === nativePushTokenRotations) {
      lastNativePushToken = lookedUpPushToken;
    }
    const pushToken = lastNativePushToken;
    // A missing token must not disable notifications the relay accepted.
    return {
      notificationsEnabled: alertsEnabled,
      pushToken,
      notificationPermissionGranted: permissions.granted,
    };
  },
);

function registrationSignature(body: AgentAwarenessDeviceRegistrationInput): string {
  return [
    body.deviceId,
    body.pushToken ?? "",
    body.bundleId ?? "",
    body.apsEnvironment ?? "",
    body.appVersion ?? "",
    body.label,
    body.platform,
    body.iosMajorVersion,
    body.androidApiLevel,
    body.preferences.notificationsEnabled,
    body.preferences.liveActivitiesEnabled,
    body.preferences.notifyOnApproval,
    body.preferences.notifyOnInput,
    body.preferences.notifyOnCompletion,
    body.preferences.notifyOnFailure,
    // Travelling to another time zone registers again, the next time the app comes to the front.
    JSON.stringify(body.preferences.quietHours),
    body.onlyServer,
  ].join("|");
}

/**
 * What an environment holds once it took this registration. A server from before quiet hours drops
 * them, so its entry no longer matches once it updated. While its config has not loaded, either
 * entry counts as held.
 */
function heldSignatures(environmentId: EnvironmentId, signature: string) {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  const withHours = `${signature}|quiet-hours`;
  if (config === undefined) return { taken: signature, accepts: [signature, withHours] };
  const taken = config.environment.capabilities.quietHours === true ? withHours : signature;
  return { taken, accepts: [taken] };
}

const loadRegistrationRecord = Effect.gen(function* () {
  const storage = yield* MobileStorage.MobileStorage;
  return yield* storage.loadAgentAwarenessRegistrationRecord.pipe(
    Effect.mapError(
      (cause) => new AgentAwarenessOperationError({ operation: "load-registration-record", cause }),
    ),
    Effect.orElseSucceed(() => null),
  );
});

/** Reads, changes and writes the registration record while no other change runs. */
const updateRegistrationRecord = (
  update: (
    current: MobileStorage.AgentAwarenessRegistrationRecord | null,
  ) => MobileStorage.AgentAwarenessRegistrationRecord | null,
) =>
  registrationRecordLock
    .withPermit(
      Effect.gen(function* () {
        const current = yield* loadRegistrationRecord;
        const next = update(current);
        if (next === null || next === current) return;
        const storage = yield* MobileStorage.MobileStorage;
        yield* storage.saveAgentAwarenessRegistrationRecord(next);
      }),
    )
    .pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logRegistrationError("persist registration record failed", error);
        }),
      ),
    );

function sameRegistrationRecord(
  left: MobileStorage.AgentAwarenessRegistrationRecord,
  right: MobileStorage.AgentAwarenessRegistrationRecord | null,
): boolean {
  if (right === null) return false;
  const leftEntries = Object.entries(left.environments);
  return (
    left.pushToStartToken === right.pushToStartToken &&
    leftEntries.length === Object.keys(right.environments).length &&
    leftEntries.every(([id, signature]) => right.environments[id] === signature)
  );
}

/**
 * Registers with every switched-on environment the same way; each server's own setting decides
 * whether its pushes set the app icon count and drive the Live Activity.
 */
const registerDeviceWithEnvironments = Effect.fn(
  "remoteRegistration.registerDeviceWithEnvironments",
)(function* (
  body: AgentAwarenessDeviceRegistrationInput,
  expectedGeneration: number,
): Effect.fn.Return<void, AgentAwarenessRegistrationError, AgentAwarenessRegistrationServices> {
  if (expectedGeneration !== deviceRegistrationGeneration) {
    return;
  }
  const transport = environmentTransport;
  if (!transport) {
    setRegistrationStatus("unknown");
    return;
  }
  const persisted = yield* loadRegistrationRecord;
  if (expectedGeneration !== deviceRegistrationGeneration) {
    // The paired environment set changed while the record loaded.
    return;
  }
  const now = yield* Clock.currentTimeMillis;
  const needsAndroidReplay =
    body.platform === "android" &&
    (androidDeviceReplayedAt === null ||
      now - androidDeviceReplayedAt >= ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS);
  const signature = registrationSignature(body);
  // What each environment holds; an empty signature is a registration to send again.
  const held = persisted?.environments ?? {};
  const environments: Record<string, string> = {};
  let sent = false;
  let unconfigured = false;
  let lastError: AgentAwarenessOperationError | null = null;
  for (const environmentId of transport.environmentIds) {
    const { taken, accepts } = heldSignatures(environmentId, signature);
    const before = held[environmentId];
    if (!needsAndroidReplay && before !== undefined && accepts.includes(before)) {
      environments[environmentId] = before;
      continue;
    }
    if (expectedGeneration !== deviceRegistrationGeneration) return;
    sent = true;
    const outcome = yield* Effect.result(
      Effect.tryPromise({
        try: () => transport.registerDevice(environmentId, body),
        catch: (cause) =>
          new AgentAwarenessOperationError({
            operation: "register-device-with-environment",
            cause,
          }),
      }),
    );
    if (outcome._tag === "Failure") {
      lastError = outcome.failure;
      // Whatever it held, it still holds while it does not answer. A changed registration it
      // may have taken before the answer was lost is sent again.
      if (before !== undefined) {
        environments[environmentId] = accepts.includes(before) ? before : "";
      }
      continue;
    }
    // It holds the registration, and is asked again until it can deliver.
    unconfigured ||= !outcome.success.deliveryConfigured;
    environments[environmentId] = outcome.success.deliveryConfigured ? taken : "";
  }
  const next: MobileStorage.AgentAwarenessRegistrationRecord = {
    environments,
    ...(persisted?.pushToStartToken === undefined
      ? {}
      : { pushToStartToken: persisted.pushToStartToken }),
  };
  if (sent || !sameRegistrationRecord(next, persisted)) {
    // A forget meanwhile changed the record; the registration it starts writes its own.
    yield* updateRegistrationRecord((current) =>
      expectedGeneration === deviceRegistrationGeneration ? next : current,
    );
  }
  if (expectedGeneration !== deviceRegistrationGeneration) {
    return;
  }
  if (!Object.values(environments).some((entry) => entry !== "")) {
    if (unconfigured) {
      setRegistrationStatus("failed");
      return yield* new AgentAwarenessDeliveryUnavailableError({});
    }
    // Callers keep a registration servers accepted before.
    if (lastError !== null) return yield* lastError;
    return;
  }
  if (body.platform === "android" && sent) {
    androidDeviceReplayedAt = yield* Clock.currentTimeMillis;
  }
  setRegistrationStatus("registered", Boolean(body.pushToken));
});

function environmentPublishesAgentActivity(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .agentActivityPublishing !== false
  );
}

export function armAgentAwarenessLiveActivityForLocalWork(input: {
  readonly environmentId: EnvironmentId;
  readonly threadTitle: string;
  readonly projectTitle: string;
}): void {
  if (!canRegisterRemoteLiveActivities()) {
    return;
  }
  if (!environmentPublishesAgentActivity(input.environmentId)) {
    return;
  }
  void loadPreferences()
    .catch(() => null)
    .then((preferences) => {
      if (preferences?.liveActivitiesEnabled === false) {
        return;
      }
      void armAgentAwarenessLiveActivityForLocalWorkNow(input);
    });
}

async function armAgentAwarenessLiveActivityForLocalWorkNow(input: {
  readonly threadTitle: string;
  readonly projectTitle: string;
}): Promise<void> {
  try {
    const m = await getMessages();
    if (getAgentLiveActivities().length > 0) {
      return;
    }
    const nowIso = new Date(Date.now()).toISOString();
    const props = {
      text: agentActivityText(1, m),
      title: "T3 Code",
      subtitle: m(msg("Agent work in progress")),
      activeCount: 1,
      updatedAt: nowIso,
      activities: [
        {
          environmentId: "",
          threadId: "",
          projectTitle: input.projectTitle,
          threadTitle: input.threadTitle,
          modelTitle: "",
          phase: "starting",
          status: m(msg({ context: "agent status" })`Connecting`),
          updatedAt: nowIso,
          deepLink: "/",
        },
      ],
    } satisfies AgentActivityProps;
    publishWidget({ kind: "snapshot", aggregate: props });
    const activity = startAgentLiveActivity(props, liveActivityStaleDate());
    if (!activity) return;
    runRegistrationInBackground(
      retryUnlessTaken(registerLiveActivityPushToken({ activity })),
      "live activity arming after local task start failed",
    );
  } catch (error) {
    logRegistrationError("live activity arming failed", error);
  }
}

/** Whether a server sets the app icon count: unknown while its config has not loaded. */
function setsCount(environmentId: EnvironmentId): boolean | "unknown" {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (config === undefined) return "unknown";
  return config.environment.capabilities.appIconBadge !== "none";
}

/** The servers known to set the count first: the snapshot's count is the icon's. */
function snapshotOrder(environmentIds: readonly EnvironmentId[]): readonly EnvironmentId[] {
  const withSetting = (setting: boolean | "unknown") =>
    environmentIds.filter((environmentId) => setsCount(environmentId) === setting);
  return [...withSetting(true), ...withSetting("unknown"), ...withSetting(false)];
}

const readAgentActivitySnapshot: () => Effect.Effect<AgentAwarenessSnapshot | null> = Effect.fn(
  "remoteRegistration.readAgentActivitySnapshot",
)(
  function* () {
    const transport = environmentTransport;
    if (!transport) return null;
    let lastError: AgentAwarenessOperationError | null = null;
    for (const environmentId of snapshotOrder(transport.environmentIds)) {
      const outcome = yield* Effect.result(
        Effect.tryPromise({
          try: () => transport.getSnapshot(environmentId),
          catch: (cause) =>
            new AgentAwarenessOperationError({
              operation: "read-agent-awareness-snapshot",
              cause,
            }),
        }),
      );
      if (outcome._tag === "Success") return outcome.success;
      lastError = outcome.failure;
    }
    return yield* (
      lastError ??
      new AgentAwarenessOperationError({
        operation: "read-agent-awareness-snapshot",
        cause: new Error("No paired environment is available."),
      })
    );
  },
  Effect.catch((error) =>
    Effect.sync(() => {
      logRegistrationError("agent activity snapshot read failed", error);
      return null;
    }),
  ),
);

/**
 * The switched-on environments, whose threads the app icon counts while the app runs: null until
 * the paired environments are known after a launch, empty once none is paired.
 */
export function agentAwarenessEnvironmentIds(): readonly EnvironmentId[] | null {
  if (environmentTransport !== null) return environmentTransport.environmentIds;
  return pairedEnvironmentsRemoved ? [] : null;
}

/**
 * Registers the Live Activity's token with every environment. It counts as registered once a
 * server that drives the card took it; one set to leave the count to another never does.
 */
const registerLiveActivityWithEnvironments = Effect.fn(
  "remoteRegistration.registerLiveActivityWithEnvironments",
)(function* (
  body: AgentAwarenessLiveActivityRegistrationInput,
): Effect.fn.Return<boolean, AgentAwarenessOperationError> {
  const transport = environmentTransport;
  if (!transport) return false;
  let delivering = false;
  let lastError: AgentAwarenessOperationError | null = null;
  for (const environmentId of transport.environmentIds) {
    const outcome = yield* Effect.result(
      Effect.tryPromise({
        try: () => transport.registerLiveActivity(environmentId, body),
        catch: (cause) =>
          new AgentAwarenessOperationError({
            operation: "register-live-activity-with-environment",
            cause,
          }),
      }),
    );
    if (outcome._tag === "Failure") lastError = outcome.failure;
    else delivering ||= outcome.success.deliveryConfigured && setsCount(environmentId) !== false;
  }
  if (!delivering && lastError !== null) return yield* lastError;
  return delivering;
});

function logRegistrationError(context: string, error: unknown): void {
  if (!__DEV__) {
    return;
  }
  console.warn(`[agent-awareness] ${context}`, {
    message: error instanceof Error ? error.message : String(error),
    traceId: findErrorTraceId(error),
    error,
  });
}

function runRegistrationInBackground<E>(
  operation: Effect.Effect<unknown, E, AgentAwarenessRegistrationServices>,
  context: string,
): void {
  void (async () => {
    const result = await settleAsyncResult(() => runtime.runPromiseExit(operation));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      logRegistrationError(context, squashAtomCommandFailure(result));
    }
  })();
}

function mergeDeviceRegistrationInput(
  current: DeviceRegistrationInput,
  next: DeviceRegistrationInput,
): DeviceRegistrationInput {
  const observedPushToken = next.observedPushToken ?? current.observedPushToken;
  return observedPushToken ? { observedPushToken } : {};
}

function registrationAddsInformation(
  current: DeviceRegistrationInput,
  next: DeviceRegistrationInput,
): boolean {
  return (
    next.observedPushToken !== undefined && next.observedPushToken !== current.observedPushToken
  );
}

function startPendingDeviceRegistration(): void {
  if (activeDeviceRegistration || !pendingDeviceRegistration) {
    return;
  }

  const next = pendingDeviceRegistration;
  pendingDeviceRegistration = null;
  const generation = deviceRegistrationGeneration;
  if (registrationStatus !== "registered") {
    setRegistrationStatus("pending");
  }
  const registration = {
    input: next.input,
    operation: Promise.resolve(),
  };
  activeDeviceRegistration = registration;
  registration.operation = (async () => {
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(registerDevice(next.input, generation)),
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      // Refresh failures leave the server's accepted registration intact; preserve registered status.
      // A paired-environment change meanwhile owns the status, so an obsolete run leaves it alone.
      if (generation === deviceRegistrationGeneration && registrationStatus !== "registered") {
        setRegistrationStatus("failed");
      }
      logRegistrationError(next.context, squashAtomCommandFailure(result));
    }
    if (activeDeviceRegistration === registration) {
      activeDeviceRegistration = null;
    }
    startPendingDeviceRegistration();
  })();
}

/**
 * Queues a registration pass. One that adds nothing to the pass under way is dropped, unless
 * `followUp`: a server that connected meanwhile may have been asked before it answered.
 */
function enqueueDeviceRegistration(
  input: DeviceRegistrationInput,
  context: string,
  followUp = false,
): void {
  if (
    activeDeviceRegistration &&
    !followUp &&
    !registrationAddsInformation(activeDeviceRegistration.input, input)
  ) {
    return;
  }

  pendingDeviceRegistration = pendingDeviceRegistration
    ? {
        input: mergeDeviceRegistrationInput(pendingDeviceRegistration.input, input),
        context,
      }
    : { input, context };
  startPendingDeviceRegistration();
}

const registerDevice = Effect.fn("remoteRegistration.registerDevice")(function* (
  input: DeviceRegistrationInput,
  expectedGeneration: number,
): Effect.fn.Return<void, AgentAwarenessRegistrationError, AgentAwarenessRegistrationServices> {
  if (!canRegisterPushNotifications()) {
    return;
  }
  if (!environmentTransport) {
    setRegistrationStatus("unknown");
    return;
  }

  const storage = yield* MobileStorage.MobileStorage;
  const preferencesStore = yield* MobilePreferencesStore;
  const [deviceId, storedPreferences] = yield* Effect.all([
    storage.loadOrCreateAgentAwarenessDeviceId.pipe(
      Effect.mapError(
        (cause) =>
          new AgentAwarenessOperationError({
            operation: "load-device-registration-identifier",
            cause,
          }),
      ),
    ),
    preferencesStore.load.pipe(
      Effect.mapError(
        (cause) =>
          new AgentAwarenessOperationError({
            operation: "load-device-registration-preferences",
            cause,
          }),
      ),
    ),
  ]);
  const preferences = mergeAgentAwarenessRegistrationPreferences(
    storedPreferences,
    registrationPreferencesOverride,
  );
  if (expectedGeneration !== deviceRegistrationGeneration) return;
  const transport = environmentTransport;
  if (Platform.OS === "android" && transport) {
    configureAndroidAgentNotifications(
      deviceId,
      transportIdentity(transport),
      preferences.liveActivitiesEnabled !== false,
    );
  }
  const pushTokenRegistration = yield* nativePushTokenRegistration(input.observedPushToken);
  const bundleId =
    Platform.OS === "android"
      ? Constants.expoConfig?.android?.package?.trim()
      : Constants.expoConfig?.ios?.bundleIdentifier?.trim();
  yield* registerDeviceWithEnvironments(
    makeAgentAwarenessDeviceRegistrationInput({
      deviceId,
      label:
        Constants.deviceName?.trim() ||
        // oxlint-disable-next-line t3code/no-untranslated-copy -- device label stored on the relay and shown to every client
        (Platform.OS === "android" ? "Android device" : "iOS device"),
      ...(Platform.OS === "android"
        ? {
            platform: "android" as const,
            androidApiLevel: Number(Platform.Version),
            notificationPermissionGranted: pushTokenRegistration.notificationPermissionGranted,
          }
        : { platform: "ios" as const, iosMajorVersion: iosMajorVersion() }),
      appVersion: Constants.expoConfig?.version,
      ...(bundleId ? { bundleId } : {}),
      ...(Platform.OS === "ios"
        ? {
            apsEnvironment: resolveApsEnvironment(
              Constants.expoConfig?.extra?.apnsEnvironment,
              Constants.expoConfig?.extra?.appVariant,
            ),
          }
        : {}),
      ...(pushTokenRegistration.pushToken ? { pushToken: pushTokenRegistration.pushToken } : {}),
      notificationsEnabled: pushTokenRegistration.notificationsEnabled,
      onlyServer: transport?.environmentIds.length === 1,
      preferences,
    }),
    expectedGeneration,
  );
}, registrationPassLock.withPermit);

function ensurePushTokenListener(): void {
  if (pushTokenSubscription || !canRegisterPushNotifications()) {
    return;
  }

  pushTokenSubscription = Notifications.addPushTokenListener((token) => {
    if (
      token.type === Platform.OS &&
      typeof token.data === "string" &&
      token.data.trim().length > 0
    ) {
      enqueueDeviceRegistration(
        { observedPushToken: token.data.trim() },
        "native push token rotation registration failed",
      );
    }
  });
}

function ensureAppStateListener(): void {
  if (appStateSubscription || !canRegisterPushNotifications()) {
    return;
  }

  appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") {
      return;
    }
    enqueueDeviceRegistration({}, "device registration after app foreground failed");
    runRegistrationInBackground(
      refreshActiveLiveActivityRemoteRegistration(),
      "active live activity reconciliation after app foreground failed",
    );
  });
}

function publishWidget(source: AgentActivityWidgetSource): void {
  if (!canRegisterRemoteLiveActivities()) {
    return;
  }
  publishAgentActivityWidget(source).catch((error: unknown) => {
    logRegistrationError("agent activity widget publish failed", error);
  });
}

/**
 * Registers with environments that have not taken the registration yet, such as one that was
 * asleep when the phone last registered. Those that took it are skipped without a request.
 */
export function retryAgentAwarenessRegistration(): void {
  if (environmentTransport) {
    enqueueDeviceRegistration({}, "device registration after environment connection failed", true);
  }
}

export function refreshAgentAwarenessRegistration(): Effect.Effect<
  void,
  never,
  AgentAwarenessRegistrationServices
> {
  return Effect.suspend(() => {
    const generation = deviceRegistrationGeneration;
    return registerDevice({}, generation).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (generation === deviceRegistrationGeneration && registrationStatus !== "registered") {
            setRegistrationStatus("failed");
          }
          logRegistrationError("device registration refresh failed", error);
        }),
      ),
    );
  });
}

export function updateAgentAwarenessRegistrationPreferences(
  preferencesOverride: Partial<Preferences>,
): Effect.Effect<void, AgentAwarenessRegistrationError, AgentAwarenessRegistrationServices> {
  return Effect.suspend(() => {
    registrationPreferencesOverride = {
      ...registrationPreferencesOverride,
      ...preferencesOverride,
    };
    const generation = deviceRegistrationGeneration;
    return registerDevice({}, generation).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (generation === deviceRegistrationGeneration && registrationStatus !== "registered") {
            setRegistrationStatus("failed");
          }
          logRegistrationError("device preference registration refresh failed", error);
        }),
      ),
    );
  });
}

export function __resetAgentAwarenessRemoteRegistrationForTest(): void {
  environmentTransport = null;
  pushTokenSubscription?.remove();
  pushTokenSubscription = null;
  appStateSubscription?.remove();
  appStateSubscription = null;
  if (activeLiveActivityRegistrationRetry) {
    clearTimeout(activeLiveActivityRegistrationRetry);
    activeLiveActivityRegistrationRetry = null;
  }
  deviceRegistrationGeneration++;
  activeDeviceRegistration = null;
  pendingDeviceRegistration = null;
  registrationPreferencesOverride = {};
  registrationStatus = "unknown";
  registeredWithPushToken = false;
  androidDeviceReplayedAt = null;
  lastNativePushToken = null;
  nativePushTokenRotations = 0;
  registrationStatusListeners.clear();
  registeredActivityPushTokens.clear();
  activityPushTokenLocks.clear();
  widgetSnapshotReads = 0;
}

/**
 * Asks one paired environment to forget this device before the user removes it or switches it
 * off, so that server stops sending notifications and Live Activity updates. The others keep the
 * registration. Best effort and bounded: an unreachable server must not block removal.
 */
export async function unregisterAgentAwarenessDeviceFromEnvironment(
  environmentId: EnvironmentId,
  unregister: (deviceId: string) => Promise<void>,
): Promise<void> {
  const operation = Effect.gen(function* () {
    const storage = yield* MobileStorage.MobileStorage;
    const deviceId = yield* storage.loadAgentAwarenessDeviceId.pipe(
      Effect.mapError(
        (cause) =>
          new AgentAwarenessOperationError({
            operation: "load-device-unregistration-identifier",
            cause,
          }),
      ),
    );
    if (!deviceId) {
      return;
    }
    // A registration still in flight must not reach the server or save its skip record after this
    // request; that record would stop the next registration from reaching the server. Callers then
    // change the registration environments, which starts a fresh registration.
    deviceRegistrationGeneration++;
    yield* updateRegistrationRecord((record) => {
      if (record === null) return null;
      const { [environmentId]: _forgotten, ...environments } = record.environments;
      return { ...record, environments };
    });
    yield* Effect.tryPromise({
      try: () => unregister(deviceId),
      catch: (cause) =>
        new AgentAwarenessOperationError({
          operation: "unregister-device-with-environment",
          cause,
        }),
    });
  }).pipe(Effect.timeout(DEVICE_UNREGISTRATION_TIMEOUT));
  const result = await settleAsyncResult(() => runtime.runPromiseExit(operation));
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    logRegistrationError("device unregistration failed", squashAtomCommandFailure(result));
  }
}

export const registerLiveActivityPushToken = Effect.fn(
  "remoteRegistration.registerLiveActivityPushToken",
)(function* (input: {
  readonly activity: LiveActivity<AgentActivityProps>;
}): Effect.fn.Return<boolean, AgentAwarenessOperationError, AgentAwarenessRegistrationServices> {
  if (!canRegisterRemoteLiveActivities()) {
    return false;
  }

  const lock = observeLiveActivityPushTokens(input.activity);
  return yield* lock.withPermit(
    Effect.gen(function* () {
      const activityPushToken = yield* Effect.tryPromise({
        try: () => input.activity.getPushToken(),
        catch: (cause) =>
          new AgentAwarenessOperationError({
            operation: "read-live-activity-push-token",
            cause,
          }),
      });
      if (!activityPushToken) {
        return false;
      }

      return yield* registerLiveActivityPushTokenValue({ activityPushToken });
    }),
  );
});

// Observe every token replacement: the server otherwise keeps pushing to the old token until APNs rejects it.
function observeLiveActivityPushTokens(
  activity: LiveActivity<AgentActivityProps>,
): Semaphore.Semaphore {
  const activityId = activity.getId();
  const existing = activityPushTokenLocks.get(activityId);
  if (existing) return existing;
  const lock = Semaphore.makeUnsafe(1);
  activityPushTokenLocks.set(activityId, lock);
  activity.addPushTokenListener((event) => {
    if (!event.pushToken) return;
    runRegistrationInBackground(
      retryUnlessTaken(
        lock.withPermit(registerLiveActivityPushTokenValue({ activityPushToken: event.pushToken })),
      ),
      "live activity token listener registration failed",
    );
  });
  return lock;
}

const registerLiveActivityPushTokenValue = Effect.fn(
  "remoteRegistration.registerLiveActivityPushTokenValue",
)(function* (input: {
  readonly activityPushToken: string;
}): Effect.fn.Return<boolean, AgentAwarenessOperationError, AgentAwarenessRegistrationServices> {
  const acceptedAt = registeredActivityPushTokens.get(input.activityPushToken);
  if (
    acceptedAt !== undefined &&
    (yield* Clock.currentTimeMillis) - acceptedAt < ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS
  ) {
    return true;
  }
  const storage = yield* MobileStorage.MobileStorage;
  const deviceId = yield* storage.loadOrCreateAgentAwarenessDeviceId.pipe(
    Effect.mapError(
      (cause) =>
        new AgentAwarenessOperationError({
          operation: "load-live-activity-registration-identifier",
          cause,
        }),
    ),
  );
  const registered = yield* registerLiveActivityWithEnvironments({
    deviceId,
    activityPushToken: input.activityPushToken,
  });
  if (registered) {
    registeredActivityPushTokens.set(input.activityPushToken, yield* Clock.currentTimeMillis);
  }
  return registered;
});

// Binaries built before the native dismissEnded method throw here.
function dismissEndedLocalLiveActivities(): void {
  try {
    dismissEndedAgentLiveActivities();
  } catch (error) {
    logRegistrationError("ended live activity cleanup failed", error);
  }
}

function endLocalLiveActivities(context: string): void {
  if (!canRegisterRemoteLiveActivities()) {
    return;
  }
  dismissEndedLocalLiveActivities();
  try {
    for (const activity of getAgentLiveActivities()) {
      activity.end("immediate").catch((error: unknown) => {
        logRegistrationError(context, error);
      });
    }
  } catch (error) {
    logRegistrationError(context, error);
  }
}

/** Asks again later when no server that drives the card took its token. */
function retryUnlessTaken<E, R>(registration: Effect.Effect<boolean, E, R>) {
  return registration.pipe(
    Effect.tap((registered) =>
      Effect.sync(() => {
        if (!registered) scheduleActiveLiveActivityRegistrationRetry();
      }),
    ),
    Effect.tapError(() => Effect.sync(scheduleActiveLiveActivityRegistrationRetry)),
  );
}

function scheduleActiveLiveActivityRegistrationRetry(): void {
  if (activeLiveActivityRegistrationRetry || !environmentTransport) {
    return;
  }
  // Every switched-on server leaves the count to another, so none would ever take the token.
  if (
    environmentTransport.environmentIds.every((environmentId) => setsCount(environmentId) === false)
  ) {
    return;
  }

  activeLiveActivityRegistrationRetry = setTimeout(() => {
    activeLiveActivityRegistrationRetry = null;
    runRegistrationInBackground(
      refreshActiveLiveActivityRemoteRegistration(),
      "active live activity token retry failed",
    );
  }, REMOTE_ACTIVITY_REGISTRATION_RETRY_MS);
}

export const refreshActiveLiveActivityRemoteRegistration = Effect.fn(
  "remoteRegistration.refreshActiveLiveActivityRemoteRegistration",
)(function* (): Effect.fn.Return<void, never, AgentAwarenessRegistrationServices> {
  if (!canRegisterRemoteLiveActivities() || !environmentTransport) {
    return;
  }

  dismissEndedLocalLiveActivities();
  let activities = yield* Effect.try({
    try: () => getAgentLiveActivities(),
    catch: (cause) =>
      new AgentAwarenessOperationError({
        operation: "list-active-live-activities",
        cause,
      }),
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logRegistrationError("active live activity lookup failed", error);
        return [] as ReadonlyArray<LiveActivity<AgentActivityProps>>;
      }),
    ),
  );

  // The paired server tracks exactly one card per device; if concurrent arming ever
  // produced extras, end them so only one keeps receiving updates.
  if (activities.length > 1) {
    for (const extra of activities.slice(1)) {
      extra.end("immediate").catch((error: unknown) => {
        logRegistrationError("duplicate live activity cleanup failed", error);
      });
    }
    activities = activities.slice(0, 1);
  }

  // The home-screen widget gets no ActivityKit pushes, so reconcile it on reconnect and foreground.
  // A null aggregate is authoritative idle state; a failed read publishes nothing and keeps the
  // last useful snapshot. Refreshes overlap, and only the newest read for the current environment
  // set may repaint or prime, so a slow older response never brings old rows back.
  const generation = deviceRegistrationGeneration;
  const read = ++widgetSnapshotReads;
  const isNewestRead = () =>
    deviceRegistrationGeneration === generation && read === widgetSnapshotReads;
  const snapshot = yield* readAgentActivitySnapshot();
  if (!isNewestRead()) {
    return;
  }
  if (snapshot) {
    publishWidget({ kind: "snapshot", aggregate: snapshot.aggregate });
  }

  // Activities start only here in the foreground, where the update token registers at once; the
  // server never push-to-starts one because background wakes proved too unreliable. Asking the
  // server for the aggregate first keeps an idle open from creating an empty lock-screen card.
  if (activities.length === 0) {
    const preferencesStore = yield* MobilePreferencesStore;
    const preferences = yield* preferencesStore.load.pipe(
      Effect.mapError(
        (cause) =>
          new AgentAwarenessOperationError({
            operation: "load-live-activity-prime-preferences",
            cause,
          }),
      ),
      Effect.orElseSucceed(() => null),
    );
    const m = yield* Effect.promise(() => getMessages());
    if (!isNewestRead()) {
      return;
    }
    // The toggle defaults to on: an unset preference (fresh install) must
    // prime, so only an explicit false blocks it.
    if (preferences?.liveActivitiesEnabled !== false) {
      // The snapshot and preference reads yield; an arm-on-send may have
      // created the card in the meantime. Re-check so two cards are never started.
      const armedMeanwhile = yield* Effect.try({
        try: () => getAgentLiveActivities(),
        catch: () => [] as ReadonlyArray<LiveActivity<AgentActivityProps>>,
      }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<LiveActivity<AgentActivityProps>>));
      if (armedMeanwhile.length > 0) {
        activities = [...armedMeanwhile];
      } else if (snapshot?.aggregate && snapshot.aggregate.activeCount > 0) {
        const aggregate = snapshot.aggregate;
        const primed = yield* Effect.try({
          try: () =>
            startAgentLiveActivity(
              {
                text: agentActivityText(
                  Math.max(
                    aggregate.activeCount,
                    aggregate.activities.length,
                    aggregate.attentionCount ?? 0,
                  ),
                  m,
                ),
                title: aggregate.title,
                subtitle: aggregate.subtitle,
                activeCount: aggregate.activeCount,
                ...(aggregate.attentionCount === undefined
                  ? {}
                  : { attentionCount: aggregate.attentionCount }),
                updatedAt: aggregate.updatedAt,
                activities: aggregate.activities,
              },
              liveActivityStaleDate(),
            ),
          catch: (cause) =>
            new AgentAwarenessOperationError({
              operation: "prime-live-activity",
              cause,
            }),
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              logRegistrationError("live activity priming failed", error);
              return null;
            }),
          ),
        );
        if (primed) {
          activities = [primed];
        }
      }
    }
  }

  const registrationResults = yield* Effect.forEach(activities, (activity) =>
    registerLiveActivityPushToken({ activity }).pipe(
      Effect.map((registered) => !registered),
      Effect.catch((error) =>
        Effect.sync(() => {
          logRegistrationError("active live activity token registration failed", error);
          return true;
        }),
      ),
    ),
  );

  if (registrationResults.some(Boolean)) {
    scheduleActiveLiveActivityRegistrationRetry();
  }
});
