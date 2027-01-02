// oxlint-disable effecttsgo/node-builtin-import -- project registrations use the launcher's SHA-256 contract.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DeviceId, type SimlockDeviceHostConfig } from "@t3tools/contracts/device";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as DeviceHost from "./DeviceHost.ts";
import * as DeviceService from "./DeviceService.ts";
import * as SimlockDeviceHost from "./SimlockDeviceHost.ts";

const GATEWAY = "https://simlock.test:4700";
const opener = { threadId: ThreadId.make("thread") };

const config = (overrides: Partial<SimlockDeviceHostConfig> = {}): SimlockDeviceHostConfig => ({
  kind: "simlock",
  id: "pool",
  label: "Device pool",
  gatewayUrl: `${GATEWAY}/`,
  agentToken: "agent-token",
  maxLeases: 2,
  maxLeaseMinutes: 60,
  ...overrides,
});

const CATALOG = {
  platforms: [
    {
      platform: "ios",
      modelRuntimes: { "iPhone 17 Pro": ["27.0", "9.3"], "Apple TV 4K": ["27.0"], "iPhone 12": [] },
      modelClasses: { "iPhone 17 Pro": "phone", "Apple TV 4K": "tv", "iPhone 12": "phone" },
    },
    {
      platform: "android",
      modelRuntimes: { "Pixel 9": ["36"], "Pixel 8": ["36"] },
      modelWorkers: { "Pixel 9": ["worker-a"], "Pixel 8": [] },
    },
  ],
};

/** The gateway's HTTP API and T3's agent-device CLI, recording what was asked of them. */
const fakePool = (
  options: {
    /** What the agent-device CLI prints before exiting 1 from `open`. */
    readonly failOpen?: unknown;
    /** The same, once Simlock granted the lease and agent-device recorded it. */
    readonly failGrantedOpen?: unknown;
    readonly holdOpen?: {
      readonly entered: Deferred.Deferred<void>;
      readonly proceed: Deferred.Deferred<void>;
    };
    /** What `GET /v1/status` answers; no enrolled phones by default. */
    readonly status?: unknown;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const requests: Array<string> = [];
    const commands: Array<{
      readonly args: ReadonlyArray<string>;
      readonly cwd?: string;
      readonly execution?: ProcessRunner.ProcessRunInput["execution"];
    }> = [];
    let leases = 0;
    const held = new Set<string>();
    // agent-device's sessions: the lease each ran under, and whether the session names it.
    const sessions = new Map<string, { readonly leaseId: string; readonly named: boolean }>();
    const endLease = (leaseId: string) => {
      held.delete(leaseId);
      for (const [name, session] of sessions)
        if (session.named && session.leaseId === leaseId) sessions.delete(name);
    };
    let workersReported = true;
    let releaseStatus = 202;
    let catalogStatus = 200;
    let holdClose: typeof options.holdOpen;
    let statusCode = 200;
    let status: unknown = options.status ?? {};
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        requests.push(`${request.method} ${url.pathname}`);
        const json = (body: unknown, status = 200) =>
          HttpClientResponse.fromWeb(request, Response.json(body, { status }));
        if (request.headers.authorization !== "Bearer agent-token")
          return json({ error: { code: "UNAUTHENTICATED", message: "Unknown bearer token" } }, 401);
        if (url.pathname === "/v1/catalog") return json(CATALOG, catalogStatus);
        if (url.pathname === "/v1/status") return json(status, statusCode);
        const leaseId = url.pathname.split("/")[3]!;
        if (url.pathname.endsWith("/renew"))
          return json({}, held.has(leaseId) && workersReported ? 200 : 404);
        if (request.method === "DELETE") {
          if (releaseStatus !== 202) return json({}, releaseStatus);
          if (!held.has(leaseId)) return json({}, 404);
          endLease(leaseId);
          return json({}, 202);
        }
        return json({}, 404);
      }),
    );
    const runner = ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.gen(function* () {
          const args = input.args.slice(1);
          commands.push({
            args,
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(input.execution ? { execution: input.execution } : {}),
          });
          const command = args[0];
          const session = args[args.indexOf("--session") + 1]!;
          const configFile = args[args.indexOf("--config") + 1]!;
          const stateDir = (
            JSON.parse(yield* fs.readFileString(configFile)) as { stateDir: string }
          ).stateDir;
          if ((yield* HostProcess.Platform) !== "win32") {
            let parent = stateDir;
            for (let i = 0; i < 4; i++) {
              expect((yield* fs.stat(parent)).mode & 0o777).toBe(0o700);
              parent = path.dirname(parent);
            }
          }
          const exit = (stdout: unknown, code: number) => ({
            stdout: JSON.stringify(stdout),
            stderr: "",
            code: ChildProcessSpawner.ExitCode(code),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          });
          const record = path.join(stateDir, "remote-connections", `${session}.json`);
          const lease = Effect.gen(function* () {
            const leaseId = `lease-${++leases}`;
            held.add(leaseId);
            yield* fs.makeDirectory(path.dirname(record), { recursive: true });
            yield* fs.writeFileString(record, JSON.stringify({ leaseId }));
            return leaseId;
          });
          if (command === "open") {
            if (options.holdOpen) {
              yield* Deferred.succeed(options.holdOpen.entered, undefined);
              yield* Deferred.await(options.holdOpen.proceed);
            }
            if (options.failOpen) return exit(options.failOpen, 1);
            const leaseId = yield* lease;
            if (options.failGrantedOpen) return exit(options.failGrantedOpen, 1);
            // A worker gives its next emulator the address of the last one.
            for (const [name, other] of sessions)
              if (!held.has(other.leaseId))
                return exit(
                  { error: { message: `Device is already in use by session "${name}".` } },
                  1,
                );
            sessions.set(session, { leaseId, named: true });
          }
          // agent-device before 0.22 leaves the lease out of a session that a snapshot starts.
          if (command === "snapshot")
            sessions.set(session, { leaseId: yield* lease, named: false });
          if (command === "close") {
            if (holdClose) {
              yield* Deferred.succeed(holdClose.entered, undefined);
              yield* Deferred.await(holdClose.proceed);
            }
            const closing = sessions.get(session);
            if (!closing) return exit({ error: { message: "No active session" } }, 1);
            sessions.delete(session);
            if (closing.named) {
              endLease(closing.leaseId);
              yield* fs.writeFileString(record, "{}");
            }
          }
          if (command === "screenshot") yield* fs.writeFile(args[1]!, new Uint8Array([1, 2, 3]));
          return exit({}, 0);
        }).pipe(Effect.orDie),
    });
    const ran = (command: string) => commands.filter(({ args }) => args[0] === command);
    return {
      http,
      runner,
      requests,
      commands,
      ran,
      held,
      endLeases: () => {
        for (const leaseId of held) endLease(leaseId);
      },
      /** A gateway that just restarted knows no lease until its workers reported in. */
      setWorkersReported: (next: boolean) => {
        workersReported = next;
      },
      refuseReleases: () => {
        releaseStatus = 503;
      },
      setCatalogStatus: (next: number) => {
        catalogStatus = next;
      },
      holdCloses: (hold: NonNullable<typeof options.holdOpen>) => {
        holdClose = hold;
      },
      setStatusCode: (next: number) => {
        statusCode = next;
      },
      setStatus: (next: unknown) => {
        status = next;
      },
    };
  });

