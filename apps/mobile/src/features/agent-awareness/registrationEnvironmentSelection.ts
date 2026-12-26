import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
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
