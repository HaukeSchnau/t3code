import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as CursorAgentSdkProcessRunner from "@t3tools/provider-cursor/server/CursorAgentSdkProcessRunner";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "./ProviderOrchestrationAdapterInfrastructure.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";

const SERVER_ENVIRONMENT = {
  NODE_ENV: "production",
  T3CODE_HOME: "/server/home",
  T3CODE_OIDC_CLIENT_SECRET_FILE: "/server/oidc-secret",
  T3CODE_THREAD_ID: "thread-that-started-the-server",
  T3CODE_EXECUTION_LAUNCHER: "/server/agent-exec",
  HTTPS_PROXY: "http://proxy.example",
  USER_TOOL_SETTING: "kept",
};

// Drivers whose settings name their executable differently; the rest take `binaryPath`.
const STAND_IN_CONFIG: Partial<Record<string, (command: string) => Record<string, unknown>>> = {
  acpRegistry: (command) => ({ source: "local", commandPath: command }),
};

const decodeLaunch = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      args: Schema.Array(Schema.String),
      env: Schema.Record(Schema.String, Schema.String),
    }),
  ),
);

const layerInfra = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
    ),
  ),
  ModelManifest.layerTest,
  ServerSettings.layerTest({ enableProviderUpdateChecks: false }),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
  }),
  Layer.succeed(
    BackgroundPolicy.BackgroundPolicy,
    BackgroundPolicy.BackgroundPolicy.of({
      reportClientActivity: () => Effect.void,
      removeRpcClient: () => Effect.void,
      snapshot: Effect.never,
      lastClientUseAt: Effect.never,
      shouldRunScopeWork: () => Effect.succeed(false),
      shouldRunOpportunisticWork: Effect.succeed(false),
      shouldRunHostWork: Effect.succeed(false),
    }),
  ),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  ProviderLatestVersions.layer,
  McpProviderSessions.layer,
  ProviderInstallationGate.layer,
  ResetCreditCoordinator.layerTest,
  Layer.succeed(
    CodexManagedTokenBroker.CodexManagedTokenBroker,
    CodexManagedTokenBroker.CodexManagedTokenBroker.of({
      endpoint: Effect.succeed("unused-private-pipe"),
      awaitIdle: Effect.void,
    }),
  ),
);

const layerHost = ProviderHostLive.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ServerSecretStore.layer,
      CodexInstallation.CodexInstallation.layer,
      AntigravityInstallation.AntigravityInstallation.layer,
      OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
    ),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "provider-environment-" })),
  Layer.provideMerge(layerInfra),
);

const layerTest = Layer.mergeAll(
  ProviderOrchestrationAdapterInfrastructure.layer,
  AcpRegistrySupport.layerFromHost,
).pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(layerHost),
);

// Drivers read process.env as well as HostProcess.Environment, so the names go where both look.
const pollutedServerEnvironment = Effect.acquireRelease(
  Effect.sync(() => {
    for (const [name, value] of Object.entries(SERVER_ENVIRONMENT)) vi.stubEnv(name, value);
  }),
  () => Effect.sync(() => void vi.unstubAllEnvs()),
);

// The stand-in is a script Windows cannot execute.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "provider process environment",
  () => {
    it.live.each(BUILT_IN_DRIVERS)(
      "$driverKind starts without the server's own configuration",
      (driver) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* pollutedServerEnvironment;
          const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "stand-in-" });
          const log = path.join(directory, "launches.ndjson");
          const standIn = writeFakeCli({
            directory,
            // Antigravity only runs an executable of this name.
            name: "agy",
            source: [
              'import { appendFileSync } from "node:fs";',
              "const args = process.argv.slice(2);",
              `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: process.env }) + "\\n");`,
              'if (args.includes("--version")) console.log("99.0.0");',
              "else process.exitCode = 1;",
            ].join("\n"),
          });
          const instanceId = ProviderInstanceId.make("stand-in");
          const config = {
            ...driver.defaultConfig(),
            enabled: true,
            ...(STAND_IN_CONFIG[driver.driverKind]?.(standIn) ?? { binaryPath: standIn }),
          };
          const instance = yield* (
            driver
              .create({
                instanceId,
                displayName: undefined,
                // Without a key Cursor never starts its worker.
                environment: [{ name: "CURSOR_API_KEY", value: "key", sensitive: true }],
                enabled: true,
                config,
              })
              // Cursor runs its SDK in a worker of T3's own instead of a configured executable.
              .pipe(
                Effect.provide(
                  CursorAgentSdkProcessRunner.layer(Effect.succeed({ command: standIn, args: [] })),
                ),
              )
          );
          const threadId = ThreadId.make("thread-of-the-session");
          const modelSelection = { instanceId, model: "default" };
          const runtimePolicy = {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: directory,
          } as const;
          yield* instance.snapshot.refresh;
          // The stand-in speaks no protocol, so the session fails once its process has started.
          yield* instance.orchestrationAdapter
            .openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("session"),
              modelSelection,
              runtimePolicy,
            })
            .pipe(
              Effect.flatMap((runtime) =>
                runtime.ensureThread({ threadId, modelSelection, runtimePolicy }),
              ),
              Effect.exit,
            );
          const lines = (yield* fileSystem.readFileString(log)).trim().split("\n");
          const launches = yield* Effect.forEach(lines, (line) => decodeLaunch(line));
          for (const { args, env } of launches) {
            const inherited = Object.keys(SERVER_ENVIRONMENT).filter(
              (name) => env[name] === SERVER_ENVIRONMENT[name as keyof typeof SERVER_ENVIRONMENT],
            );
            expect(inherited, args.join(" ")).toEqual([
              "T3CODE_EXECUTION_LAUNCHER",
              "HTTPS_PROXY",
              "USER_TOOL_SETTING",
            ]);
          }
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  },
);
