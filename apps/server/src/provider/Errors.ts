import { missingWorkspaceMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";
import * as Predicate from "effect/Predicate";

export class ProviderInstanceNotFoundError extends Schema.TaggedError<ProviderInstanceNotFoundError>()(
  "ProviderInstanceNotFoundError",
  {
    instanceId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `No provider instance bound to id '${this.instanceId}'`;
  }
}

export { ProviderDriverError } from "@t3tools/provider-core/server/errors";

export class ProviderWorkspaceMissingError extends Schema.TaggedError<ProviderWorkspaceMissingError>()(
  "ProviderWorkspaceMissingError",
  {
    threadId: Schema.String,
    cwd: Schema.String,
  },
) {
  override get message(): string {
    return missingWorkspaceMessage(this.cwd);
  }
}

const ownershipOperation = "verify-session-owner";
const isSetupError = Schema.is(ProviderSetupError);

export const sessionOwnershipError = (instanceId: ProviderInstanceId, cause: unknown) =>
  new ProviderSetupError({
    instanceId,
    operation: ownershipOperation,
    detail: "T3 could not verify the session’s project. Check its owner record and retry.",
    cause,
  });

export const sessionOwnershipUnverified = (error: unknown): boolean =>
  (isSetupError(error) && error.operation === ownershipOperation) ||
  (Predicate.hasProperty(error, "cause") && sessionOwnershipUnverified(error.cause));