const makeSecretResolver = (values: Record<string, string> = {}) =>
  Layer.succeed(SecretResolver.SecretResolver, {
    read: (references) =>
      Effect.succeed(references.map((reference) => values[reference.reference])),
    invalidate: () => Effect.void,
    label: (provider) => Effect.succeed(provider),
  });

const layerWith = (secrets: Layer.Layer<SecretResolver.SecretResolver>) =>
  Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-simlock-host-" }),
    secrets,
  ).pipe(Layer.provideMerge(NodeServices.layer));

const layer = layerWith(makeSecretResolver());

const tokenSource = { provider: SecretProviderId.make("homelab"), reference: "simlock#token" };

const makeHost = (
  pool: Effect.Success<ReturnType<typeof fakePool>>,
  hostConfig: SimlockDeviceHostConfig,
  scope: Scope.Scope,
  savedConfig: Effect.Effect<SimlockDeviceHostConfig | undefined> = Effect.succeed(hostConfig),
  onLeaseEnded: Effect.Effect<void> = Effect.void,
) =>
  SimlockDeviceHost.make(
    hostConfig,
    Effect.succeed({ nodePath: "node", entryPath: "/tools/agent-device.mjs" }),
    savedConfig,
    onLeaseEnded,
  ).pipe(
    Effect.provideService(HttpClient.HttpClient, pool.http),
    Effect.provideService(ProcessRunner.ProcessRunner, pool.runner),
    Effect.provideService(Scope.Scope, scope),
  );

/** Runs agent-device in a lease's session, as the thread's agent does. */
const agentOn = Effect.fn(function* (
  pool: Effect.Success<ReturnType<typeof fakePool>>,
  ready: DeviceHost.DeviceHostReady,
  leaseId: string,
) {
  const path = yield* Path.Path;
  const { session, stateDir } = yield* ready.devices.agentEndpoint!(leaseId);
  return (command: string) =>
    pool.runner.run({
      command: "node",
      args: [
        "/tools/agent-device.mjs",
        command,
        "--session",
        session!,
        "--config",
        path.join(stateDir!, "agent-device.json"),
      ],
    });
});

