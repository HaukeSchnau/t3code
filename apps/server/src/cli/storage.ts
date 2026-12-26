import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type StorageCleanupReport } from "@t3tools/contracts/settings";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { untimedFetch } from "../outboundHttp.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { mayHaveApplied, serverClient } from "./runningServer.ts";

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
    ? `Preview: ${removed} would be removed, ${kept} kept, ${failed} failed. Nothing was removed.`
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
        const untimed = untimedFetch();
        // A fetch provided from outside, such as a test's, stays.
        const fetch = yield* FetchHttpClient.Fetch;
        const report = yield* serverClient(origin, [AuthSettingsWriteScope]).pipe(
          Effect.flatMap((client) =>
            client.server
              .storageCleanup({ headers: {}, payload: { dryRun: flags.dryRun } })
              .pipe(
                Effect.provideService(
                  FetchHttpClient.Fetch,
                  fetch === globalThis.fetch ? untimed.fetch : fetch,
                ),
                Effect.provideService(FetchHttpClient.RequestInit, untimed.init),
              ),
          ),
          Effect.scoped,
          Effect.mapError(
            (cause) =>
              new StorageCleanupCliError({
                detail:
                  !flags.dryRun && mayHaveApplied(cause)
                    ? `The T3 Code server at ${origin} did not reply, so cleanup may have partly run. Check the current state before you retry.`
                    : `The T3 Code server at ${origin} failed: ${cause.message}`,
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
