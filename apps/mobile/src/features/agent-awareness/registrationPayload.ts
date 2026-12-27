import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import type { AgentAwarenessDeviceRegistrationInput } from "@t3tools/contracts/agentAwareness";
import { machineTimeZone } from "@t3tools/shared/quietHours";
import type { Preferences } from "../../persistence/mobile-preferences";
import { supportsAgentAwarenessPush } from "./capabilities";

// Local Xcode builds can be development-signed with a production variant, so prefer the APNs
// environment app.config captured; the variant fallback covers older updates.
export function resolveApsEnvironment(
  configuredEnvironment: unknown,
  appVariant: unknown,
): "sandbox" | "production" {
  if (configuredEnvironment === "sandbox" || configuredEnvironment === "production") {
    return configuredEnvironment;
  }
  return appVariant === "development" ? "sandbox" : "production";
}

export function makeAgentAwarenessDeviceRegistrationInput(
  input: {
    readonly deviceId: string;
    readonly label: string;
    readonly appVersion?: string;
    readonly bundleId?: string;
    readonly apsEnvironment?: "sandbox" | "production";
    readonly pushToken?: string;
    readonly pushToStartToken?: string;
    readonly notificationsEnabled: boolean;
    readonly onlyServer: boolean;
    readonly preferences: Preferences;
  } & (
    | { readonly platform?: "ios"; readonly iosMajorVersion: number }
    | {
        readonly platform: "android";
        readonly androidApiLevel: number;
        readonly notificationPermissionGranted: boolean;
      }
  ),
): AgentAwarenessDeviceRegistrationInput {
  const pushAvailable = supportsAgentAwarenessPush();
  const liveActivitiesEnabled =
    pushAvailable &&
    input.preferences.liveActivitiesEnabled !== false &&
    (input.platform !== "android" ||
      (input.notificationPermissionGranted && Boolean(input.pushToken)));
  return {
    deviceId: input.deviceId,
    label: input.label,
    platform: input.platform ?? "ios",
    ...(input.platform === "android"
      ? { androidApiLevel: input.androidApiLevel }
      : { iosMajorVersion: input.iosMajorVersion }),
    appVersion: input.appVersion,
    ...(input.bundleId ? { bundleId: input.bundleId } : {}),
    ...(input.apsEnvironment ? { apsEnvironment: input.apsEnvironment } : {}),
    ...(input.pushToken ? { pushToken: input.pushToken } : {}),
    ...(input.pushToStartToken ? { pushToStartToken: input.pushToStartToken } : {}),
    onlyServer: input.onlyServer,
    preferences: {
      liveActivitiesEnabled,
      notificationsEnabled: pushAvailable && input.notificationsEnabled,
      ...resolveThreadAlertKinds(input.preferences.notificationsOnlyWhenNeeded === true),
      quietHours: {
        enabled: input.preferences.quietHours !== false,
        timeZone: machineTimeZone(),
      },
    },
  };
}
