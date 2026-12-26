import { ConnectionOnboarding, PeerFanOut } from "@t3tools/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "./runtime";

const onboardingScheduler = createAtomCommandScheduler();

export const connectPairingUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:connect-pairing-url",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    // The same link used for another machine needs its own expected-machine check.
    key: (input: { readonly pairingUrl: string; readonly expectedEnvironmentId?: EnvironmentId }) =>
      JSON.stringify([input.pairingUrl, input.expectedEnvironmentId ?? null]),
  },
  execute: (input: {
    readonly pairingUrl: string;
    readonly expectedEnvironmentId?: EnvironmentId;
  }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.registerPairing(input)),
    ),
});

export const updateBearerConnection = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:update-bearer",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "serial",
    key: (input: { readonly environmentId: EnvironmentId }) => input.environmentId,
  },
  execute: (input: { readonly environmentId: EnvironmentId; readonly httpBaseUrl: string }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.updateBearer(input)),
    ),
});

export const readOidcSignInOffer = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:read-oidc-sign-in-offer",
  scheduler: onboardingScheduler,
  concurrency: { mode: "singleFlight", key: (host: string) => host },
  execute: (host: string) => ConnectionOnboarding.readOidcSignInOffer(host),
});

export const runPeerFanOut = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:run-peer-fan-out",
  scheduler: onboardingScheduler,
  concurrency: { mode: "singleFlight", key: () => "run-peer-fan-out" },
  execute: (input: Parameters<typeof PeerFanOut.runPeerFanOut<never>>[0]) =>
    PeerFanOut.runPeerFanOut(input),
});

export const runSignInRecovery = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:run-sign-in-recovery",
  scheduler: onboardingScheduler,
  concurrency: { mode: "singleFlight", key: () => "sign-in-recovery" },
  execute: (input: Parameters<typeof PeerFanOut.runSignInRecovery<never>>[0]) =>
    PeerFanOut.runSignInRecovery(input),
});

export const resolvePeerSignIn = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:resolve-peer-sign-in",
  scheduler: onboardingScheduler,
  concurrency: { mode: "parallel" },
  execute: (link: Parameters<typeof PeerFanOut.resolvePeerSignIn>[0]) =>
    PeerFanOut.resolvePeerSignIn(link),
});

export const reachesEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:reaches-environment",
  execute: (input: { readonly host: string; readonly environmentId: EnvironmentId }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.reaches(input)),
    ),
});

export const pairRouteDirectly = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:pair-route-directly",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.DirectPairingInput) => input.routeId,
  },
  execute: (input: ConnectionOnboarding.DirectPairingInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.pairDirectly(input)),
    ),
});