describe("Simlock device host", () => {
  it.effect("leases a pool device for agents and serves its screen and input to the panel", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const server = yield* ServerConfig.ServerConfig;
      const legacy = path.join(server.stateDir, "device", "simlock", "pool");
      yield* fs.makeDirectory(legacy, { recursive: true });
      if ((yield* HostProcess.Platform) !== "win32") yield* fs.chmod(legacy, 0o775);
      const workspace = yield* fs.makeTempDirectoryScoped();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);

      const catalog = (yield* ready.devices.list).devices;
      // Only models a worker can make right now, and only phones and tablets.
      expect(catalog.map((device) => [device.id, device.version])).toEqual([
        ["simlock:ios:iPhone 17 Pro", "iOS 27.0"],
        ["simlock:android:Pixel 9", "Android 36"],
      ]);

      const leaseId = yield* ready.devices.boot(catalog[1]!, {
        ...opener,
        workspaceRoot: workspace,
      });
      expect(leaseId).toBe("lease-1");
      const [open] = pool.ran("open");
      expect(open?.args.slice(0, 5)).toEqual([
        "open",
        "--platform",
        "android",
        "--device",
        "Pixel 9",
      ]);
      expect(open?.cwd).toBe(yield* fs.realPath(workspace));
      expect(pool.ran("connect")[0]?.args).toContain(`${GATEWAY}/v1/agent-device`);

      const binding = yield* ready.devices.agentEndpoint!(leaseId);
      expect(binding).toMatchObject({
        baseUrl: `${GATEWAY}/v1/agent-device`,
        token: "agent-token",
        agentDeviceId: null,
        session: open?.args[open.args.indexOf("--session") + 1],
        installDirectory: yield* fs.realPath(workspace),
      });
      expect((yield* ready.devices.list).devices.at(-1)).toMatchObject({
        id: "lease-1",
        name: "Pixel 9",
        booted: true,
      });

      expect(
        yield* ready.upstream!(
          "/vendor/serve-sim/helper/lease-1/stream.avcc",
          new URLSearchParams(),
        ),
      ).toEqual({
        url: `${GATEWAY}/v1/leases/lease-1/stream`,
        headers: { authorization: "Bearer agent-token" },
        protocols: [],
      });
      expect(
        yield* ready.upstream!(
          "/vendor/serve-sim/helper/ws",
          new URLSearchParams({ device: "lease-1" }),
        ),
      ).toEqual({
        url: `${GATEWAY}/v1/leases/lease-1/input`,
        headers: { authorization: "Bearer agent-token" },
        protocols: [],
      });
      expect(
        yield* ready.upstream!("/vendor/serve-sim/helper/lease-1/config", new URLSearchParams()),
      ).toBeNull();
      expect(
        yield* ready.upstream!(
          "/vendor/serve-sim/helper/ws",
          new URLSearchParams({ device: "lease-2" }),
        ),
      ).toBeNull();
      expect([...(yield* ready.devices.screenshot({ ...catalog[1]!, id: leaseId }))]).toEqual([
        1, 2, 3,
      ]);

      yield* ready.devices.shutdown({ id: leaseId, platform: "android" });
      expect(pool.ran("close")).toHaveLength(1);
      expect((yield* ready.devices.list).devices.some((device) => device.booted)).toBe(false);
      yield* Scope.close(scope, Exit.void);
      expect(pool.ran("close")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  // Inside a thread's environment, agent-device would record the lease in the thread's own home.
  it.effect("drives a world thread's lease from the host and names the folder its agent sees", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const thread = path.join(base, "worlds", "schnau", "t3-thread");
      const state = path.join(base, "agent-exec");
      const id = NodeCrypto.createHash("sha256").update(thread).digest("hex").slice(0, 20);
      yield* fs.makeDirectory(thread, { recursive: true });
      yield* fs.makeDirectory(path.join(state, "projects"), { recursive: true });
      // agent-exec shows each thread of a world at the world's own path.
      yield* fs.writeFileString(
        path.join(state, "projects", `${id}.json`),
        JSON.stringify({ root: thread, workspace: { visibleRoot: "/home/agent/Schnau" } }),
      );
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope).pipe(
        Effect.provideService(HostProcess.Environment, {
          AGENT_EXEC_STATE: state,
          T3CODE_EXECUTION_LAUNCHER: "/bin/agent-exec",
        }),
      );
      const ready = yield* host.ensureReady(() => Effect.void);
      const [device] = (yield* ready.devices.list).devices;

      const leaseId = yield* ready.devices.boot(device!, { ...opener, workspaceRoot: thread });
      expect(pool.ran("open")[0]?.cwd).toBe(thread);
      expect(yield* ready.devices.agentEndpoint!(leaseId)).toMatchObject({
        installDirectory: "/home/agent/Schnau",
      });
      yield* ready.devices.shutdown({ id: leaseId, platform: device!.platform });
      expect(pool.commands.map(({ args, execution }) => [args[0], execution])).toEqual([
        ["connect", "host"],
        ["open", "host"],
        ["close", "host"],
      ]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("wakes the workers for the lease's platform before requesting the lease", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const wakes: Array<{ readonly argv: ReadonlyArray<string>; readonly leased: boolean }> = [];
      let wakeExit = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (command._tag !== "StandardCommand") throw new Error("Unexpected command");
          wakes.push({
            argv: [command.command, ...command.args.map(String)],
            leased: pool.ran("open").length > 0,
          });
          const exitCode = ChildProcessSpawner.ExitCode(wakeExit);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.empty,
            stderr: wakeExit
              ? Stream.make(new TextEncoder().encode("tower did not answer\n"))
              : Stream.empty,
            all: Stream.empty,
            exitCode: Effect.succeed(exitCode),
            exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const scope = yield* Scope.make();
      const host = yield* makeHost(
        pool,
        config({ wakeCommand: ["fleet-wake", "simlock"] }),
        scope,
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iPhone, pixel] = (yield* ready.devices.list).devices;
      expect(wakes).toEqual([]);

      yield* ready.devices.boot(pixel!, opener);
      expect(wakes).toEqual([{ argv: ["fleet-wake", "simlock", "android"], leased: false }]);
      expect(pool.ran("open")).toHaveLength(1);

      wakeExit = 1;
      const failed = yield* ready.devices.boot(iPhone!, opener).pipe(Effect.flip);
      expect(failed).toMatchObject({
        _tag: "DeviceHostUnavailableError",
        reason: "Could not wake this host. The wake command exited with 1.",
      });
      // Clients get the summary; the stderr stays in the cause for logs, as on SSH hosts.
      expect(failed.cause).toMatchObject({
        step: "waking host",
        cause: { stderrTail: "tower did not answer" },
      });
      expect(wakes.at(-1)?.argv).toEqual(["fleet-wake", "simlock", "ios"]);
      expect(pool.ran("connect")).toHaveLength(1);
      expect(pool.ran("open")).toHaveLength(1);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("offers enrolled phones on usable workers and leases one as a physical device", () =>
    Effect.gen(function* () {
      const phone = (model: string, overrides: Record<string, unknown> = {}) => ({
        spec: { platform: "ios", model, osVersion: "26.1" },
        state: "ready",
        physical: true,
        class: "phone",
        workerId: "worker-a",
        ...overrides,
      });
      const pool = yield* fakePool({
        status: {
          workers: [
            { id: "worker-a", connection: "connected", drained: false },
            { id: "worker-b", connection: "connected", drained: true },
          ],
          devices: [
            phone("iPhone 15", {
              spec: { platform: "ios", model: "iPhone 15", osVersion: "18.6:beta" },
            }),
            phone("iPhone 13", { state: "absent" }),
            phone("iPhone 14", { workerId: "worker-b" }),
            phone("Apple Watch", { class: "watch" }),
          ],
        },
      });
      pool.setStatusCode(503);
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const names = (devices: ReadonlyArray<{ readonly name: string; readonly version: string }>) =>
        devices.map((device) => `${device.name} ${device.version}`);

      // A gateway that cannot list phones still offers its simulators, and the next listing retries.
      expect(names((yield* ready.devices.list).devices)).toEqual([
        "iPhone 17 Pro iOS 27.0",
        "Pixel 9 Android 36",
      ]);
      pool.setStatusCode(200);
      const devices = (yield* ready.devices.list).devices;
      expect(names(devices)).toEqual([
        "iPhone 17 Pro iOS 27.0",
        "Pixel 9 Android 36",
        "iPhone 15 iOS 18.6:beta",
      ]);

      yield* ready.devices.boot(
        devices.find((device) => device.physical)!,
        opener,
      );
      expect(pool.ran("open")[0]?.args.slice(0, 8)).toEqual([
        "open",
        "--platform",
        "ios",
        "--device",
        "iPhone 15",
        "--physical",
        "--os",
        "18.6:beta",
      ]);
      expect((yield* ready.devices.list).devices.find((device) => device.booted)).toMatchObject({
        name: "iPhone 15",
        physical: true,
      });
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("offers each other version once, also of a worker it can wake, and leases it", () =>
    Effect.gen(function* () {
      const android = (modelRuntimes: Record<string, ReadonlyArray<string>>) => [
        { platform: "android", modelRuntimes, modelClasses: { "Pixel C": "tablet" } },
      ];
      const pool = yield* fakePool({
        failOpen: {
          success: false,
          error: {
            code: "INVALID_ARGS",
            message: "refused by simlock: No worker in the fleet can currently serve this request",
          },
        },
        status: {
          workers: [
            { ...POOL_WORKERS[0], drained: true, catalog: android({ "Pixel 9": ["36"] }) },
            {
              ...POOL_WORKERS[1],
              connection: "disconnected",
              // Without the pool's newest version, and not in order, as iOS runtimes can be.
              catalog: android({ "Pixel C": ["28"], "Pixel 2": ["31", "28"], "Pixel 3": ["28"] }),
            },
            // Waking helps neither: one speaks another protocol, one was drained before it left.
            {
              id: "w-old",
              connection: "incompatible",
              drained: false,
              catalog: android({ P: ["26"] }),
            },
            {
              id: "w-gone",
              connection: "disconnected",
              drained: true,
              catalog: android({ P: ["27"] }),
            },
          ],
        },
      });
      const list = (overrides: Partial<SimlockDeviceHostConfig>) =>
        Effect.gen(function* () {
          const host = yield* makeHost(pool, config(overrides), yield* Scope.make());
          const { devices } = yield* host.ensureReady(() => Effect.void);
          return { devices, listed: (yield* devices.list).devices };
        });
      const newest = ["simlock:ios:iPhone 17 Pro", "simlock:android:Pixel 9"];
      expect((yield* list({})).listed.map((device) => device.id)).toEqual(newest);
      const { devices, listed } = yield* list({ wakeCommand: ["true"] });
      expect(listed.map((device) => device.id)).toEqual([
        ...newest,
        "simlock:android-31:Pixel 2",
        "simlock:android-28:Pixel 2",
      ]);

      const older = listed.find((device) => device.version === "Android 28")!;
      expect(older.physical).toBe(false);
      const failure = yield* devices.boot(older, opener).pipe(Effect.flip);
      const open = pool.ran("open")[0]!.args;
      expect(open.slice(3, 7)).toEqual(["--device", "Pixel 2", "--os", "28"]);
      expect(open).not.toContain("--physical");
      // Only the worker that has the version is named, not the drained one without it.
      expect(failure.message).toContain("Simlock says: linux is disconnected. Try");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("caps leases at the limit", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config({ maxLeases: 1 }), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      yield* ready.devices.boot(iphone!, opener);

      const refused = yield* ready.devices.boot(iphone!, opener).pipe(Effect.flip);
      expect(refused.message).toContain("limited to 1 device");
      expect(pool.ran("open")).toHaveLength(1);
      yield* Scope.close(scope, Exit.void);
      expect(pool.ran("close")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("sends saved and machine tokens only to the gateway each belongs to", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const availability = (baseUrl: string) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const host = yield* makeHost(pool, config({ agentToken: "" }), scope).pipe(
            Effect.provideService(HostProcess.Environment, {
              AGENT_DEVICE_DAEMON_BASE_URL: baseUrl,
              AGENT_DEVICE_DAEMON_AUTH_TOKEN: "agent-token",
            }),
          );
          const result = yield* host.platformAvailability("ios");
          yield* Scope.close(scope, Exit.void);
          return result;
        });

      expect(
        yield* SimlockDeviceHost.resolveSimlockToken(
          yield* SecretResolver.SecretResolver,
          "https://elsewhere.example:4700",
          config({ agentToken: "saved-token" }),
          {},
        ),
      ).toBeNull();

      expect(yield* availability(`${GATEWAY}/v1/agent-device`)).toEqual({
        platform: "ios",
        available: true,
      });
      const requests = pool.requests.length;
      expect(yield* availability("https://elsewhere.example:4700/v1/agent-device")).toEqual({
        platform: "ios",
        available: false,
        reason: "Add an agent token for Device pool in Settings.",
      });
      expect(pool.requests).toHaveLength(requests);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("does not send a token saved for a gateway that replaced its own", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(
        pool,
        config({ agentToken: tokenSource }),
        scope,
        Effect.succeed(
          config({ gatewayUrl: "https://elsewhere.example:4700", agentToken: tokenSource }),
        ),
      );
      expect(yield* host.platformAvailability("ios")).toEqual({
        platform: "ios",
        available: false,
        reason: "Add an agent token for Device pool in Settings.",
      });
      expect(pool.requests).toEqual([]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerWith(makeSecretResolver({ "simlock#token": "agent-token" }))),
    ),
  );

  it.effect("fails instead of using this machine's token when its secret cannot be read", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config({ agentToken: tokenSource }), scope).pipe(
        Effect.provideService(HostProcess.Environment, {
          AGENT_DEVICE_DAEMON_BASE_URL: `${GATEWAY}/v1/agent-device`,
          AGENT_DEVICE_DAEMON_AUTH_TOKEN: "agent-token",
        }),
      );
      const availability = yield* host.platformAvailability("ios");
      expect(availability.available).toBe(false);
      expect(availability.reason).toContain('secret provider "homelab"');
      expect(pool.requests).toEqual([]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("closes the session of a failed open so no lease is left behind", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool({
        failOpen: { error: { message: "No device matches.", hint: "Retry." } },
      });
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      const failure = yield* ready.devices.boot(iphone!, opener).pipe(Effect.flip);
      expect(String(failure.cause)).toContain("No device matches. Retry.");
      expect(pool.ran("close")).toHaveLength(1);
      // The failed open freed its slot.
      const retry = yield* ready.devices.boot(iphone!, opener).pipe(Effect.flip);
      expect(String(retry.cause)).toContain("No device matches. Retry.");
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("returns the lease of an open that fails after the grant, or says it could not", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool({
        failGrantedOpen: { error: { message: "Device is already in use." } },
      });
      const host = yield* makeHost(pool, config(), yield* Scope.make());
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      const returned = yield* ready.devices.boot(iphone!, opener).pipe(Effect.flip);
      expect(String(returned.cause)).toContain("Device is already in use.");
      expect(String(returned.cause)).not.toContain("still holds");
      expect([...pool.held]).toEqual([]);

      pool.refuseReleases();
      const kept = yield* ready.devices.boot(iphone!, opener).pipe(Effect.flip);
      expect(String(kept.cause)).toContain("Device is already in use.");
      expect(String(kept.cause)).toContain("Simlock still holds its lease lease-2");
      expect([...pool.held]).toEqual(["lease-2"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  // On 25.12.2026 this left a session on the worker that refused every later emulator there.
  it.effect.each(["the next renewal", "device_close"] as const)(
    "returns the lease an agent took by closing its session and going on, at %s",
    (noticedAt) =>
      Effect.gen(function* () {
        const pool = yield* fakePool();
        const ended = yield* Deferred.make<void>();
        const host = yield* makeHost(
          pool,
          config(),
          yield* Scope.make(),
          undefined,
          Deferred.succeed(ended, undefined),
        );
        const ready = yield* host.ensureReady(() => Effect.void);
        const pixel = (yield* ready.devices.list).devices.find(
          (device) => device.platform === "android",
        )!;
        const leaseId = yield* ready.devices.boot(pixel, opener);
        const agent = yield* agentOn(pool, ready, leaseId);
        yield* agent("close");
        yield* agent("snapshot");
        expect([...pool.held]).toEqual(["lease-2"]);

        if (noticedAt === "device_close")
          yield* ready.devices.shutdown({ id: leaseId, platform: "android" });
        else {
          yield* TestClock.adjust("160 seconds");
          yield* Deferred.await(ended);
        }
        expect([...pool.held]).toEqual([]);
        expect(yield* ready.devices.boot(pixel, opener)).toBe("lease-3");
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("returns the lease an agent took even when the host stops meanwhile", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      const agent = yield* agentOn(pool, ready, yield* ready.devices.boot(iphone!, opener));
      yield* agent("close");
      yield* agent("snapshot");
      const hold = {
        entered: yield* Deferred.make<void>(),
        proceed: yield* Deferred.make<void>(),
      };
      pool.holdCloses(hold);
      yield* TestClock.adjust("160 seconds");
      yield* Deferred.await(hold.entered);
      const stopping = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* Deferred.succeed(hold.proceed, undefined);
      yield* Fiber.join(stopping);
      expect([...pool.held]).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("answers a close only once a cleanup under way returned the lease", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const host = yield* makeHost(pool, config(), yield* Scope.make());
      const service = yield* DeviceService.makeWithHosts(new Map([["pool", host]]));
      const { threadId } = opener;
      const { deviceId } = yield* service.open({
        threadId,
        hostId: "pool",
        deviceId: DeviceId.make("simlock:android:Pixel 9"),
        platform: "android",
      });
      const agent = yield* agentOn(pool, yield* host.ensureReady(() => Effect.void), deviceId);
      yield* agent("close");
      yield* agent("snapshot");
      const hold = {
        entered: yield* Deferred.make<void>(),
        proceed: yield* Deferred.make<void>(),
      };
      pool.holdCloses(hold);
      yield* TestClock.adjust("160 seconds");
      yield* Deferred.await(hold.entered);
      // A listing must not drop the session meanwhile: the close would find nothing to wait for.
      yield* service.list;
      const closing = yield* service
        .close({ threadId, deviceId, shutdown: true })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(hold.proceed, undefined);
      yield* Fiber.join(closing);
      expect([...pool.held]).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layer,
          NodePlatformCrypto.layer,
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        ),
      ),
    ),
  );

  // The catalog T3 read before a boot of over a minute has expired after it.
  it.effect("returns the lease when the device can't be listed after the grant", () =>
    Effect.gen(function* () {
      const holdOpen = {
        entered: yield* Deferred.make<void>(),
        proceed: yield* Deferred.make<void>(),
      };
      const pool = yield* fakePool({ holdOpen });
      const host = yield* makeHost(pool, config(), yield* Scope.make());
      const service = yield* DeviceService.makeWithHosts(new Map([["pool", host]]));
      const opening = yield* service
        .open({
          threadId: opener.threadId,
          hostId: "pool",
          deviceId: DeviceId.make("simlock:android:Pixel 9"),
          platform: "android",
        })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(holdOpen.entered);
      yield* TestClock.adjust("61 seconds");
      pool.setCatalogStatus(503);
      yield* Deferred.succeed(holdOpen.proceed, undefined);
      expect((yield* Fiber.join(opening)).message).toContain("Device list failed");
      expect([...pool.held]).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layer,
          NodePlatformCrypto.layer,
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        ),
      ),
    ),
  );

  const POOL_WORKERS = [
    {
      id: "w-mac",
      label: "mac",
      connection: "connected",
      drained: false,
      catalog: [{ platform: "ios" }, { platform: "android" }],
    },
    {
      id: "w-linux",
      label: "linux",
      connection: "connected",
      drained: false,
      catalog: [{ platform: "android" }],
    },
  ];

  it.effect(
    "says the pool was busy, for how long and at which place, when the queue times out",
    () =>
      Effect.gen(function* () {
        const holdOpen = {
          entered: yield* Deferred.make<void>(),
          proceed: yield* Deferred.make<void>(),
        };
        const pool = yield* fakePool({
          holdOpen,
          // agent-device 0.21.43's allocate gives up after 330 s, just before Simlock's queue does.
          failOpen: {
            error: {
              message: "Daemon request timed out",
              hint: "Verify the remote daemon URL, auth token, and remote host logs.",
              details: { reason: "daemon_transport_timeout", timeoutMs: 330_000 },
            },
          },
        });
        const ready = yield* (yield* makeHost(pool, config(), yield* Scope.make())).ensureReady(
          () => Effect.void,
        );
        const [iphone] = (yield* ready.devices.list).devices;
        const opening = yield* ready.devices
          .boot(iphone!, opener)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(holdOpen.entered);
        const queued = (platform: string, model: string, queuePosition: number) => ({
          id: `req-${model}`,
          requesterId: `lease-${model}`,
          spec: { platform, model },
          createdAt: 1_000,
          stage: "queued",
          queuePosition,
          workers: [
            { workerId: "w-mac", reason: "full", capacityReason: "platform-running-limit" },
            { workerId: "w-linux", reason: "no-driver" },
          ],
        });
        pool.setStatus({
          workers: POOL_WORKERS,
          waiting: [queued("android", "Pixel 9", 1), queued("ios", "iPhone 17 Pro", 2)],
        });
        yield* TestClock.adjust("320 seconds");
        // Simlock drops the request once agent-device gives up, which can be before it exits.
        pool.setStatus({ workers: POOL_WORKERS, waiting: [] });
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.succeed(holdOpen.proceed, undefined);

        const failure = yield* Fiber.join(opening);
        expect(failure.message).toBe(
          "Device pool is unavailable: it is busy. No iOS device came free in 5m 30s, so nothing was leased. When T3 last checked, this request was at position 2 in Simlock's queue. Simlock says: mac has every iOS slot in use. Try again later.",
        );
        expect(pool.ran("close")).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it("claims a queued request only when it is the one match, and names what each worker lacks", () => {
    const pixel = { platform: "android", model: "Pixel 9" } as const;
    const queued = (createdAt: number, queuePosition: number) => ({
      id: `req-${createdAt}`,
      spec: pixel,
      createdAt,
      stage: "queued",
      queuePosition,
      workers: [
        { workerId: "w-mac", reason: "full", capacityReason: "global-running-limit" },
        { workerId: "w-linux", reason: "full", capacityReason: "memory-pressure" },
        { workerId: "w-lab", reason: "no-free-physical" },
      ],
    });
    const target = { ...pixel, osVersion: undefined, physical: false };
    const why = [
      "mac has every device slot in use",
      "linux is short on memory",
      "w-lab has no matching enrolled device free",
    ];
    const one = { workers: POOL_WORKERS, waiting: [queued(1_000, 3)] };
    const two = { workers: POOL_WORKERS, waiting: [queued(1_000, 3), queued(2_000, 4)] };

    expect(SimlockDeviceHost.queueSighting(one, target, 1)).toEqual({
      stage: "queued",
      requestId: "req-1000",
      position: 3,
      why,
    });
    // Two opens of one device, or two requests for it: T3 can't tell whose place is whose.
    expect(SimlockDeviceHost.queueSighting(one, target, 2)).toEqual({
      stage: "queued",
      requestId: undefined,
      position: undefined,
      why,
    });
    expect(SimlockDeviceHost.queueSighting(two, target, 1)).toMatchObject({ position: undefined });
    expect(
      SimlockDeviceHost.queueSighting(
        { waiting: [{ id: "req-1000", spec: pixel, createdAt: 1_000, stage: "starting" }] },
        target,
        1,
      ),
    ).toEqual({ stage: "started", requestId: "req-1000" });
    // Once claimed, the request is followed by its id, whatever else queues for the device.
    expect(
      SimlockDeviceHost.queueSighting(
        {
          workers: POOL_WORKERS,
          waiting: [
            { id: "req-1000", spec: pixel, createdAt: 1_000, stage: "starting" },
            queued(2_000, 1),
          ],
        },
        target,
        2,
        "req-1000",
      ),
    ).toEqual({ stage: "started", requestId: "req-1000" });
    expect(SimlockDeviceHost.queueSighting(two, target, 2, "req-2000")).toMatchObject({
      requestId: "req-2000",
      position: 4,
    });
    expect(
      SimlockDeviceHost.queueSighting(one, { ...target, model: "Pixel 8" }, 1),
    ).toBeUndefined();
    // An older emulator, the newest one and an enrolled phone of one model are three devices.
    const older = { ...target, osVersion: "28" };
    const waitsForOlder = {
      waiting: [{ ...queued(1_000, 1), spec: { ...pixel, osVersion: "28" } }],
    };
    expect(SimlockDeviceHost.queueSighting(waitsForOlder, older, 1)).toMatchObject({ position: 1 });
    expect(SimlockDeviceHost.queueSighting(waitsForOlder, target, 1)).toBeUndefined();
    expect(
      SimlockDeviceHost.queueSighting(waitsForOlder, { ...older, physical: true }, 1),
    ).toBeUndefined();
  });

  it.effect("says the pool was busy when Simlock's own queue times out", () =>
    Effect.gen(function* () {
      const holdOpen = {
        entered: yield* Deferred.make<void>(),
        proceed: yield* Deferred.make<void>(),
      };
      const pool = yield* fakePool({
        holdOpen,
        failOpen: { error: { message: "Lease request timed out waiting for a device" } },
        status: { workers: POOL_WORKERS, waiting: [] },
      });
      const ready = yield* (yield* makeHost(pool, config(), yield* Scope.make())).ensureReady(
        () => Effect.void,
      );
      const [iphone] = (yield* ready.devices.list).devices;
      const opening = yield* ready.devices
        .boot(iphone!, opener)
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(holdOpen.entered);
      yield* TestClock.adjust("330 seconds");
      yield* Deferred.succeed(holdOpen.proceed, undefined);

      const failure = yield* Fiber.join(opening);
      expect(failure.message).toBe(
        "Device pool is unavailable: it is busy. No iOS device came free in 5m 30s, so nothing was leased. Try again later.",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps a timeout a boot failure when T3 can't tell which queued request was its", () =>
    Effect.gen(function* () {
      const holdOpen = {
        entered: yield* Deferred.make<void>(),
        proceed: yield* Deferred.make<void>(),
      };
      const pool = yield* fakePool({
        holdOpen,
        failOpen: {
          error: {
            message: "Daemon request timed out",
            details: { reason: "daemon_transport_timeout", timeoutMs: 330_000 },
          },
        },
      });
      const ready = yield* (yield* makeHost(pool, config(), yield* Scope.make())).ensureReady(
        () => Effect.void,
      );
      const [iphone] = (yield* ready.devices.list).devices;
      const opening = yield* ready.devices
        .boot(iphone!, opener)
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(holdOpen.entered);
      // Another client with this token asks for the same device: either request could be this one.
      const request = (id: string, queuePosition: number) => ({
        id,
        spec: { platform: "ios", model: iphone!.name },
        createdAt: 1_000,
        stage: "queued",
        queuePosition,
      });
      pool.setStatus({ workers: POOL_WORKERS, waiting: [request("a", 1), request("b", 2)] });
      yield* TestClock.adjust("330 seconds");
      yield* Deferred.succeed(holdOpen.proceed, undefined);

      const failure = yield* Fiber.join(opening);
      expect(failure._tag).toBe("DeviceBootError");
      expect(failure.message).toContain("Simlock's queue also held requests for this device");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("names the worker that holds a refused phone, not one that only simulates it", () =>
    Effect.gen(function* () {
      const workers = (labDrained: boolean) => [
        {
          id: "w-mac",
          label: "mac",
          connection: "connected",
          drained: true,
          catalog: [{ platform: "ios", models: ["iPhone 15"] }],
        },
        { id: "w-lab", label: "lab", connection: "connected", drained: labDrained },
        { id: "w-old", label: "old-lab", connection: "connected", drained: true },
      ];
      const iphone15 = (workerId: string, state: string) => ({
        spec: { platform: "ios", model: "iPhone 15", osVersion: "26.1" },
        state,
        physical: true,
        class: "phone",
        workerId,
      });
      const devices = [iphone15("w-lab", "ready"), iphone15("w-old", "deleted")];
      const pool = yield* fakePool({
        failOpen: {
          error: {
            code: "INVALID_ARGS",
            message: "refused by simlock: No worker in the fleet can currently serve this request",
            details: { reason: "SIMLOCK_UNAVAILABLE" },
          },
        },
        status: { workers: workers(false), devices, waiting: [] },
      });
      const ready = yield* (yield* makeHost(pool, config(), yield* Scope.make())).ensureReady(
        () => Effect.void,
      );
      const phone = (yield* ready.devices.list).devices.find((device) => device.physical);
      pool.setStatus({ workers: workers(true), devices, waiting: [] });

      const failure = yield* ready.devices.boot(phone!, opener).pipe(Effect.flip);
      expect(failure.message).toContain("Simlock says: lab takes no new leases (drained). Try");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps a timeout after Simlock started the device a boot failure", () =>
    Effect.gen(function* () {
      const holdOpen = {
        entered: yield* Deferred.make<void>(),
        proceed: yield* Deferred.make<void>(),
      };
      const pool = yield* fakePool({
        holdOpen,
        failOpen: {
          error: {
            message: "Daemon request timed out",
            details: { reason: "daemon_transport_timeout", timeoutMs: 330_000 },
          },
        },
      });
      const ready = yield* (yield* makeHost(pool, config(), yield* Scope.make())).ensureReady(
        () => Effect.void,
      );
      const [iphone] = (yield* ready.devices.list).devices;
      const opening = yield* ready.devices
        .boot(iphone!, opener)
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(holdOpen.entered);
      const request = (stage: string) => ({
        id: "req-1",
        spec: { platform: "ios", model: iphone!.name },
        createdAt: 1_000,
        stage,
        ...(stage === "queued" ? { queuePosition: 1 } : {}),
      });
      pool.setStatus({ workers: POOL_WORKERS, waiting: [request("queued")] });
      yield* TestClock.adjust("10 seconds");
      pool.setStatus({ workers: POOL_WORKERS, waiting: [request("starting")] });
      yield* TestClock.adjust("320 seconds");
      yield* Deferred.succeed(holdOpen.proceed, undefined);

      const failure = yield* Fiber.join(opening);
      expect(failure._tag).toBe("DeviceBootError");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("says the pool was busy and which worker is drained when Simlock has no worker", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool({
        // agent-device 0.21.43's words for Simlock's refusal while m1 was drained (11.12.).
        failOpen: {
          success: false,
          error: {
            code: "INVALID_ARGS",
            message: "refused by simlock: No worker in the fleet can currently serve this request",
            hint: "Fix the command arguments; run help <command> for usage.",
            retriable: true,
            details: { reason: "SIMLOCK_UNAVAILABLE", requestId: "a8c2cba38e34d2c6" },
          },
        },
        status: {
          workers: [
            {
              ...POOL_WORKERS[0],
              drained: true,
              catalog: [{ platform: "ios", models: ["iPhone 17 Pro"] }],
            },
            POOL_WORKERS[1],
            {
              id: "w-tv",
              label: "tv",
              connection: "connected",
              drained: true,
              catalog: [{ platform: "ios", models: ["Apple TV 4K"] }],
            },
          ],
          waiting: [],
        },
      });
      const ready = yield* (yield* makeHost(pool, config(), yield* Scope.make())).ensureReady(
        () => Effect.void,
      );
      const [iphone] = (yield* ready.devices.list).devices;

      const failure = yield* ready.devices.boot(iphone!, opener).pipe(Effect.flip);
      expect(failure.message).toBe(
        "Device pool is unavailable: it is busy. No worker takes a new iPhone 17 Pro lease right now, so nothing was leased. Simlock says: mac takes no new leases (drained). Try again later.",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps a timeout that never waited in the queue a boot failure", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool({
        failOpen: {
          error: {
            message: "Daemon request timed out",
            details: { reason: "daemon_transport_timeout", timeoutMs: 90_000 },
          },
        },
        status: { workers: POOL_WORKERS, waiting: [] },
      });
      const ready = yield* (yield* makeHost(pool, config(), yield* Scope.make())).ensureReady(
        () => Effect.void,
      );
      const [iphone] = (yield* ready.devices.list).devices;

      const failure = yield* ready.devices.boot(iphone!, opener).pipe(Effect.flip);
      expect(failure._tag).toBe("DeviceBootError");
      expect(failure.message).toContain("Daemon request timed out");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps a watched lease renewed and stops listing it once Simlock ends it", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const ended = yield* Deferred.make<void>();
      const host = yield* makeHost(
        pool,
        config(),
        scope,
        undefined,
        Deferred.succeed(ended, undefined),
      );
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      const leaseId = yield* ready.devices.boot(iphone!, opener);

      yield* TestClock.adjust("2 minutes");
      expect(pool.requests).toContain(`POST /v1/leases/${leaseId}/renew`);
      expect((yield* ready.devices.list).devices.some((device) => device.id === leaseId)).toBe(
        true,
      );

      pool.endLeases();
      yield* TestClock.adjust("160 seconds");
      yield* Deferred.await(ended);
      expect((yield* ready.devices.list).devices.some((device) => device.id === leaseId)).toBe(
        false,
      );
      yield* Scope.close(scope, Exit.void);
      expect(pool.ran("close")).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  // On 26.12.2026 a deploy of the gateway cost a thread its iPhone this way.
  it.effect("keeps a lease a restarted gateway doesn't know until its worker is back", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const host = yield* makeHost(pool, config(), yield* Scope.make());
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      const leaseId = yield* ready.devices.boot(iphone!, opener);
      const renewals = () => pool.requests.filter((request) => request.endsWith("/renew")).length;

      pool.setWorkersReported(false);
      yield* TestClock.adjust("155 seconds");
      expect(renewals()).toBe(8);
      pool.setWorkersReported(true);
      yield* TestClock.adjust("5 seconds");
      expect(renewals()).toBe(9);
      yield* TestClock.adjust("2 minutes");
      expect(renewals()).toBe(10);
      expect((yield* ready.devices.list).devices.some((device) => device.id === leaseId)).toBe(
        true,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("holds a lease for its full maximum age, then returns it and reports it ended", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const ended = yield* Deferred.make<void>();
      const host = yield* makeHost(
        pool,
        config({ maxLeaseMinutes: 5 }),
        yield* Scope.make(),
        undefined,
        Deferred.succeed(ended, undefined),
      );
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      yield* ready.devices.boot(iphone!, opener);

      yield* TestClock.adjust("299 seconds");
      expect(pool.ran("close")).toHaveLength(0);
      expect(yield* Deferred.isDone(ended)).toBe(false);
      yield* TestClock.adjust("1 second");
      expect(pool.ran("close")).toHaveLength(1);
      yield* Deferred.await(ended);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect(
    "gives two threads that open one pool model two leases, and neither acts on the other's",
    () =>
      Effect.gen(function* () {
        const pool = yield* fakePool();
        const host = yield* makeHost(pool, config(), yield* Scope.make());
        const service = yield* DeviceService.makeWithHosts(new Map([["pool", host]]));
        const sweep = ThreadId.make("sweep");
        const other = ThreadId.make("other");
        const model = DeviceId.make("simlock:android:Pixel 9");
        const open = (threadId: ThreadId, deviceId: DeviceId) =>
          service.open({ threadId, hostId: "pool", deviceId, platform: "android" });
        const [mine, theirs] = yield* Effect.all([open(sweep, model), open(other, model)], {
          concurrency: 2,
        });
        expect(mine.deviceId).not.toBe(theirs.deviceId);
        // Agents drive a lease through its own agent-device session, so an install reaches one device.
        const ready = yield* host.ensureReady(() => Effect.void);
        const sessionOf = (deviceId: DeviceId) =>
          ready.devices.agentEndpoint!(deviceId).pipe(Effect.map((endpoint) => endpoint.session));
        expect(yield* sessionOf(mine.deviceId)).not.toBe(yield* sessionOf(theirs.deviceId));

        const refused = yield* open(other, mine.deviceId).pipe(Effect.flip);
        expect(refused.message).toBe(
          "Device pool is unavailable: Pixel 9 belongs to another thread, which leased it. Open simlock:android:Pixel 9 to lease a Pixel 9 of your own.",
        );
        const notTheirs = yield* service
          .close({ threadId: other, deviceId: mine.deviceId, shutdown: true })
          .pipe(Effect.flip);
        expect(notTheirs.message).toContain("no shutdown was attempted");
        expect(pool.ran("close")).toHaveLength(0);
        expect((yield* open(sweep, mine.deviceId)).deviceId).toBe(mine.deviceId);
        expect(
          (yield* service.state).sessions.map(({ threadId, deviceId }) => ({ threadId, deviceId })),
        ).toEqual([
          { threadId: other, deviceId: theirs.deviceId },
          { threadId: sweep, deviceId: mine.deviceId },
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            layer,
            NodePlatformCrypto.layer,
            ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
          ),
        ),
      ),
  );

  it.effect("returns a pool lease its thread closes, so the next thread can lease one", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const host = yield* makeHost(pool, config({ maxLeases: 1 }), yield* Scope.make());
      const service = yield* DeviceService.makeWithHosts(new Map([["pool", host]]));
      const model = DeviceId.make("simlock:android:Pixel 9");
      const open = (threadId: ThreadId) =>
        service.open({ threadId, hostId: "pool", deviceId: model, platform: "android" });
      const archived = ThreadId.make("archived");
      yield* open(archived);
      // Archiving a thread closes its devices without asking for shutdown.
      yield* service.close({ threadId: archived });
      expect(pool.ran("close")).toHaveLength(1);

      const next = yield* open(ThreadId.make("next"));
      expect(next.deviceId).toBe("lease-2");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layer,
          NodePlatformCrypto.layer,
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        ),
      ),
    ),
  );

  it.effect("finds a lease by the pool model it was opened as, unless two leases share it", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const host = yield* makeHost(pool, config(), yield* Scope.make());
      const service = yield* DeviceService.makeWithHosts(new Map([["pool", host]]));
      const threadId = ThreadId.make("thread");
      const deviceId = DeviceId.make("simlock:ios:iPhone 17 Pro");
      const open = { threadId, hostId: "pool", deviceId, platform: "ios" } as const;
      expect((yield* service.open(open)).deviceId).toBe("lease-1");
      expect((yield* service.open(open)).deviceId).toBe("lease-2");

      expect(Option.isNone(yield* service.locateSession({ threadId, deviceId }))).toBe(true);
      const ambiguous = yield* service
        .close({ threadId, deviceId, shutdown: true })
        .pipe(Effect.flip);
      expect(ambiguous.message).toContain("no shutdown was attempted");
      expect((yield* service.state).sessions).toHaveLength(2);

      yield* service.close({ threadId, deviceId: DeviceId.make("lease-2"), shutdown: true });
      yield* service.open({ ...open, deviceId: DeviceId.make("lease-1") });
      const located = yield* service.locateSession({ threadId, deviceId });
      expect(Option.getOrUndefined(located)?.deviceId).toBe("lease-1");
      yield* service.close({ threadId, deviceId, shutdown: true });
      expect((yield* service.state).sessions).toEqual([]);
      expect(pool.ran("close")).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layer,
          NodePlatformCrypto.layer,
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        ),
      ),
    ),
  );
});
