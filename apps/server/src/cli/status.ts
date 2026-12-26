import { AuthEnvironmentMaintainScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  type ServerIdleBusyReason,
  type ServerIdleBusyThread,
  type ServerIdleStatus,
  type ServerReleaseLease,
} from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { getServerIdleStatus } from "../status/IdleStatus.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";

// EX_TEMPFAIL. projects-sdk defers a release only on this exit; any other failure rejects it.
const IDLE_EXIT_NOT_YET = 75;

class StatusLiveServerUnavailableError extends Schema.TaggedError<StatusLiveServerUnavailableError>()(
  "StatusLiveServerUnavailableError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

class StatusOfflineUnavailableError extends Schema.TaggedError<StatusOfflineUnavailableError>()(
  "StatusOfflineUnavailableError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const quietFlag = Flag.Boolean("quiet").pipe(
  Flag.withDescription("Suppress output and use the exit code only."),
  Flag.withDefault(false),
);

const drainFlag = Flag.Boolean("drain").pipe(
  Flag.withDescription(
    "First tell the running server that a release waits for it, so it takes no placed threads.",
  ),
  Flag.withDefault(false),
);

const waitingSinceFlag = Flag.String("waiting-since").pipe(
  Flag.withDescription(
    "With --drain: when the host first put off the waiting release. Past the server's restart time, T3 restarts once no tool call runs.",
  ),
  Flag.withDefault(""),
);

// A forced restart waits this long for running tool calls, then restarts anyway. The deploy's task
// timeout (project.nix) leaves room for it.
const FORCED_TOOL_WAIT_MS = 10 * 60 * 1000;
const FORCED_TOOL_POLL = "2 seconds";

const makeLiveServerClient = (origin: string) =>
  HttpApiClient.make(EnvironmentHttpApi, {
    baseUrl: origin,
  });

const withStatusCliSessionToken = <A, E, R>(
  environmentAuth: EnvironmentAuth.EnvironmentAuth["Service"],
  drain: boolean,
  run: (token: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    environmentAuth.issueSession({
      scopes: drain
        ? [AuthOrchestrationReadScope, AuthEnvironmentMaintainScope]
        : [AuthOrchestrationReadScope],
      label: "t3 status cli",
    }),
    (issued) => run(issued.token),
    (issued) => environmentAuth.revokeSession(issued.sessionId).pipe(Effect.ignore({ log: true })),
  );

const BUSY_REASON_TEXT: Record<ServerIdleBusyReason, string> = {
  "pending-user-input": "waits for an answer to its question",
  "pending-approval": "waits for an approval",
  "live-provider-active-turn": "is running a turn",
  "projected-active-turn": "is running a turn",
  "projected-latest-turn-running": "is running a turn",
  "live-provider-session-busy": "has a busy agent session",
  "projected-session-starting": "is starting its agent",
  "queued-message": "has a queued message",
  "undelivered-transcript-events": "has undelivered events",
  "command-in-progress": "has a command in progress",
  "background-work": "runs background work",
};
// What only the user can end comes first: a deploy prints this as the reason it waits.
const waitsOnUser = (reason: ServerIdleBusyReason) =>
  reason === "pending-user-input" || reason === "pending-approval" ? 0 : 1;

export function formatIdleStatus(
  status: ServerIdleStatus,
  options: { readonly json: boolean },
): string {
  if (options.json) {
    return JSON.stringify(status);
  }
  if (status.idle) {
    return "T3 Code is idle.";
  }
  const byThread = new Map<string, ServerIdleBusyThread>();
  for (const thread of status.busyThreads) {
    const known = byThread.get(thread.threadId);
    if (known === undefined || waitsOnUser(thread.reason) < waitsOnUser(known.reason)) {
      byThread.set(thread.threadId, thread);
    }
  }
  const threads = [...byThread.values()].toSorted(
    (left, right) => waitsOnUser(left.reason) - waitsOnUser(right.reason),
  );
  if (threads.length === 0) return "T3 Code is busy.";
  return [
    `T3 Code is busy with ${threads.length} ${threads.length === 1 ? "thread" : "threads"}:`,
    ...threads.map((thread) => {
      const title = thread.title === undefined ? "" : `"${thread.title.replace(/\s+/g, " ")}" `;
      return `${title}(${thread.threadId}) ${BUSY_REASON_TEXT[thread.reason]}`;
    }),
  ].join("\n");
}

function formatUnknownStatus(input: { readonly reason: string; readonly json: boolean }): string {
  if (input.json) {
    return JSON.stringify({
      idle: false,
      unknown: true,
      reason: input.reason,
    });
  }
  return `T3 Code idle status is unknown: ${input.reason}`;
}

const setExitCode = (code: number) =>
  Effect.sync(() => {
    process.exitCode = code;
  });

function failureMessage(failure: unknown): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "message" in failure &&
    typeof failure.message === "string"
  ) {
    return failure.message;
  }
  return "probe failed";
}

const queryOfflineIdleStatus = Effect.fn("status.queryOfflineIdleStatus")(
  function* (flags: CliAuthLocationFlags) {
    const logLevel = yield* GlobalFlag.LogLevel;
    const config = yield* resolveCliAuthConfig(flags, logLevel);
    return yield* getServerIdleStatus().pipe(
      Effect.provide(
        SqlitePersistence.layerConfigAttached.pipe(
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
        ),
      ),
    );
  },
  Effect.mapError(
    (cause) =>
      new StatusOfflineUnavailableError({
        reason: failureMessage(cause),
      }),
  ),
);

const isMissingRoute = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "DecodeError" &&
  error.reason.response.status === 404;

