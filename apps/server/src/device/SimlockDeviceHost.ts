/**
 * Devices leased from a Simlock gateway the user runs. Opening a device
 * takes a lease through the gateway's agent-device front, so agents drive it
 * with the same session; closing it returns the device to the pool. A lease
 * left by a crashed server ends one TTL after its last renewal.
 */
import {
  DeviceBootError,
  DeviceHostUnavailableError,
  DeviceOperationError,
  type DeviceHostSummary,
  type DevicePlatform,
  type DevicePlatformAvailability,
  type SimlockDeviceHostConfig,
} from "@t3tools/contracts/device";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { truncate } from "@t3tools/shared/String";
import type { NodeRuntimeUnavailableError } from "@t3tools/shared/nodeRuntime";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { writeAgentDeviceConfig } from "./AgentDeviceTarget.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { resolveSeparateProjectProvider } from "../project/ProjectExecution.ts";
import { wakeDeviceHost, wakeFailureReason } from "./deviceHostWake.ts";

const CATALOG_TTL_MS = 60_000;
const REQUEST_TIMEOUT = Duration.seconds(15);
// The gateway queues a lease request for up to five minutes when every device is busy.
const OPEN_TIMEOUT = Duration.minutes(7);
const COMMAND_TIMEOUT = Duration.minutes(2);
// Renewal keeps a watched but idle device. It sends no ttlMs: Simlock then keeps the lease's own
// length, while one above the gateway's lease.maxTtlMs is refused rather than shortened.
const RENEW_INTERVAL = Duration.minutes(2);
// A gateway that just restarted answers 404 for a live lease until its worker reported in, and a
// worker waits up to 30 seconds between two tries to connect.
const LEASE_GONE_RETRY = { schedule: Schedule.spaced("5 seconds"), times: 8 };
const STREAM_PATH = /^\/vendor\/serve-sim\/helper\/([^/]+)\/stream\.avcc$/;
const INPUT_PATH = "/vendor/serve-sim/helper/ws";

const Catalog = Schema.Struct({
  platforms: Schema.Array(
    Schema.Struct({
      platform: Schema.String,
      modelRuntimes: Schema.Record(Schema.String, Schema.Array(Schema.String)),
      modelClasses: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      modelWorkers: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
      virtualDevices: Schema.optional(Schema.Literal(false)),
    }),
  ),
});
const decodeCatalog = Schema.decodeUnknownEffect(Catalog);
// `/v1/catalog` lists only what connected workers can create; enrolled phones and what a sleeping
// worker can create are in `/v1/status`.
const Status = Schema.Struct({
  devices: Schema.optional(
    Schema.Array(
      Schema.Struct({
        spec: Schema.Struct({
          platform: Schema.String,
          model: Schema.String,
          osVersion: Schema.String,
        }),
        state: Schema.String,
        physical: Schema.Boolean,
        class: Schema.optional(Schema.String),
        workerId: Schema.optional(Schema.String),
      }),
    ),
  ),
  workers: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        label: Schema.optional(Schema.String),
        connection: Schema.String,
        drained: Schema.Boolean,
        catalog: Schema.optional(
          Schema.Array(
            Schema.Struct({
              platform: Schema.String,
              models: Schema.optional(Schema.Array(Schema.String)),
              modelRuntimes: Schema.optional(
                Schema.Record(Schema.String, Schema.Array(Schema.String)),
              ),
              modelClasses: Schema.optional(Schema.Record(Schema.String, Schema.String)),
            }),
          ),
        ),
      }),
    ),
  ),
  // Only this token's requests: the gateway hides other agents' ones.
  waiting: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        spec: Schema.Struct({
          platform: Schema.String,
          model: Schema.optional(Schema.String),
          osVersion: Schema.optional(Schema.String),
          physical: Schema.optional(Schema.Boolean),
        }),
        createdAt: Schema.Number,
        stage: Schema.String,
        queuePosition: Schema.optional(Schema.Number),
        reason: Schema.optional(Schema.String),
        workers: Schema.optional(
          Schema.Array(
            Schema.Struct({
              workerId: Schema.String,
              reason: Schema.String,
              capacityReason: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    ),
  ),
});
const decodeStatus = Schema.decodeUnknownEffect(Status);
// A phone in any other state (absent, quarantined, deleted) cannot be leased right now.
const LEASABLE_PHONE_STATES = new Set(["ready", "leased", "reclaiming"]);
const decodeSessionRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ leaseId: Schema.optional(Schema.String) })),
);
/** Simlock no longer knows the lease. */
const isLeaseGone = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "StatusCodeError" &&
  error.reason.response.status === 404;
