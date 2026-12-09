import type { AgentAwarenessRegistrationResult, EnvironmentId } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type * as Cause from "effect/Cause";

export function commandFailure(result: { readonly cause: Cause.Cause<unknown> }): Error {
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error ? failure : new Error(String(failure));
}

/** Switched-on direct environments, in the order registration tries them. */
export function registrationEnvironmentIds(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly isEnabled: boolean;
    readonly isRelayManaged: boolean;
  }>,
): EnvironmentId[] {
  return environments
    .filter((environment) => environment.isEnabled && !environment.isRelayManaged)
    .map((environment) => environment.environmentId)
    .sort();
}

/** Registers with the first environment that can deliver APNs, else the first that accepted. */
export async function runFirstConfiguredRegistration(
  environmentIds: readonly EnvironmentId[],
  operation: (
    environmentId: EnvironmentId,
  ) => Promise<AtomCommandResult<AgentAwarenessRegistrationResult, unknown>>,
): Promise<AgentAwarenessRegistrationResult> {
  let unconfigured: AgentAwarenessRegistrationResult | null = null;
  let lastError: Error | null = null;
  for (const environmentId of environmentIds) {
    const result = await operation(environmentId);
    if (result._tag === "Success") {
      if (result.value.deliveryConfigured) return result.value;
      unconfigured ??= result.value;
      continue;
    }
    lastError = commandFailure(result);
  }
  if (unconfigured) return unconfigured;
  throw lastError ?? new Error("No paired environment is available.");
}

/**
 * The environments the count and the Live Activity come from: the one whose pushes set the app
 * icon count while it is still paired, so the icon never shows another server's number.
 */
export function ownerEnvironmentIds(
  environmentIds: readonly EnvironmentId[],
  owner: EnvironmentId | null,
): readonly EnvironmentId[] {
  return owner !== null && environmentIds.includes(owner) ? [owner] : environmentIds;
}