const formatRunningTools = (tools: ServerReleaseLease["runningTools"]) =>
  tools.map((tool) => {
    const title = tool.title === undefined ? "" : `"${tool.title.replace(/\s+/g, " ")}" `;
    return `${title}(${tool.threadId}) runs ${tool.tool}`;
  });

type LiveIdleAnswer =
  | { readonly _tag: "status"; readonly status: ServerIdleStatus }
  | { readonly _tag: "forced"; readonly lease: ServerReleaseLease; readonly waitedMs: number };

const queryLiveIdleStatus = Effect.fn("status.queryLiveIdleStatus")(function* (
  flags: CliAuthLocationFlags,
  options: { readonly drain: boolean; readonly quiet: boolean; readonly waitingSince: string },
) {
  const { drain } = options;
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel);
  const runtimeState = yield* readPersistedServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) {
    return yield* new StatusLiveServerUnavailableError({
      reason: "no persisted running-server state",
    });
  }

  return yield* Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    return yield* withStatusCliSessionToken(environmentAuth, drain, (token) =>
      Effect.gen(function* () {
        const client = yield* makeLiveServerClient(runtimeState.value.origin);
        const headers = { authorization: `Bearer ${token}` };
        if (drain) {
          // The release lease (patches/release-lease.md). An older running server lacks the
          // route and gets the drain and idle check below.
          const payload = options.waitingSince === "" ? {} : { waitingSince: options.waitingSince };
          const first = yield* client.server.releaseLease({ headers, payload }).pipe(
            Effect.asSome,
            Effect.catchIf(isMissingRoute, () => Effect.succeedNone),
          );
          if (Option.isSome(first)) {
            if (!first.value.forced) {
              return { _tag: "status", status: first.value.status } satisfies LiveIdleAnswer;
            }
            const startedAt = yield* Clock.currentTimeMillis;
            let lease = first.value;
            // Two clear reads 2 s apart: a call that passed the hook just before the lease shows up
            // in the projection a moment later.
            let clearReads = lease.ready ? 1 : 0;
            while (clearReads < 2) {
              const waitedMs = (yield* Clock.currentTimeMillis) - startedAt;
              if (waitedMs >= FORCED_TOOL_WAIT_MS) break;
              yield* Effect.sleep(FORCED_TOOL_POLL);
              lease = yield* client.server.releaseLease({
                headers,
                payload: {
                  ...payload,
                  ...(lease.leaseId === undefined ? {} : { leaseId: lease.leaseId }),
                },
              });
              clearReads = lease.ready ? clearReads + 1 : 0;
            }
            return {
              _tag: "forced",
              lease,
              waitedMs: (yield* Clock.currentTimeMillis) - startedAt,
            } satisfies LiveIdleAnswer;
          }
          // The check runs from the waiting release against the running one, which may predate
          // the drain route; it still answers whether it is idle.
          yield* client.server
            .drain({ headers })
            .pipe(
              Effect.catch((error) =>
                options.quiet || isMissingRoute(error)
                  ? Effect.void
                  : Console.error(
                      `Could not ask the running server to drain: ${failureMessage(error)}`,
                    ),
              ),
            );
        }
        return {
          _tag: "status",
          status: yield* client.server.idleStatus({ headers }),
        } satisfies LiveIdleAnswer;
      }),
    );
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provideMerge(FetchHttpClient.layer),
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
      ),
    ),
  );
});

export function formatForcedRestart(
  answer: { readonly lease: ServerReleaseLease; readonly waitedMs: number },
  waitingSince: string,
  options: { readonly json: boolean } = { json: false },
): string {
  if (options.json) return JSON.stringify(answer.lease);
  const head = `A release has waited since ${waitingSince}, so T3 Code restarts although it is busy`;
  if (answer.lease.ready) return `${head}: no tool call runs.`;
  const minutes = Math.round(answer.waitedMs / 60_000);
  return [
    `${head}, after waiting ${minutes} min for ${answer.lease.runningTools.length === 1 ? "this tool call" : "these tool calls"}:`,
    ...formatRunningTools(answer.lease.runningTools),
  ].join("\n");
}

export const idleStatusCommand = Command.make("idle", {
  ...authLocationFlags,
  json: jsonFlag,
  quiet: quietFlag,
  drain: drainFlag,
  waitingSince: waitingSinceFlag,
}).pipe(
  Command.withDescription("Report whether the running T3 Code server is safe to restart."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const attemptedLive = yield* Effect.result(
        queryLiveIdleStatus(flags, {
          drain: flags.drain,
          quiet: flags.quiet,
          waitingSince: flags.waitingSince.trim(),
        }),
      );
      const live = attemptedLive._tag === "Success" ? attemptedLive.success : undefined;
      if (live?._tag === "forced") {
        if (!flags.quiet) {
          yield* Console.log(
            formatForcedRestart(live, flags.waitingSince.trim(), { json: flags.json }),
          );
        }
        return;
      }
      const attempted =
        live !== undefined
          ? Result.succeed(live.status)
          : yield* Effect.result(queryOfflineIdleStatus(flags));
      if (attempted._tag === "Failure") {
        yield* setExitCode(IDLE_EXIT_NOT_YET);
        if (!flags.quiet) {
          const liveFailure =
            attemptedLive._tag === "Failure" ? `${failureMessage(attemptedLive.failure)}; ` : "";
          yield* Console.log(
            formatUnknownStatus({
              reason: `${liveFailure}offline fallback failed: ${failureMessage(attempted.failure)}`,
              json: flags.json,
            }),
          );
        }
        return;
      }

      const status = attempted.success;
      if (!status.idle) {
        yield* setExitCode(IDLE_EXIT_NOT_YET);
      }
      if (!flags.quiet) {
        yield* Console.log(formatIdleStatus(status, { json: flags.json }));
      }
    }),
  ),
);
