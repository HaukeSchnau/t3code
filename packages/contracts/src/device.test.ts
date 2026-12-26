import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  DeviceServiceState,
  EasDeviceHostConfig,
  SimlockDeviceHostConfig,
  DeviceBootError,
  DeviceError,
  DeviceHostUnavailableError,
  DeviceOperationError,
  DeviceToolUnavailableError,
} from "./device.ts";
import { secretSettingsFields } from "./settings.ts";

const encodeState = Schema.encodeSync(DeviceServiceState);
const encodeDeviceWireError = Schema.encodeSync(
  Schema.Union([DeviceError, DeviceToolUnavailableError]),
);
const decodeState = Schema.decodeUnknownSync(DeviceServiceState);
// The host summary as clients decoded it before Expo hosts existed.
const decodeOlderState = Schema.decodeUnknownSync(
  Schema.Struct({
    hosts: Schema.Array(
      Schema.Struct({ id: Schema.String, kind: Schema.Literals(["local", "ssh"]) }),
    ),
  }),
);

describe("configured device hosts", () => {
  it("marks the Expo access token as a secret setting", () => {
    expect(secretSettingsFields(EasDeviceHostConfig)).toEqual(["accessToken"]);
    expect(secretSettingsFields(SimlockDeviceHostConfig)).toEqual(["agentToken"]);
  });
});

describe("device state for clients from before Expo hosts", () => {
  const summary = {
    label: "Host",
    platforms: [],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const state = {
    hosts: [
      { ...summary, id: "local", kind: "local" as const },
      { ...summary, id: "eas", kind: "eas" as const },
      { ...summary, id: "pool", kind: "simlock" as const },
    ],
    hostStatus: "ready" as const,
    hostStatuses: {},
    devices: [],
    sessions: [],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  };

  it("sends Expo and Simlock hosts where an older client does not look, and reads them back", () => {
    const wire = encodeState(state);
    expect(decodeOlderState(wire).hosts.map((host) => host.id)).toEqual(["local"]);
    expect(decodeState(wire).hosts).toEqual(state.hosts);
  });
});

describe("device errors sent to clients", () => {
  // Nested causes can carry command output, such as a wake command's or a probe's stderr.
  const cause = () => new Error("Device command failed", { cause: new Error("SECRET STDERR") });
  it.each([
    new DeviceHostUnavailableError({ hostId: "tower", reason: "Could not wake.", cause: cause() }),
    new DeviceBootError({
      hostId: "mac",
      deviceId: "Pixel_10",
      reason: "launch_failed",
      cause: cause(),
    }),
    new DeviceOperationError({ operation: "probe", reason: "command_failed", cause: cause() }),
    new DeviceToolUnavailableError({ reason: "No device.", cause: cause() }),
  ])("keeps nested causes of $_tag off the wire", (error) => {
    const wire = JSON.stringify(encodeDeviceWireError(error));
    expect(wire).toContain("Device command failed");
    expect(wire).not.toContain("SECRET STDERR");
  });
});
