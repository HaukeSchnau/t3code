import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type StorageCleanupReport,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { untimedFetchInit } from "../outboundHttp.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { serverClient } from "./runningServer.ts";

class StorageCleanupCliError extends Schema.TaggedError<StorageCleanupCliError>()(
  "StorageCleanupCliError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

/** One line per removed, kept or failed item, grouped in that order. */
function formatStorageCleanupReport(
  report: StorageCleanupReport,
  options: { readonly json: boolean },
): string {
  if (options.json) return JSON.stringify(report, null, 2);
  const verbs = report.dryRun
    ? { removed: "would remove", kept: "would keep", failed: "failed" }
    : { removed: "removed", kept: "kept", failed: "failed" };
  const lines = (["removed", "failed", "kept"] as const).flatMap((outcome) =>
    report.entries
      .filter((entry) => entry.outcome === outcome)
      .map((entry) => {
        const what = entry.path ?? entry.kind;
        const thread = entry.threadTitle === null ? "" : ` (${entry.threadTitle})`;
        return `${verbs[outcome]}  ${what}${thread}: ${entry.reason}`;
      }),
  );
  const { removed, kept, failed } = report.counts;
  const summary = report.dryRun
    ? `Preview: ${removed} would be removed, ${kept} kept, ${failed} failed. Nothing was changed.`
    : `${removed} removed, ${kept} kept, ${failed} failed.`;
  const omitted =
    report.omittedCount > 0 ? [`${report.omittedCount} more results are not listed.`] : [];
  return [...lines, ...omitted, summary].join("\n");
}

const cleanupCommand = Command.make("cleanup", {
  ...authLocationFlags,
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("List what cleanup would remove and keep, without changing anything."),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit JSON instead of human-readable output."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Run storage cleanup in the running server under its cleanup settings, and list the results.",
  ),
  Command.withHandler(
    Effect.fn("cli.storage.cleanup")(
      function* (flags) {
        const logLevel = yield* GlobalFlag.LogLevel;
        const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
        const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
        if (Option.isNone(running))
          return yield* new StorageCleanupCliError({
            detail: "No running T3 Code server answered. Cleanup runs inside the server.",
          });
        const origin = running.value.origin;
        const report = yield* serverClient(origin, [
          flags.dryRun ? AuthOrchestrationReadScope : AuthSettingsWriteScope,
        ]).pipe(
          Effect.flatMap((client) =>
            client.server
              .storageCleanup({ headers: {}, payload: { dryRun: flags.dryRun } })
              .pipe(Effect.provideService(FetchHttpClient.RequestInit, untimedFetchInit())),
          ),
          Effect.scoped,
          Effect.mapError(
            (cause) =>
              new StorageCleanupCliError({
                detail: `The T3 Code server at ${origin} failed: ${cause.message}`,
                cause,
              }),
          ),
          Effect.provide(
            EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config))),
          ),
        );
        yield* Console.log(formatStorageCleanupReport(report, { json: flags.json }));
      },
      Effect.provideService(References.LogToStderr, true),
    ),
  ),
);

export const storageCommand = Command.make("storage").pipe(
  Command.withDescription("Inspect and free the server's storage."),
  Command.withSubcommands([cleanupCommand]),
);