const CliFailure = Schema.Struct({
  error: Schema.Struct({
    message: Schema.String,
    hint: Schema.optional(Schema.String),
    logPath: Schema.optional(Schema.String),
    // An open bag; `line` holds the daemon's raw response when agent-device could not parse it.
    details: Schema.optional(Schema.Unknown),
  }),
});
const hasLine = Schema.is(Schema.Struct({ line: Schema.String }));
const responseLine = (details: unknown) => (hasLine(details) ? details.line : undefined);
const decodeCliFailure = Schema.decodeUnknownOption(Schema.fromJsonString(CliFailure));
const describeCliFailure = ({ error }: typeof CliFailure.Type) => {
  const line = responseLine(error.details);
  return [
    error.message,
    error.hint,
    line ? `The daemon answered: ${truncate(line, 300)}` : undefined,
    error.logPath ? `Log: ${error.logPath}` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(" ");
};
const isCliFailure = Schema.is(CliFailure);
const hasReason = Schema.is(Schema.Struct({ reason: Schema.String }));
const detailReason = (details: unknown) => (hasReason(details) ? details.reason : undefined);

// A busy pool's failures, which T3 rewords (patches/simlock-busy-pool.md).
// Simlock refuses a request no worker can serve, such as while its only iOS worker is drained.
const NO_WORKER = "No worker in the fleet can currently serve this request";
// Simlock's own end of a queued request. agent-device 0.21.43 rarely relays it: its allocate
// waits 330 s, as long as Simlock's queue, and gives up first with this transport timeout.
const QUEUE_TIMEOUT = "timed out waiting for a device";
const TRANSPORT_TIMEOUT = "daemon_transport_timeout";
const QUEUE_POLL = Duration.seconds(10);

type PoolStatus = typeof Status.Type;

// Why a worker serves no queued request yet. Reasons that mean it never serves this device, such
// as `no-driver` on a worker without the platform, are left out.
const WORKER_REASONS: Record<string, (worker: string, platform: string) => string> = {
  full: (worker) => `${worker} is full`,
  busy: (worker) => `${worker} is busy`,
  drained: (worker) => `${worker} takes no new leases (drained)`,
  disconnected: (worker) => `${worker} is offline`,
  "not-ready": (worker) => `${worker} is starting`,
  updating: (worker) => `${worker} is updating`,
  unhealthy: (worker) => `${worker} is unhealthy`,
  "no-free-physical": (worker) => `${worker} has no matching enrolled device free`,
};
// What fills a `full` worker.
const CAPACITY_REASONS: Record<string, (worker: string, platform: string) => string> = {
  "platform-running-limit": (worker, platform) => `${worker} has every ${platform} slot in use`,
  "global-running-limit": (worker) => `${worker} has every device slot in use`,
  "device-limit": (worker) => `${worker} holds as many devices as it may`,
  "ram-budget": (worker) => `${worker} has no RAM left for another device`,
  "memory-pressure": (worker) => `${worker} is short on memory`,
};
const workerLabel = (status: PoolStatus, id: string) =>
  status.workers?.find((worker) => worker.id === id)?.label ?? id;

/** A device an open asks Simlock for. */
interface OpenSpec {
  readonly platform: DevicePlatform;
  readonly model: string;
  /** Unset for a simulator or emulator with the newest version the pool has. */
  readonly osVersion: string | undefined;
  readonly physical: boolean;
}

/**
 * What T3 saw of an open in Simlock's status. `queued` without a position is pool-wide: T3 could
 * not tell which of several matching requests was this open's.
 */
export type QueueSighting =
  | {
      readonly stage: "queued";
      /** Simlock's id for the request, once T3 knows it is this open's. */
      readonly requestId: string | undefined;
      readonly position: number | undefined;
      readonly why: ReadonlyArray<string>;
    }
  | { readonly stage: "started"; readonly requestId: string };

/**
 * An open's request in Simlock's status. agent-device names a request only once it sends it, so
 * T3 claims one only when it is the device's one request and this is T3's one open of it, then
 * follows it by id. Any other queued request only says the pool is busy.
 */
export const queueSighting = (
  status: PoolStatus,
  target: OpenSpec,
  opens: number,
  claimed?: string,
): QueueSighting | undefined => {
  if (claimed !== undefined) {
    const request = status.waiting?.find((candidate) => candidate.id === claimed);
    if (!request) return undefined;
    return request.stage === "queued"
      ? describeQueued(status, target, request, claimed)
      : { stage: "started", requestId: claimed };
  }
  const requests = (status.waiting ?? []).filter(
    ({ spec }) =>
      spec.platform === target.platform &&
      spec.model === target.model &&
      spec.osVersion === target.osVersion &&
      (spec.physical === true) === target.physical,
  );
  const mine = opens === 1 && requests.length === 1 ? requests[0] : undefined;
  if (mine && mine.stage !== "queued") return { stage: "started", requestId: mine.id };
  const request = mine ?? requests.find((candidate) => candidate.stage === "queued");
  return request && describeQueued(status, target, request, mine?.id);
};

const describeQueued = (
  status: PoolStatus,
  target: OpenSpec,
  request: NonNullable<PoolStatus["waiting"]>[number],
  requestId: string | undefined,
): QueueSighting => {
  const platform = platformVersion(target.platform, undefined);
  return {
    stage: "queued",
    requestId,
    position: requestId === undefined ? undefined : request.queuePosition,
    why: [
      ...(request.reason === "behind-earlier-request" ? ["earlier requests wait ahead of it"] : []),
      ...(request.workers ?? []).flatMap(({ workerId, reason, capacityReason }) => {
        const say =
          (reason === "full" && capacityReason !== undefined
            ? CAPACITY_REASONS[capacityReason]
            : undefined) ?? WORKER_REASONS[reason];
        return say ? [say(workerLabel(status, workerId), platform)] : [];
      }),
    ],
  };
};

/** Whether a worker can serve a device: has the enrolled phone, or can create the model. */
const servesDevice = (status: PoolStatus, target: OpenSpec) => {
  const { osVersion } = target;
  if (target.physical) {
    const holders = new Set(
      (status.devices ?? [])
        .filter(
          // Simlock keeps deleted phones' records but routes nothing to them.
          ({ physical, spec, state }) =>
            physical &&
            state !== "deleted" &&
            spec.platform === target.platform &&
            spec.model === target.model &&
            spec.osVersion === target.osVersion,
        )
        .map((device) => device.workerId),
    );
    return (worker: NonNullable<PoolStatus["workers"]>[number]) => holders.has(worker.id);
  }
  return (worker: NonNullable<PoolStatus["workers"]>[number]) =>
    worker.catalog?.some(
      (entry) =>
        entry.platform === target.platform &&
        (entry.models === undefined || entry.models.includes(target.model)) &&
        (osVersion === undefined ||
          entry.modelRuntimes === undefined ||
          entry.modelRuntimes[target.model]?.includes(osVersion) === true),
    ) ?? false;
};

/** Why the workers that serve a device take no new leases, such as a drained one. */
const idleWorkers = (status: PoolStatus, target: OpenSpec) =>
  (status.workers ?? []).filter(servesDevice(status, target)).flatMap((worker) => {
    const label = worker.label ?? worker.id;
    if (worker.drained) return [WORKER_REASONS.drained!(label, target.platform)];
    return worker.connection === "connected" ? [] : [`${label} is ${worker.connection}`];
  });

interface Lease {
  readonly leaseId: string;
  /** The thread that opened it, the only one that may use it (patches/simlock-lease-per-thread.md). */
  readonly threadId: ThreadId;
  /** The pool model it was opened as, which another thread opens to lease its own. */
  readonly model: string;
  readonly platform: DevicePlatform;
  readonly physical: boolean;
  readonly name: string;
  readonly version: string;
  readonly session: string;
  readonly dir: string;
  readonly configPath: string;
  readonly installDirectory: string;
  /** The token the lease was opened with; ending it must not depend on reading the secret again. */
  readonly token: string;
}

// `simlock:android:Pixel 9` is the newest version, `simlock:android-28:Pixel 9` another one, and
// `simlock:android@16:Pixel 9` an enrolled phone: two phones of one model can run different ones.
const catalogId = (platform: DevicePlatform, model: string, version = "") =>
  `simlock:${platform}${version}:${model}`;
const chosenVersion = (osVersion: string) => `-${encodeURIComponent(osVersion)}`;
const phoneVersion = (osVersion: string) => `@${encodeURIComponent(osVersion)}`;
const parseCatalogId = (id: string): OpenSpec | null => {
  const match = /^simlock:(ios|android)(?:([-@])([^:]*))?:(.+)$/.exec(id);
  return match
    ? {
        platform: match[1] as DevicePlatform,
        model: match[4]!,
        osVersion: match[3] === undefined ? undefined : decodeURIComponent(match[3]),
        physical: match[2] === "@",
      }
    : null;
};
// Simlock lists a model's versions sorted as text, with 26.10 before 26.2, but leases the newest.
const newestFirst = (a: string, b: string) => b.localeCompare(a, "en", { numeric: true });
const platformVersion = (platform: DevicePlatform, runtime: string | undefined) =>
  `${platform === "ios" ? "iOS" : "Android"}${runtime ? ` ${runtime}` : ""}`;

const AGENT_DEVICE_PATH = "/v1/agent-device";
const sameOrigin = (left: string, right: string) => {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
};

/**
 * The gateway and token this machine's agent-device uses, from agent-device's own remote-daemon
 * variables, which Simlock tells its clients to set. Null unless they point at a Simlock gateway.
 */
export const machineSimlockToken = (environment: NodeJS.ProcessEnv) => {
  const base = environment.AGENT_DEVICE_DAEMON_BASE_URL?.trim().replace(/\/+$/, "");
  const agentToken = environment.AGENT_DEVICE_DAEMON_AUTH_TOKEN?.trim();
  if (!base?.endsWith(AGENT_DEVICE_PATH) || !agentToken) return null;
  const gatewayUrl = base.slice(0, -AGENT_DEVICE_PATH.length);
  return URL.canParse(gatewayUrl) ? { gatewayUrl, agentToken } : null;
};

/**
 * The saved token, else this machine's agent-device token; each only for the gateway it belongs to,
 * so a URL being edited never receives either. A saved secret reference that cannot be read fails
 * instead of falling back to this machine's token.
 */
export const resolveSimlockToken = Effect.fn("SimlockDeviceHost.resolveToken")(function* (
  secrets: SecretResolver.SecretResolver["Service"],
  gatewayUrl: string,
  saved: { readonly gatewayUrl: string; readonly agentToken: SettingsSecretValue } | undefined,
  environment: NodeJS.ProcessEnv,
) {
  if (saved?.agentToken && sameOrigin(saved.gatewayUrl, gatewayUrl))
    return {
      agentToken: yield* requireSettingsSecret(secrets, saved.agentToken),
      source: "settings" as const,
    };
  const machine = machineSimlockToken(environment);
  return machine && sameOrigin(machine.gatewayUrl, gatewayUrl)
    ? { agentToken: machine.agentToken, source: "env" as const }
    : null;
});

/** What went wrong talking to a gateway, without the gateway's own text. */
export const describeGatewayFailure = (cause: unknown, gatewayUrl: string, tokenOwner: string) => {
  if (Cause.isTimeoutError(cause)) return `Could not reach the Simlock gateway at ${gatewayUrl}.`;
  if (!HttpClientError.isHttpClientError(cause))
    return `The Simlock gateway at ${gatewayUrl} sent an answer T3 could not read.`;
  if (cause.reason._tag === "StatusCodeError") {
    const status = cause.reason.response.status;
    return status === 401 || status === 403
      ? `The Simlock gateway refused the agent token for ${tokenOwner}.`
      : `The Simlock gateway at ${gatewayUrl} answered HTTP ${status}.`;
  }
  return cause.reason._tag === "TransportError"
    ? `Could not reach the Simlock gateway at ${gatewayUrl}.`
    : `The Simlock gateway at ${gatewayUrl} sent an answer T3 could not read.`;
};

const decodeIdentity = Schema.decodeUnknownEffect(
  Schema.Struct({ name: Schema.String, role: Schema.String }),
);

/** Who the gateway says a token is, via GET /v1/identity. */
export const simlockIdentity = Effect.fn("SimlockDeviceHost.identity")(function* (
  gatewayUrl: string,
  agentToken: string,
) {
  const http = yield* HttpClient.HttpClient;
  return yield* http
    .execute(
      HttpClientRequest.get(`${gatewayUrl.replace(/\/$/, "")}/v1/identity`).pipe(
        HttpClientRequest.bearerToken(agentToken),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(decodeIdentity),
      Effect.scoped,
      Effect.timeout(REQUEST_TIMEOUT),
    );
});

/** T3's own agent-device CLI, installed on first use. */
export type AgentDeviceCli = Effect.Effect<
  { readonly nodePath: string; readonly entryPath: string },
  DeviceHost.DeviceHostError | NodeRuntimeUnavailableError
>;

export const make = Effect.fn("SimlockDeviceHost.make")(function* (
  config: SimlockDeviceHostConfig,
  agentDeviceCli: AgentDeviceCli,
  /** This host as settings save it now, which may be newer than `config`. */
  savedConfig: Effect.Effect<SimlockDeviceHostConfig | undefined, ServerSettingsError>,
  /** Runs after a lease ends without a close, so sessions on it stop being listed. */
  onLeaseEnded: Effect.Effect<void>,
) {
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const server = yield* ServerConfig.ServerConfig;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const environment = yield* HostProcess.Environment;
  const secrets = yield* SecretResolver.SecretResolver;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostId = config.id;
  const gateway = config.gatewayUrl.replace(/\/$/, "");
  const agentDeviceUrl = `${gateway}/v1/agent-device`;
  const hostDir = path.join(server.stateDir, "device", "simlock", hostId);
  const leases = new Map<string, Lease>();
  let starting = 0;
  // Opens waiting on agent-device's `open`, to tell whether a queued request is one open's.
  const opening: Array<OpenSpec> = [];
  let openingChanges = 0;
  // Bumped by every stop, so an open that finishes after one returns its lease instead of keeping it.
  let stops = 0;
  const slotLock = yield* Semaphore.make(1);
  const keepAlive = yield* FiberMap.make<string>();
  let catalog: {
    readonly at: number;
    readonly devices: ReadonlyArray<DeviceHost.HostDevice>;
  } | null = null;
  // The last answer from the gateway; empty until it gives one.
  let platforms: ReadonlyArray<DevicePlatformAvailability> = [];
  let ready: DeviceHost.DeviceHostReady | null = null;
  let cli: { readonly nodePath: string; readonly entryPath: string } | null = null;

  const unavailable = (reason: string, cause?: unknown) =>
    new DeviceHostUnavailableError({
      hostId,
      hostLabel: config.label,
      reason,
      ...(cause === undefined ? {} : { cause }),
    });

  // Read on each use, so a rotated or unlocked secret applies without rebuilding the host.
  // The saved token may already belong to a gateway that replaced this host's; resolving it
  // against the current settings only sends it while this host's gateway is still the saved one.
  const currentToken = savedConfig.pipe(
    Effect.flatMap((saved) => resolveSimlockToken(secrets, config.gatewayUrl, saved, environment)),
    Effect.mapError((error) => unavailable(error.message, error)),
    Effect.flatMap((token) =>
      token
        ? Effect.succeed(token.agentToken)
        : Effect.fail(unavailable(`Add an agent token for ${config.label} in Settings.`)),
    ),
  );

  const request = (
    agentToken: string,
    method: "GET" | "POST" | "DELETE",
    route: string,
    body?: Readonly<Record<string, unknown>>,
  ) =>
    http
      .execute(
        (method === "GET"
          ? HttpClientRequest.get(`${gateway}${route}`)
          : method === "POST"
            ? HttpClientRequest.post(`${gateway}${route}`).pipe(
                HttpClientRequest.bodyJsonUnsafe(body ?? {}),
              )
            : HttpClientRequest.delete(`${gateway}${route}`)
        ).pipe(HttpClientRequest.bearerToken(agentToken)),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.scoped,
        Effect.timeout(REQUEST_TIMEOUT),
      );

  const agentEnvironment: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries({
      ...environment,
      ELECTRON_RUN_AS_NODE: "1",
      AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    }).filter(
      ([name]) =>
        !/^AGENT_DEVICE_(DAEMON_BASE_URL|DAEMON_AUTH_TOKEN|CONFIG|STATE_DIR|SESSION)$/.test(name),
    ),
  );

  /** Runs T3's own agent-device CLI against the lease's session; its failure message is the reason. */
  const agentDevice = Effect.fn("SimlockDeviceHost.agentDevice")(function* (
    lease: Pick<Lease, "session" | "configPath">,
    args: ReadonlyArray<string>,
    options: { readonly cwd?: string; readonly timeout?: Duration.Input } = {},
  ) {
    if (!cli) return yield* unavailable(`${config.label} is not ready.`);
    const result = yield* runner
      .run({
        command: cli.nodePath,
        args: [
          cli.entryPath,
          ...args,
          "--session",
          lease.session,
          "--config",
          lease.configPath,
          "--json",
        ],
        env: agentEnvironment,
        execution: "host",
        ...(options.cwd ? { cwd: options.cwd } : {}),
        timeout: options.timeout ?? COMMAND_TIMEOUT,
      })
      .pipe(Effect.mapError((cause) => unavailable("agent-device could not run.", cause)));
    if (result.code !== 0) {
      const failure = decodeCliFailure(result.stdout);
      return yield* unavailable(
        Option.match(failure, {
          onNone: () => `agent-device ${args[0]} failed (exit code ${result.code ?? "none"}).`,
          onSome: describeCliFailure,
        }),
        Option.getOrUndefined(failure),
      );
    }
    return result.stdout;
  });

  /** One entry per model and OS version of the enrolled phones and tablets a worker can lease now. */
  const phonesIn = (status: PoolStatus) => {
    const usableWorkers = new Set(
      (status.workers ?? [])
        .filter((worker) => worker.connection === "connected" && !worker.drained)
        .map((worker) => worker.id),
    );
    const phones = new Map<string, DeviceHost.HostDevice>();
    for (const device of status.devices ?? []) {
      const { platform, model, osVersion } = device.spec;
      if (!device.physical || (platform !== "ios" && platform !== "android")) continue;
      if (device.class !== undefined && device.class !== "phone" && device.class !== "tablet")
        continue;
      if (!LEASABLE_PHONE_STATES.has(device.state)) continue;
      if (device.workerId !== undefined && !usableWorkers.has(device.workerId)) continue;
      const id = catalogId(platform, model, phoneVersion(osVersion));
      phones.set(id, {
        id,
        platform,
        name: model,
        version: platformVersion(platform, osVersion),
        booted: false,
        physical: true,
      });
    }
    return [...phones.values()];
  };

  /**
   * The OS versions no device in `listed` runs. A pool offers a hundred models, so each version is
   * listed once, on the first phone with it. A sleeping worker counts when something can wake it.
   */
  const otherVersionsIn = (status: PoolStatus, listed: ReadonlyArray<DeviceHost.HostDevice>) => {
    const shown = new Set(listed.map((device) => device.version));
    const others: Array<{ readonly osVersion: string; readonly device: DeviceHost.HostDevice }> =
      [];
    for (const { connection, drained, catalog: offers } of status.workers ?? []) {
      const sleeps = connection === "disconnected" && !drained && config.wakeCommand !== undefined;
      if (connection !== "connected" && !sleeps) continue;
      for (const { platform, modelRuntimes, modelClasses } of offers ?? []) {
        if (platform !== "ios" && platform !== "android") continue;
        for (const [model, runtimes] of Object.entries(modelRuntimes ?? {})) {
          if ((modelClasses?.[model] ?? "phone") !== "phone") continue;
          for (const osVersion of runtimes) {
            const version = platformVersion(platform, osVersion);
            if (shown.has(version)) continue;
            shown.add(version);
            const id = catalogId(platform, model, chosenVersion(osVersion));
            others.push({
              osVersion,
              device: { id, platform, name: model, version, booted: false, physical: false },
            });
          }
        }
      }
    }
    // Newest first: an open that names only a platform takes its first device.
    return others
      .toSorted((a, b) => newestFirst(a.osVersion, b.osVersion))
      .map(({ device }) => device);
  };

  const fetchCatalog = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (catalog && now - catalog.at < CATALOG_TTL_MS) return catalog.devices;
    const agentToken = yield* currentToken;
    const decoded = yield* request(agentToken, "GET", "/v1/catalog").pipe(
      Effect.flatMap(decodeCatalog),
      Effect.mapError((cause) =>
        unavailable(describeGatewayFailure(cause, gateway, config.label), cause),
      ),
    );
    const byPlatform = decoded.platforms.map((entry) => {
      // A phones-only platform offers no virtual models by design, so it never looks incomplete.
      if (
        (entry.platform !== "ios" && entry.platform !== "android") ||
        entry.virtualDevices === false
      )
        return null;
      const platform: DevicePlatform = entry.platform;
      return Object.entries(entry.modelRuntimes).flatMap(([model, runtimes]) => {
        const kind = entry.modelClasses?.[model];
        const workers = entry.modelWorkers?.[model];
        if (runtimes.length === 0 || (workers !== undefined && workers.length === 0)) return [];
        if (kind !== undefined && kind !== "phone" && kind !== "tablet") return [];
        return [
          {
            id: catalogId(platform, model),
            platform,
            name: model,
            version: platformVersion(platform, runtimes.toSorted(newestFirst)[0]),
            booted: false,
            physical: false,
          } satisfies DeviceHost.HostDevice,
        ];
      });
    });
    const virtual = byPlatform.flatMap((entry) => entry ?? []);
    const extras = yield* request(agentToken, "GET", "/v1/status").pipe(
      Effect.flatMap(decodeStatus),
      Effect.map((status) => [...otherVersionsIn(status, virtual), ...phonesIn(status)]),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not list Simlock phones and other OS versions", { cause }),
      ),
      Effect.option,
    );
    const devices = [...virtual, ...Option.getOrElse(extras, () => [])];
    // A platform with nothing to offer is usually its workers reconnecting; caching that would
    // hide it for the TTL, so only a catalog with devices on every platform is kept. Phones and other
    // versions are extra: a listing without them is returned but not kept either.
    catalog =
      Option.isSome(extras) &&
      devices.length > 0 &&
      byPlatform.every((entry) => entry === null || entry.length > 0)
        ? { at: now, devices }
        : null;
    return devices;
  });

  const loadCatalog = fetchCatalog.pipe(
    Effect.tap((devices) =>
      Effect.sync(() => {
        platforms = (["ios", "android"] as const).map((platform) =>
          // A held lease stays openable even when discovery no longer lists its device.
          devices.some((device) => device.platform === platform) ||
          [...leases.values()].some((lease) => lease.platform === platform)
            ? { platform, available: true }
            : {
                platform,
                available: false,
                reason: `The pool has no ${platform === "ios" ? "iOS" : "Android"} devices.`,
              },
        );
      }),
    ),
    Effect.tapError((error) =>
      Effect.sync(() => {
        platforms = (["ios", "android"] as const).map((platform) => ({
          platform,
          available: false,
          reason: error.reason,
        }));
      }),
    ),
  );

  const forget = (lease: Lease) =>
    Effect.suspend(() => {
      leases.delete(lease.leaseId);
      return fs.remove(lease.dir, { recursive: true, force: true }).pipe(Effect.ignore);
    }).pipe(Effect.uninterruptible);

  /** The lease agent-device's session holds now, which is another one once an agent reopened it. */
  const recordedLease = ({ dir, session }: Pick<Lease, "dir" | "session">) =>
    fs.readFileString(path.join(dir, "remote-connections", `${session}.json`)).pipe(
      Effect.flatMap(decodeSessionRecord),
      Effect.map((record) => record.leaseId),
      Effect.orElseSucceed(() => undefined),
    );

  /**
   * Closes the session, then returns the lease it still holds; yields that lease's id when Simlock
   * did not take it back. `close` alone keeps a lease that has no session or whose session does not
   * name it (patches/simlock-lease-return.md).
   */
  const endSession = Effect.fn("SimlockDeviceHost.endSession")(function* (
    held: Pick<Lease, "session" | "configPath" | "dir" | "token"> & { readonly leaseId?: string },
  ) {
    const closed = yield* agentDevice(held, ["close"]).pipe(Effect.isSuccess);
    const leaseId = (yield* recordedLease(held)) ?? (closed ? undefined : held.leaseId);
    if (leaseId === undefined) return undefined;
    return yield* request(held.token, "DELETE", `/v1/leases/${encodeURIComponent(leaseId)}`).pipe(
      Effect.as(undefined),
      Effect.catchIf(isLeaseGone, () => Effect.undefined),
      Effect.catch((cause) =>
        Effect.logWarning("Could not release Simlock lease", { leaseId, cause }).pipe(
          Effect.as(leaseId),
        ),
      ),
    );
  });

  const release = (lease: Lease) => endSession(lease).pipe(Effect.andThen(forget(lease)));

  /** Renews until the lease ends on its own or reaches its maximum age, then releases it. */
  const renewLoop = Effect.fn("SimlockDeviceHost.renewLoop")(function* (lease: Lease) {
    const deadline =
      (yield* Clock.currentTimeMillis) +
      Duration.toMillis(Duration.minutes(config.maxLeaseMinutes));
    while (true) {
      const left = deadline - (yield* Clock.currentTimeMillis);
      yield* Effect.sleep(Duration.millis(Math.min(left, Duration.toMillis(RENEW_INTERVAL))));
      if ((yield* Clock.currentTimeMillis) >= deadline) break;
      const renewed = yield* request(
        lease.token,
        "POST",
        `/v1/leases/${encodeURIComponent(lease.leaseId)}/renew`,
      ).pipe(Effect.retry({ ...LEASE_GONE_RETRY, while: isLeaseGone }), Effect.result);
      if (renewed._tag === "Success") continue;
      const error = renewed.failure;
      // Simlock ended it (lease_lost, an agent's close, or its TTL): stop listing it. An agent that
      // went on after its close holds another lease, which only the folder's record names.
      if (isLeaseGone(error)) {
        // It stays listed until then, so a close or a stopping host meanwhile finishes the return.
        const current = yield* recordedLease(lease);
        yield* current === undefined || current === lease.leaseId ? forget(lease) : release(lease);
        return yield* onLeaseEnded;
      }
      yield* Effect.logWarning("Could not renew Simlock lease", { leaseId: lease.leaseId, error });
    }
    yield* Effect.logInfo("Releasing Simlock lease at its maximum age", {
      leaseId: lease.leaseId,
    });
    yield* release(lease);
    yield* onLeaseEnded;
  });

  const reserveSlot = slotLock.withPermit(
    Effect.suspend(() => {
      if (leases.size + starting >= config.maxLeases) {
        return Effect.fail(
          unavailable(
            `${config.label} is limited to ${config.maxLeases} ${config.maxLeases === 1 ? "device" : "devices"} at once. Close one in the Device panel first.`,
          ),
        );
      }
      starting++;
      return Effect.void;
    }),
  );

  const openLease = Effect.fn("SimlockDeviceHost.openLease")(function* (
    device: DeviceHost.HostDevice,
    context: DeviceHost.DeviceOpenContext,
  ) {
    const target = parseCatalogId(device.id);
    if (!target) {
      const reason = "This Simlock device is no longer leased. Open it again from the list.";
      return yield* new DeviceBootError({
        hostId,
        deviceId: device.id,
        reason: "launch_failed",
        diagnostics: reason,
        cause: new Error(reason),
      });
    }
    const suffix = (yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, "0");
    const session = `t3-${suffix}`;
    const dir = path.join(hostDir, suffix);
    const configPath = path.join(dir, "agent-device.json");
    const agentToken = yield* currentToken;
    if (config.wakeCommand)
      yield* wakeDeviceHost(hostId, [...config.wakeCommand, target.platform]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((error) => unavailable(wakeFailureReason(error) ?? error.message, error)),
      );
    yield* writeAgentDeviceConfig(server.stateDir, configPath, {
      baseUrl: agentDeviceUrl,
      token: agentToken,
      stateDir: dir,
    }).pipe(
      Effect.provide(services),
      Effect.mapError((cause) => unavailable("Could not write the agent-device config.", cause)),
    );
    // agent-device ties installs to the directory that opened the session. The open runs on the
    // host, and an agent in a project environment, such as a world, may see that directory elsewhere.
    const openDirectory = context.workspaceRoot
      ? yield* fs.realPath(context.workspaceRoot).pipe(Effect.orElseSucceed(() => dir))
      : dir;
    const installDirectory = yield* resolveSeparateProjectProvider(openDirectory, environment).pipe(
      Effect.map((project) => project?.cwd ?? openDirectory),
      Effect.orElseSucceed(() => openDirectory),
    );
    const pending = { session, configPath, dir, token: agentToken };
    let unreturned: string | undefined;
    const stopsAtOpen = stops;
    const me: OpenSpec = {
      platform: target.platform,
      model: target.model,
      osVersion: target.osVersion,
      physical: target.physical,
    };
    let openedAt: number | undefined;
    let settledAt: number | undefined;
    // Kept across polls that no longer list the request: Simlock drops it once agent-device gives
    // up, which can be before agent-device exits.
    let sighting: QueueSighting | undefined;
    const watchQueue = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(QUEUE_POLL);
        const changesBefore = openingChanges;
        const status = yield* request(agentToken, "GET", "/v1/status").pipe(
          Effect.flatMap(decodeStatus),
          Effect.option,
        );
        if (Option.isNone(status)) continue;
        // Any open (of any device) that started or settled while the read was in flight may
        // own the request it lists, so such a read claims none (0 opens): the pool is just busy.
        const opens =
          openingChanges === changesBefore
            ? opening.filter(
                (open) =>
                  open.platform === me.platform &&
                  open.model === me.model &&
                  open.osVersion === me.osVersion &&
                  open.physical === me.physical,
              ).length
            : 0;
        sighting = queueSighting(status.value, me, opens, sighting?.requestId) ?? sighting;
      }
    });
    /** Says the pool was busy when Simlock had no device for this open, else nothing. */
    const busyPool = Effect.fn("SimlockDeviceHost.busyPool")(function* (
      error: DeviceHostUnavailableError,
    ) {
      if (!isCliFailure(error.cause)) return Option.none<string>();
      const { message, details } = error.cause.error;
      const noWorker = message.includes(NO_WORKER);
      const queue = sighting?.stage === "queued" ? sighting : undefined;
      // A transport timeout is a busy pool only when the request T3 saw queued was this open's:
      // with several opens of one device, the open that timed out may be one Simlock started.
      const queued =
        message.includes(QUEUE_TIMEOUT) ||
        (detailReason(details) === TRANSPORT_TIMEOUT && queue?.requestId !== undefined);
      if (!noWorker && !queued) return Option.none<string>();
      const platform = platformVersion(target.platform, undefined);
      const waited = (settledAt ?? (yield* Clock.currentTimeMillis)) - (openedAt ?? 0);
      // Simlock refuses when its workers stop taking leases, such as m1 draining for a build,
      // even a request that waited: their state now says why, not the last queue sighting.
      const refusedBy = noWorker
        ? yield* request(agentToken, "GET", "/v1/status").pipe(
            Effect.flatMap(decodeStatus),
            Effect.map((status) => idleWorkers(status, me)),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          )
        : [];
      const why = refusedBy.length > 0 ? refusedBy : (queue?.why ?? []);
      return Option.some(
        [
          noWorker && queue === undefined
            ? `it is busy. No worker takes a new ${target.model} lease right now, so nothing was leased.`
            : `it is busy. No ${platform} device came free in ${Duration.format(Duration.seconds(Math.round(waited / 1000)))}, so nothing was leased.`,
          queue?.position === undefined
            ? undefined
            : `When T3 last checked, this request was at position ${queue.position} in Simlock's queue.`,
          why.length > 0 ? `Simlock says: ${why.join("; ")}.` : undefined,
          "Try again later.",
        ]
          .filter((part) => part !== undefined)
          .join(" "),
      );
    });
    return yield* Effect.gen(function* () {
      yield* agentDevice(pending, ["connect", "proxy", "--daemon-base-url", agentDeviceUrl]);
      openedAt = yield* Clock.currentTimeMillis;
      opening.push(me);
      openingChanges++;
      yield* Effect.raceFirst(
        agentDevice(
          pending,
          [
            "open",
            "--platform",
            target.platform,
            "--device",
            target.model,
            ...(target.physical ? ["--physical"] : []),
            ...(target.osVersion === undefined ? [] : ["--os", target.osVersion]),
          ],
          { cwd: openDirectory, timeout: OPEN_TIMEOUT },
        ),
        watchQueue,
      ).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            settledAt = yield* Clock.currentTimeMillis;
            opening.splice(opening.indexOf(me), 1);
            openingChanges++;
          }),
        ),
      );
      const leaseId = yield* recordedLease(pending);
      if (leaseId === undefined)
        return yield* unavailable("agent-device recorded no Simlock lease.");
      const opened: Lease = {
        leaseId,
        threadId: context.threadId,
        model: device.id,
        platform: target.platform,
        physical: device.physical,
        name: target.model,
        version: device.version,
        session,
        dir,
        configPath,
        installDirectory,
        token: agentToken,
      };
      if (stops !== stopsAtOpen)
        return yield* unavailable("Device support stopped while the device was opening.");
      leases.set(opened.leaseId, opened);
      yield* FiberMap.run(keepAlive, opened.leaseId, renewLoop(opened));
      return opened.leaseId;
    }).pipe(
      // A failed or interrupted open may still hold a lease: end the session either way.
      Effect.onError(() =>
        endSession(pending).pipe(
          Effect.tap((leaseId) => Effect.sync(() => void (unreturned = leaseId))),
          Effect.andThen(fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)),
        ),
      ),
      // A busy pool is no boot failure: say so, so agents don't look for a broken device or network.
      Effect.catchTags({
        DeviceHostUnavailableError: (error) => {
          const reason =
            unreturned === undefined
              ? error.reason
              : `${error.reason} Simlock still holds its lease ${unreturned}, because returning it failed. The lease ends on its own within minutes.`;
          return busyPool(error).pipe(
            Effect.flatMap((busy) =>
              Effect.fail(
                Option.isSome(busy) && unreturned === undefined
                  ? unavailable(busy.value, error)
                  : new DeviceBootError({
                      hostId,
                      deviceId: device.id,
                      reason: "launch_failed",
                      diagnostics: truncate(
                        sighting?.stage === "queued"
                          ? `${reason} Simlock's queue also held requests for this device meanwhile, so the pool may be busy.`
                          : reason,
                        1_997,
                      ),
                      cause: new Error(reason),
                    }),
              ),
            ),
          );
        },
      }),
    );
  });

  const leaseFor = (deviceId: string) => Option.fromNullishOr(leases.get(deviceId));
  const requireOpener = (lease: Lease, context: DeviceHost.DeviceOpenContext) =>
    lease.threadId === context.threadId
      ? Effect.void
      : Effect.fail(
          unavailable(
            `${lease.name} belongs to another thread, which leased it. Open ${lease.model} to lease a ${lease.name} of your own.`,
          ),
        );
  const operationError = (operation: string) => (cause: unknown) =>
    new DeviceOperationError({ operation, reason: "request_failed", cause });

  const screenshotLease = Effect.fn("SimlockDeviceHost.screenshot")(
    function* (lease: Lease) {
      const file = path.join(
        lease.dir,
        `screenshot-${(yield* Random.nextIntBetween(0, 0xffffff)).toString(16)}.png`,
      );
      yield* agentDevice(lease, ["screenshot", file]);
      return yield* fs
        .readFile(file)
        .pipe(Effect.ensuring(fs.remove(file, { force: true }).pipe(Effect.ignore)));
    },
    Effect.mapError(operationError("screenshot")),
  );

  const devices: DeviceHost.DeviceOperations = {
    list: loadCatalog.pipe(
      Effect.mapError(operationError("list")),
      Effect.map((available) => ({
        devices: [
          ...available,
          ...[...leases.values()].map((lease): DeviceHost.HostDevice => ({
            id: lease.leaseId,
            platform: lease.platform,
            name: lease.name,
            version: lease.version,
            booted: true,
            physical: lease.physical,
          })),
        ],
        detail: undefined,
      })),
    ),
    boot: (device, context) =>
      Option.match(leaseFor(device.id), {
        onSome: (lease) => requireOpener(lease, context).pipe(Effect.as(device.id)),
        onNone: () =>
          Effect.acquireUseRelease(
            reserveSlot,
            () => openLease(device, context),
            () => Effect.sync(() => void starting--),
          ),
      }),
    attach: (device, context) =>
      Option.match(leaseFor(device.id), {
        onSome: (lease) => requireOpener(lease, context),
        onNone: () => Effect.void,
      }),
    shutdown: (device) =>
      // Without its renewal, an interrupted release would keep the lease listed and counted.
      FiberMap.remove(keepAlive, device.id).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const lease = leases.get(device.id);
            return lease ? release(lease) : Effect.void;
          }),
        ),
        Effect.uninterruptible,
      ),
    screenshot: (device) =>
      Option.match(leaseFor(device.id), {
        onNone: () =>
          Effect.fail(operationError("screenshot")(new Error("The Simlock lease has ended"))),
        onSome: screenshotLease,
      }),
    agentEndpoint: (deviceId) =>
      Option.match(leaseFor(deviceId), {
        onNone: () => Effect.fail(unavailable("This Simlock lease has ended.")),
        onSome: (lease) =>
          Effect.succeed({
            baseUrl: agentDeviceUrl,
            token: lease.token,
            agentDeviceId: null,
            session: lease.session,
            stateDir: lease.dir,
            installDirectory: lease.installDirectory,
          }),
      }),
    endsDevices: true,
    closeReturnsDevice: true,
  };

  /**
   * The client speaks serve-sim to every Simlock lease: its AVCC stream and its input
   * socket map to the lease's own stream and input routes, which take the agent token.
   */
  const upstream: NonNullable<DeviceHost.DeviceHostReady["upstream"]> = (hubPath, search) =>
    Effect.sync(() => {
      const stream = STREAM_PATH.exec(hubPath);
      let deviceId: string | null;
      try {
        deviceId = stream
          ? decodeURIComponent(stream[1]!)
          : hubPath === INPUT_PATH
            ? search.get("device")
            : null;
      } catch {
        return null;
      }
      const lease = deviceId === null ? undefined : leases.get(deviceId);
      if (!lease) return null;
      return {
        url: `${gateway}/v1/leases/${encodeURIComponent(lease.leaseId)}/${stream ? "stream" : "input"}`,
        headers: { authorization: `Bearer ${lease.token}` },
        protocols: [],
      };
    });

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = Effect.fn(
    "SimlockDeviceHost.ensureReady",
  )(function* (onPhase) {
    if (ready) return ready;
    // A missing token or unreachable gateway does not stop readiness: listing
    // and opening devices say what is wrong instead.
    yield* onPhase("installing");
    cli = yield* agentDeviceCli;
    const { nodePath } = cli;
    ready = {
      nodePath,
      hub: { origin: gateway },
      devices,
      upstream,
      // Simlock relays only simctl, adb, and devicectl, and only to a lease's owner.
      run: () =>
        Effect.succeed({
          stdout: "",
          stderr: "Simlock devices cannot run host commands.",
          code: 127,
        }),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };
    return ready;
  });

  const stopAll = Effect.gen(function* () {
    stops++;
    yield* FiberMap.clear(keepAlive);
    yield* Effect.forEach([...leases.values()], release, { discard: true, concurrency: 4 });
  }).pipe(Effect.ignore);
  yield* Effect.addFinalizer(() => stopAll);

  const platformAvailability = (platform: DevicePlatform) =>
    loadCatalog.pipe(
      Effect.ignore,
      Effect.map(
        (): DevicePlatformAvailability =>
          platforms.find((candidate) => candidate.platform === platform) ?? {
            platform,
            available: false,
          },
      ),
    );

  const summary: Effect.Effect<DeviceHostSummary> = Effect.sync(() => ({
    id: hostId,
    label: config.label,
    kind: "simlock" as const,
    platforms,
    hubInstalled: true,
    agentDeviceInstalled: true,
  }));

  return DeviceHost.DeviceHost.of({
    id: hostId,
    label: config.label,
    summary,
    platformAvailability,
    ensureReady,
    ensureAgentReady: Effect.fn("SimlockDeviceHost.ensureAgentReady")(function* (onPhase) {
      return { ...(yield* ensureReady(onPhase)), agentDevice: null };
    }),
    current: Effect.sync(() => ready),
    stopAgent: Effect.void,
    stop: stopAll,
  });
});
