import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  EnvironmentHttpApi,
  EnvironmentHttpBadRequestError,
  requiredScopesForServerSettingsPatch,
  type ServerReleaseLease,
  type ServerReleaseLeaseRequest,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import {
  applyStoredSettings,
  patchStoredSettings,
  readSettingsSnapshot,
} from "../settingsAccess.ts";
import * as LocalPlacement from "../placement/LocalPlacement.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import { getRunningToolCalls, getServerIdleStatus } from "./IdleStatus.ts";
import * as ReleaseLease from "./ReleaseLease.ts";
import * as StorageCleanup from "../storageCleanup.ts";

/**
 * The updater's check before a release restart (patches/release-lease.md). The lease closes the
 * server's gates before the check reads its work, so whatever starts after the check waits for
 * the restart. A release that waited past its time restarts once no tool call runs; otherwise only
 * an idle server takes the lease.
 */
const releaseLease = Effect.fn("environment.server.releaseLease.acquire")(function* (
  request: ServerReleaseLeaseRequest,
) {
  const lease = yield* ReleaseLease.ReleaseLease;
  const forced = yield* lease.forced(request.waitingSince);
  const granted = yield* lease.grant(request.leaseId);
  // Waits until launches placement already admitted have recorded their runs.
  yield* (yield* LocalPlacement.LocalPlacement).drain;
  let status = yield* getServerIdleStatus({ askingIsIdle: true });
  // A turn that waits on its user's answer may still run a tool beside the question.
  if (
    !forced &&
    status.idle &&
    status.pendingUserInputCount > 0 &&
    (yield* getRunningToolCalls(yield* lease.heldTools, { forced: false })).length > 0
  ) {
    status = yield* getServerIdleStatus();
  }
  if (!forced) {
    if (!status.idle) {
      yield* lease.release(granted.leaseId);
      // Turn starts the lease held for this moment go on now rather than at the next poll.
      const outbox = yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2);
      if (Option.isSome(outbox)) yield* outbox.value.notifyAvailable(4);
    }
    return {
      ready: status.idle,
      forced,
      ...(status.idle
        ? {
            leaseId: granted.leaseId,
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(granted.expiresAt)),
          }
        : {}),
      status,
      runningTools: [],
    } satisfies ServerReleaseLease;
  }
  const runningTools = yield* getRunningToolCalls(yield* lease.heldTools, { forced: true });
  return {
    ready: runningTools.length === 0,
    forced,
    leaseId: granted.leaseId,
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(granted.expiresAt)),
    status,
    runningTools,
  } satisfies ServerReleaseLease;
});

// Clients get the error's own message; its cause can hold payload fragments or provider
// diagnostics, so only the server log sees it.
const rejected = (error: Error) =>
  Effect.logWarning("settings request rejected", { cause: error }).pipe(
    Effect.andThen(Effect.fail(new EnvironmentHttpBadRequestError({ message: error.message }))),
  );

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "server",
  Effect.fnUntraced(function* (handlers) {
    return handlers
      .handle(
        "idleStatus",
        Effect.fn("environment.server.idleStatus")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* getServerIdleStatus().pipe(
            Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
          );
        }),
      )
      .handle(
        "drain",
        Effect.fn("environment.server.drain")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthEnvironmentMaintainScope);
          yield* (yield* LocalPlacement.LocalPlacement).drain;
        }),
      )
      .handle(
        "releaseLease",
        Effect.fn("environment.server.releaseLease")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthEnvironmentMaintainScope);
          return yield* releaseLease(args.payload).pipe(
            Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
          );
        }),
      )
      .handle(
        "settings",
        Effect.fn("environment.server.settings")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* readSettingsSnapshot().pipe(
            Effect.catchTags({
              ServerSettingsError: rejected,
            }),
          );
        }),
      )
      .handle(
        "patchSettings",
        Effect.fn("environment.server.patchSettings")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          for (const scope of requiredScopesForServerSettingsPatch(args.payload.patch)) {
            yield* requireEnvironmentScope(scope);
          }
          return yield* patchStoredSettings(args.payload.patch).pipe(
            Effect.catchTags({
              ServerSettingsError: rejected,
            }),
          );
        }),
      )
      .handle(
        "applySettings",
        Effect.fn("environment.server.applySettings")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthSettingsWriteScope);
          yield* requireEnvironmentScope(AuthProvidersManageScope);
          return yield* applyStoredSettings(args.payload).pipe(
            Effect.catchTags({
              ServerSettingsError: rejected,
              SettingsDocumentError: rejected,
            }),
          );
        }),
      )
      .handle(
        "storageCleanup",
        Effect.fn("environment.server.storageCleanup")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const dryRun = args.payload.dryRun === true;
          // The same scope as the clients' Delete now; a preview only reads.
          yield* requireEnvironmentScope(
            dryRun ? AuthOrchestrationReadScope : AuthSettingsWriteScope,
          );
          const storageCleanup = yield* StorageCleanup.StorageCleanup;
          return yield* (dryRun ? storageCleanup.preview : storageCleanup.runNow).pipe(
            Effect.catchTags({ ServerSettingsError: rejected }),
          );
        }),
      );
  }),
);
