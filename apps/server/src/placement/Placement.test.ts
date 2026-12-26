// oxlint-disable effecttsgo/node-builtin-import -- the wake script and its marker live in a temp dir.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { type PlacementReport } from "@t3tools/contracts/placement";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as UrlParams from "effect/http/UrlParams";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as LocalPlacement from "./LocalPlacement.ts";
import { PlacementNoRoom } from "./PlacementNoRoom.ts";
import {
  type PeerMatch,
  type PlacementChoice,
  type PlacementRequest,
  PLACEMENT_ATTACHMENT_PATH,
  PLACEMENT_LAUNCH_PATH,
  PLACEMENT_REPORT_PATH,
  layer as placementLayer,
  messageNeedsThisMachine,
  Placement,
  recordMatch,
  retryRefusal,
  shareableRepositoryKey,
  withoutCredentials,
  drainsFirst,
} from "./Placement.ts";

const peerChoice: PlacementChoice = {
  _tag: "Peer",
  environmentId: EnvironmentId.make("dev-hauke"),
  target: { projectId: ProjectId.make("project-there") },
  placement: {
    decidedBy: { environmentId: EnvironmentId.make("tower"), label: "tower" },
    environmentId: EnvironmentId.make("dev-hauke"),
    label: "dev-hauke",
    reason: "3 free agent slots",
    candidates: [],
    decidedAt: "2026-11-24T12:00:00.000Z",
    waitingSince: null,
  },
};

const request = (hasContext: boolean): PlacementRequest => ({
  projectId: ProjectId.make("project-here"),
  instanceId: undefined,
  workspaceStrategy: { type: "root" },
  hasContext,
  mayClone: true,
});

it("keeps a launch here for context about this machine or attachments a thread here holds", () => {
  const upload = (id: string) =>
    ({ type: "image", id, name: "shot.png", mimeType: "image/png", sizeBytes: 9 }) as never;
  // A pending upload goes along; one a thread here already holds can't.
  assert.isFalse(
    messageNeedsThisMachine({
      attachments: [upload("pending-0b8f0c9e-6a1d-4a4e-9d55-3f3f3f3f3f3f")],
      context: { records: [{ kind: "image" }] },
    }),
  );
  assert.isTrue(messageNeedsThisMachine({ attachments: [upload("thread-abc-123")] }));
  assert.isTrue(
    messageNeedsThisMachine({ attachments: [], context: { records: [{ kind: "terminal" }] } }),
  );
});

it("refuses a retry that must stay here once its first attempt went to a peer", () => {
  assert.include(retryRefusal(peerChoice, request(true)), "dev-hauke");
  assert.isNull(retryRefusal(peerChoice, request(false)));
  assert.isNull(retryRefusal({ _tag: "Here", placement: undefined }, request(true)));
  // A workspace without a base starts from the local branch, so it stays here too.
  assert.isNotNull(
    retryRefusal(peerChoice, { ...request(false), workspaceStrategy: { type: "workspace" } }),
  );
  assert.isNull(
    retryRefusal(peerChoice, {
      ...request(false),
      workspaceStrategy: { type: "workspace", startFromOrigin: true },
    }),
  );
});

it("keeps the answer of the probe that asked last when probes answer out of order", () => {
  const matches = new Map<string, PeerMatch>();
  // Probes are numbered as they ask, so two in the same millisecond are still ordered.
  const a = { projectId: ProjectId.make("project-a"), at: 30, askedAt: 1 };
  const b = { projectId: ProjectId.make("project-b"), at: 30, askedAt: 2 };
  // A asks, B asks, A answers, B answers.
  recordMatch(matches, "peer repo", a);
  recordMatch(matches, "peer repo", b);
  assert.equal(matches.get("peer repo")?.projectId, "project-b");
  // Answering in the other order, B still stands.
  const other = new Map<string, PeerMatch>();
  recordMatch(other, "peer repo", b);
  recordMatch(other, "peer repo", a);
  assert.equal(other.get("peer repo")?.projectId, "project-b");
});

it("sends peers a clone URL and a repository key without credentials", () => {
  assert.equal(
    withoutCredentials("https://user:token@git.example.com/acme/app.git?private_token=t#x"),
    "https://git.example.com/acme/app.git",
  );
  assert.equal(
    withoutCredentials("https://token@git.example.com/app"),
    "https://git.example.com/app",
  );
  assert.equal(
    withoutCredentials("ssh://git@git.example.com/acme/app.git"),
    "ssh://git@git.example.com/acme/app.git",
  );
  assert.equal(
    withoutCredentials("git@git.example.com:acme/app.git"),
    "git@git.example.com:acme/app.git",
  );
  assert.equal(shareableRepositoryKey("git.example.com/acme/app"), "git.example.com/acme/app");
  for (const leaky of [
    "https://token@git.example.com/app",
    "token@git.example.com/app",
    "git.example.com/app?t=1",
  ]) {
    assert.isNull(shareableRepositoryKey(leaky), leaky);
  }
});

const loadReport = (label: string, weight: number): PlacementReport => ({
  environmentId: EnvironmentId.make(label),
  label,
  platform: "linux",
  weight,
  agentLimit: null,
  resources: {
    sampledAt: 0,
    cpuUtilization: 0,
    cpuCount: 16,
    availableMemoryBytes: 64 * 1024 ** 3,
    totalMemoryBytes: 64 * 1024 ** 3,
  },
  runningAgents: 0,
  launchesInFlight: 0,
  waiting: 0,
  worlds: [],
  providers: [],
});

const withPeer = <A, E>(
  body: (
    placement: Placement["Service"],
    peerState: { readonly reportRequests: Ref.Ref<number>; readonly answers: Ref.Ref<boolean> },
  ) => Effect.Effect<A, E, Layer.Success<typeof placementLayer> | ServerConfig.ServerConfig>,
  {
    // This machine takes no placed work, so a preview lands on the peer while its report is fresh.
    here = loadReport("here", 0),
    environment = {},
    awake = () => true,
    refusal = 503,
    access = "full-access",
    label = "peer",
    linked = () => true,
    peerReport,
    respond,
  }: {
    readonly here?: PlacementReport;
    readonly environment?: Record<string, string>;
    /** The status the peer answers with while `answers` is false. */
    readonly refusal?: number;
    readonly access?: "read-only" | "auto" | "full-access";
    readonly label?: string;
    /** Whether the link is still stored when placement reads its links. */
    readonly linked?: () => boolean;
    /** The peer's load report while `answers` is true. */
    readonly peerReport?: PlacementReport;
    /** The peer answers only while this holds, as a sleeping machine does not. */
    readonly awake?: () => boolean;
    /** The peer's answer to anything but a load report. */
    readonly respond?: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<Response>;
  } = {},
) =>
  Effect.gen(function* () {
    const reportRequests = yield* Ref.make(0);
    const answers = yield* Ref.make(true);
    const peer = {
      environmentId: EnvironmentId.make("peer"),
      label: "peer",
      urls: ["http://peer.test"],
      access,
      linkedAt: DateTime.makeUnsafe(0),
      expiresAt: DateTime.makeUnsafe("2100-01-01T00:00:00.000Z"),
      lastReachedAt: null,
      lastError: null,
    } as const;
    const services = Layer.mergeAll(
      Layer.mock(LocalPlacement.LocalPlacement)({ report: () => Effect.succeed(here) }),
      Layer.mock(PeerLinks.PeerLinks)({
        disabled: undefined,
        stored: Effect.sync(() => (linked() ? [peer] : [])),
        get: () => Effect.sync(() => (linked() ? Option.some(peer) : Option.none())),
        // A suspended machine already fails here, when its descriptor does not answer.
        resolve: () =>
          awake()
            ? Effect.succeed({ link: peer, url: "http://peer.test", token: "token" } as never)
            : Effect.fail(
                new PeerLinkError({ reason: "unreachable", message: "peer did not answer" }),
              ),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url.endsWith(PLACEMENT_REPORT_PATH))
              yield* Ref.update(reportRequests, (n) => n + 1);
            else if (respond !== undefined) {
              return HttpClientResponse.fromWeb(request, yield* respond(request));
            }
            return HttpClientResponse.fromWeb(
              request,
              (yield* Ref.get(answers))
                ? new Response(JSON.stringify(peerReport ?? loadReport(label, 100)))
                : new Response(null, { status: refusal }),
            );
          }),
        ),
      ),
      Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
      Layer.mock(ThreadManagement.ThreadManagementService)({}),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
      Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
      Layer.mock(DocumentText.DocumentText)({}),
      ServerSettings.layerTest(),
      Layer.succeed(HostProcess.Environment, environment),
      NodeCrypto.layer,
    );
    return yield* Effect.gen(function* () {
      return yield* body(yield* Placement, { reportRequests, answers });
    }).pipe(
      Effect.provide(
        placementLayer.pipe(
          Layer.provide(services),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-placement-" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  });

const scratchLaunch: PlacementRequest = {
  projectId: null,
  instanceId: undefined,
  workspaceStrategy: { type: "root" },
  hasContext: false,
  mayClone: false,
};

it.effect.each([
  // It takes placed work but has no memory left for another agent: the thread would wait here.
  {
    name: "the awake ones are full",
    here: {
      ...loadReport("here", 100),
      resources: { ...loadReport("here", 100).resources, availableMemoryBytes: 0 },
    },
  },
  // It takes no placed work, so without the sleeping one nobody would.
  { name: "no awake one takes placed work", here: loadReport("here", 0) },
])("wakes a sleeping machine for a launch when $name", ({ here }) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-placement-wake-"));
  const woke = NodePath.join(directory, "woke");
  return withPeer(
    (placement) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* placement.start();
          // A preview never wakes it: drafts ask every few seconds.
          yield* placement.preview(scratchLaunch);
          assert.isFalse(NodeFS.existsSync(woke));
          const choice = yield* placement.decide({
            ...scratchLaunch,
            mayWake: Effect.succeed(true),
          });
          assert.isTrue(NodeFS.existsSync(woke));
          assert.equal(choice._tag === "Peer" ? choice.placement.label : choice._tag, "peer");
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })))),
    {
      here,
      // The wake script stands in for tower-wake; the peer answers once it ran.
      awake: () => NodeFS.existsSync(woke),
      environment: {
        T3CODE_PLACEMENT_WAKE: JSON.stringify({ peer: ["/bin/sh", "-c", `touch '${woke}'`] }),
      },
    },
  );
});

it.effect("keeps Auto on for a draft only a sleeping machine could take", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-placement-wake-"));
  const woke = NodePath.join(directory, "woke");
  return withPeer(
    (placement) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* placement.start();
          const preview = yield* placement.preview(scratchLaunch);
          assert.equal(preview?.label, "peer");
          assert.isTrue(preview?.wait);
          // The preview itself wakes nothing.
          assert.isFalse(NodeFS.existsSync(woke));
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })))),
    {
      // This machine takes no placed work.
      here: loadReport("here", 0),
      awake: () => NodeFS.existsSync(woke),
      environment: {
        T3CODE_PLACEMENT_WAKE: JSON.stringify({ peer: ["/bin/sh", "-c", `touch '${woke}'`] }),
      },
    },
  );
});

it.effect.each([
  // A machine that answered is up, though it refused this one.
  { name: "a machine that refused the report", refusal: 403, mayWake: Effect.succeed(true) },
  // Only a caller that could send the launch there may run a host command for it.
  {
    name: "for a caller that may not launch there",
    refusal: undefined,
    mayWake: Effect.succeed(false),
  },
])("wakes no machine $name", ({ refusal, mayWake }) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-placement-wake-"));
  const woke = NodePath.join(directory, "woke");
  return withPeer(
    (placement, { answers }) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* placement.start();
          if (refusal !== undefined) yield* Ref.set(answers, false);
          const choice = yield* placement.decide({ ...scratchLaunch, mayWake });
          assert.isFalse(NodeFS.existsSync(woke));
          assert.equal(choice._tag, "Here");
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })))),
    {
      // This machine has no room left, so only the peer could take the thread.
      here: {
        ...loadReport("here", 100),
        resources: { ...loadReport("here", 100).resources, availableMemoryBytes: 0 },
      },
      ...(refusal === undefined ? { awake: () => NodeFS.existsSync(woke) } : { refusal }),
      environment: {
        T3CODE_PLACEMENT_WAKE: JSON.stringify({ peer: ["/bin/sh", "-c", `touch '${woke}'`] }),
      },
    },
  );
});

it.effect.each([
  { name: "only reads", access: "read-only", runtimeMode: undefined },
  { name: "allows less than the launch asks for", access: "auto", runtimeMode: "full-access" },
] as const)("passes over a peer whose link $name", ({ access, runtimeMode }) =>
  withPeer(
    (placement) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* placement.start();
          const choice = yield* placement.decide({ ...scratchLaunch, runtimeMode });
          assert.equal(choice._tag, "Here");
        }),
      ),
    // This machine has no room left, the peer plenty; only the link stands in the way.
    {
      here: {
        ...loadReport("here", 100),
        resources: { ...loadReport("here", 100).resources, availableMemoryBytes: 0 },
      },
      access,
    },
  ),
);

it.effect.each([
  { name: "cannot start", command: ["/nonexistent/wake"] },
  { name: "names no executable", command: [""] },
])("leaves no wake behind when its command $name", ({ command }) =>
  withPeer(
    (placement) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* placement.start();
          const launch = { ...scratchLaunch, mayWake: Effect.succeed(true) };
          assert.equal((yield* placement.decide(launch))._tag, "Here");
          // A second launch does not wait on the first one's wake.
          assert.equal((yield* placement.decide(launch))._tag, "Here");
        }),
      ),
    {
      here: {
        ...loadReport("here", 100),
        resources: { ...loadReport("here", 100).resources, availableMemoryBytes: 0 },
      },
      awake: () => false,
      environment: { T3CODE_PLACEMENT_WAKE: JSON.stringify({ peer: command }) },
    },
  ),
);

it.effect("wakes no machine whose link was removed while its probe timed out", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-placement-wake-"));
  const woke = NodePath.join(directory, "woke");
  // The roster read before the probes still has the link; the one before the wake does not.
  let reads = 0;
  return withPeer(
    (placement) =>
      Effect.scoped(
        Effect.gen(function* () {
          const choice = yield* placement.decide({
            ...scratchLaunch,
            mayWake: Effect.succeed(true),
          });
          assert.isFalse(NodeFS.existsSync(woke));
          assert.equal(choice._tag, "Here");
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })))),
    {
      here: {
        ...loadReport("here", 100),
        resources: { ...loadReport("here", 100).resources, availableMemoryBytes: 0 },
      },
      awake: () => NodeFS.existsSync(woke),
      linked: () => ++reads === 1,
      environment: {
        T3CODE_PLACEMENT_WAKE: JSON.stringify({ peer: ["/bin/sh", "-c", `touch '${woke}'`] }),
      },
    },
  );
});

it.effect("finishes a wake for the next launch when the launch that started it stops", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-placement-wake-"));
  const at = (name: string) => NodePath.join(directory, name);
  for (const fifo of ["started", "go"]) NodeChildProcess.execFileSync("mkfifo", [at(fifo)]);
  return withPeer(
    (placement) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* placement.start();
          const first = yield* placement
            .decide({ ...scratchLaunch, mayWake: Effect.succeed(true) })
            .pipe(Effect.forkChild);
          // The wake script says it started, then waits to be let go.
          yield* Effect.promise(() => NodeFSP.readFile(at("started"), "utf8"));
          yield* Fiber.interrupt(first);
          yield* Effect.promise(() => NodeFSP.writeFile(at("go"), "go\n"));
          const choice = yield* placement.decide({
            ...scratchLaunch,
            mayWake: Effect.succeed(true),
          });
          assert.equal(choice._tag === "Peer" ? choice.placement.label : choice._tag, "peer");
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })))),
    {
      here: loadReport("here", 0),
      awake: () => NodeFS.existsSync(at("woke")),
      environment: {
        T3CODE_PLACEMENT_WAKE: JSON.stringify({
          peer: [
            "/bin/sh",
            "-c",
            `echo started > '${at("started")}'; read go < '${at("go")}'; touch '${at("woke")}'`,
          ],
        }),
      },
    },
  );
});

it.effect("asks a peer for its load only when a decision needs a fresh report", () =>
  withPeer((placement, { reportRequests, answers }) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* placement.start();
        yield* TestClock.adjust("1 minute");
        assert.equal(yield* Ref.get(reportRequests), 0);

        assert.equal((yield* placement.preview(scratchLaunch))?.label, "peer");
        assert.equal(yield* Ref.get(reportRequests), 1);
        // A report younger than five seconds is reused.
        yield* TestClock.adjust("4 seconds");
        assert.equal((yield* placement.preview(scratchLaunch))?.label, "peer");
        assert.equal(yield* Ref.get(reportRequests), 1);
        yield* TestClock.adjust("2 seconds");
        assert.equal((yield* placement.preview(scratchLaunch))?.label, "peer");
        assert.equal(yield* Ref.get(reportRequests), 2);
        // A peer that stops answering is not placed on its last report, though that is recent.
        yield* Ref.set(answers, false);
        yield* TestClock.adjust("6 seconds");
        assert.isNull(yield* placement.preview(scratchLaunch));
        assert.equal(yield* Ref.get(reportRequests), 3);
      }),
    ),
  ),
);

const roomless = (label: string, weight: number): PlacementReport => ({
  ...loadReport(label, weight),
  resources: { ...loadReport(label, weight).resources, availableMemoryBytes: 0 },
});

it.effect("bounces a launch to the next machine when the chosen one has no room on arrival", () =>
  withPeer(
    (placement) =>
      Effect.gen(function* () {
        const tried: Array<string> = [];
        const launched = yield* placement.placeAndLaunch(scratchLaunch, "launch:bounce", (choice) =>
          Effect.gen(function* () {
            tried.push(choice._tag);
            if (choice._tag === "Peer") {
              return yield* new PlacementNoRoom({
                environmentId: choice.environmentId,
                label: choice.placement.label,
                note: "has 0.8 GiB free",
              });
            }
            return choice;
          }),
        );
        // srv-2 picked srv-1, which had room in its view and none once the thread arrived.
        assert.deepEqual(tried, ["Peer", "Here"]);
        assert.equal(launched._tag, "Here");
        assert.isTrue(launched._tag === "Here" && launched.bounce === true);
        assert.equal(launched.placement?.reason, "peer has 0.8 GiB free");
        assert.isNull(launched.placement?.waitingSince ?? null);
      }),
    // The peer takes placed work at four times this machine's weight.
    { here: loadReport("here", 25) },
  ),
);

it.effect("sends a retry where the launch went, after the attempt before it ends", () =>
  withPeer(
    (placement) =>
      Effect.gen(function* () {
        const tried: Array<string> = [];
        const firstAtPeer = yield* Deferred.make<void>();
        const refuse = yield* Deferred.make<void>();
        // The peer refuses the first attempt and has a slot again for any later one.
        const launch = (attempt: string) => (choice: PlacementChoice) =>
          Effect.gen(function* () {
            tried.push(`${attempt} ${choice._tag}`);
            if (choice._tag === "Peer" && attempt === "first") {
              yield* Deferred.succeed(firstAtPeer, undefined);
              yield* Deferred.await(refuse);
              return yield* new PlacementNoRoom({
                environmentId: choice.environmentId,
                label: choice.placement.label,
                note: "has 0.8 GiB free",
              });
            }
            return choice._tag;
          });
        const first = yield* placement
          .placeAndLaunch(scratchLaunch, "launch:retried", launch("first"))
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstAtPeer);
        const retry = yield* placement
          .placeAndLaunch(scratchLaunch, "launch:retried", launch("retry"))
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(refuse, undefined);
        assert.equal(yield* Fiber.join(first), "Here");
        assert.equal(yield* Fiber.join(retry), "Here");
        assert.deepEqual(tried, ["first Peer", "first Here", "retry Here"]);
      }),
    { here: loadReport("here", 25) },
  ),
);

it.effect("waits only when no machine has room, and says why", () =>
  withPeer(
    (placement) =>
      Effect.gen(function* () {
        const launched = yield* placement.placeAndLaunch(scratchLaunch, "launch:full", (choice) =>
          choice._tag === "Peer"
            ? Effect.fail(
                new PlacementNoRoom({
                  environmentId: choice.environmentId,
                  label: choice.placement.label,
                  note: "has 0.8 GiB free",
                }),
              )
            : Effect.succeed(choice),
        );
        assert.equal(launched._tag, "Here");
        const placed = launched._tag === "Here" ? launched.placement : undefined;
        assert.isNotNull(placed?.waitingSince ?? null);
        assert.equal(
          placed?.reason,
          "no machine has room; here has 0.0 GiB free for agents, 1.4 per thread",
        );
        assert.equal(
          placed?.candidates.find((candidate) => candidate.label === "peer")?.note,
          "has 0.8 GiB free",
        );
      }),
    { here: roomless("here", 100) },
  ),
);

it.effect("bounces a launch with attachments off a peer that can't take them yet", () =>
  withPeer(
    (placement) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
        const id = "pending-0b8f0c9e-6a1d-4a4e-9d55-3f3f3f3f3f3f";
        NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${id}.png`), "png bytes");
        const image = {
          type: "image" as const,
          id: id as never,
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 9,
        };
        const tried: Array<string> = [];
        const launched = yield* placement.placeAndLaunch(
          scratchLaunch,
          "launch:old-peer",
          (choice) =>
            Effect.gen(function* () {
              tried.push(choice._tag);
              if (choice._tag === "Here") return choice;
              yield* placement.launchOnPeer(
                choice,
                { title: "With a screenshot" },
                { runtimeMode: "full-access", interactionMode: "default" },
                { attachments: [image] },
              );
              return choice;
            }),
        );
        assert.deepEqual(tried, ["Peer", "Here"]);
        assert.equal(launched._tag, "Here");
        assert.equal(
          launched.placement?.candidates.find((candidate) => candidate.label === "peer")?.note,
          "takes no attachments until it updates",
        );
      }),
    {
      here: loadReport("here", 25),
      // A peer from before attachments went along has no upload route.
      respond: () => Effect.succeed(new Response(null, { status: 404 })),
    },
  ),
);

it.effect("waits here, not on a peer that can't take its attachments, when nothing has room", () =>
  withPeer(
    (placement) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
        const id = "pending-0b8f0c9e-6a1d-4a4e-9d55-3f3f3f3f3f3f";
        NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${id}.png`), "png bytes");
        const image = {
          type: "image" as const,
          id: id as never,
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 9,
        };
        const launched = yield* placement.placeAndLaunch(
          scratchLaunch,
          "launch:old-full",
          (choice) =>
            Effect.gen(function* () {
              if (choice._tag === "Here") return choice;
              yield* placement.launchOnPeer(
                choice,
                { title: "With a screenshot" },
                { runtimeMode: "full-access", interactionMode: "default" },
                { attachments: [image] },
              );
              return choice;
            }),
        );
        assert.equal(launched._tag, "Here");
        assert.isNotNull(
          launched._tag === "Here" ? (launched.placement?.waitingSince ?? null) : null,
        );
      }),
    {
      here: roomless("here", 25),
      respond: () => Effect.succeed(new Response(null, { status: 404 })),
    },
  ),
);

it.effect("uploads a launch's attachments to the machine it starts on", () => {
  const sent: Array<{ readonly upload: unknown; readonly bytes: string }> = [];
  let launchBody: unknown;
  const there = "pending-1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
  // A screenshot's provenance can carry a 100 KB app icon, too much for a URL.
  const source = {
    kind: "snap-shot" as const,
    capturedAt: "2026-12-04T12:00:00.000Z",
    appName: "Safari",
    windowTitle: "Checkout",
    appIconDataUrl: `data:image/png;base64,${"A".repeat(30_000)}`,
  };
  return withPeer(
    (placement) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
        const id = "pending-0b8f0c9e-6a1d-4a4e-9d55-3f3f3f3f3f3f";
        NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${id}.png`), "png bytes");
        const choice = yield* placement.decide(scratchLaunch);
        assert.equal(choice._tag, "Peer");
        if (choice._tag !== "Peer") return;
        const image = {
          type: "image" as const,
          id: id as never,
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 9,
          source,
        };
        const record = {
          version: 1 as const,
          contextId: "image_1" as never,
          label: "shot.png",
          kind: "image" as const,
          attachmentId: id,
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 9,
        };
        // Only pending uploads go, as a launch here takes only those; nothing is sent first.
        const claimed = yield* placement
          .launchOnPeer(
            choice,
            { title: "With a screenshot" },
            { runtimeMode: "full-access", interactionMode: "default" },
            { attachments: [{ ...image, id: "thread-abc-123" as never }] },
          )
          .pipe(Effect.flip);
        assert.include(claimed.message, "only pending attachment uploads");
        assert.deepEqual(sent, []);

        const launched = yield* placement.launchOnPeer(
          choice,
          { title: "With a screenshot", message: "What is wrong here?" },
          { runtimeMode: "full-access", interactionMode: "default" },
          { attachments: [image], context: { version: 1, records: [record] } },
        );
        assert.equal(launched.threadId, "thread-there");
        assert.deepEqual(sent, [
          {
            upload: { type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 9 },
            bytes: "png bytes",
          },
        ]);
        const body = launchBody as {
          arguments: Record<string, unknown>;
          attachments: unknown;
          context: { records: Array<{ attachmentId: string }> };
        };
        assert.deepInclude(body as object, { bounce: true });
        assert.notProperty(body.arguments, "attachments");
        assert.deepEqual(body.attachments, [{ ...image, id: there }]);
        assert.equal(body.context.records[0]?.attachmentId, there);
      }),
    {
      respond: (request) =>
        Effect.gen(function* () {
          const url = new URL(request.url);
          if (url.pathname === PLACEMENT_ATTACHMENT_PATH) {
            const upload = JSON.parse(
              Option.getOrElse(UrlParams.getFirst(request.urlParams, "upload"), () => "null"),
            );
            const body = request.body;
            const chunks =
              body._tag === "Stream" ? yield* Stream.runCollect(Stream.orDie(body.stream)) : [];
            sent.push({ upload, bytes: Buffer.concat([...chunks]).toString() });
            return new Response(JSON.stringify({ id: there, name: upload.name }));
          }
          if (url.pathname === PLACEMENT_LAUNCH_PATH && request.body._tag === "Uint8Array") {
            launchBody = JSON.parse(new TextDecoder().decode(request.body.body));
            return new Response(JSON.stringify({ result: { threadId: "thread-there" } }));
          }
          return new Response(null, { status: 404 });
        }),
    },
  );
});

it.effect(
  "places a thread with referenced environments only on peers that can reach every one",
  () =>
    Effect.gen(function* () {
      const hereId = EnvironmentId.make("here");
      const peerId = EnvironmentId.make("peer");
      const here = loadReport("here", 10);

      // Peer without a reverse link to `here` cannot read a thread referenced on `here`.
      const noReverseLink = yield* withPeer(
        (placement) =>
          Effect.gen(function* () {
            const preview = yield* placement.preview({
              ...scratchLaunch,
              referencedEnvironments: [hereId],
            });
            const decision = yield* placement.decide({
              ...scratchLaunch,
              referencedEnvironments: [hereId],
            });
            return { preview, decision };
          }),
        { here, peerReport: { ...loadReport("peer", 100), linkedEnvironments: [] } },
      );
      assert.equal(noReverseLink.preview?.environmentId, hereId);
      assert.equal(noReverseLink.decision._tag, "Here");
      assert.equal(
        noReverseLink.decision.placement?.candidates.find((c) => c.environmentId === peerId)?.note,
        "cannot reach a referenced environment",
      );

      // Older peers omitting `linkedEnvironments` are also not assumed to have a reverse link.
      const olderPeer = yield* withPeer(
        (placement) =>
          placement.decide({
            ...scratchLaunch,
            referencedEnvironments: [hereId],
          }),
        { here, peerReport: loadReport("peer", 100) },
      );
      assert.equal(olderPeer._tag, "Here");
      assert.equal(
        olderPeer.placement?.candidates.find((c) => c.environmentId === peerId)?.note,
        "cannot reach a referenced environment",
      );

      // Peer reporting a live link back to `here` can take the launch.
      const withReverseLink = yield* withPeer(
        (placement) =>
          placement.decide({
            ...scratchLaunch,
            referencedEnvironments: [hereId],
          }),
        { here, peerReport: { ...loadReport("peer", 100), linkedEnvironments: [hereId] } },
      );
      assert.equal(withReverseLink._tag, "Peer");
      if (withReverseLink._tag === "Peer") {
        assert.equal(withReverseLink.environmentId, peerId);
      }

      // Peer can always reach a thread or environment reference pointing to itself.
      const referencesPeerItself = yield* withPeer(
        (placement) =>
          placement.decide({
            ...scratchLaunch,
            referencedEnvironments: [peerId],
          }),
        { here, peerReport: { ...loadReport("peer", 100), linkedEnvironments: [] } },
      );
      assert.equal(referencesPeerItself._tag, "Peer");
      if (referencesPeerItself._tag === "Peer") {
        assert.equal(referencesPeerItself.environmentId, peerId);
      }
    }),
);

it("lets the host that began draining first drain alone, the lower id on a tie", () => {
  const peer = (id: string, since: number) => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    since,
  });
  const here = EnvironmentId.make("env-b");
  // Nobody else drains: this host may.
  assert.isUndefined(drainsFirst({ environmentId: here, since: undefined }, []));
  // A peer drains already: this host leaves it alone.
  assert.equal(
    drainsFirst({ environmentId: here, since: undefined }, [peer("env-c", 5)])?.label,
    "env-c",
  );
  // Both drain: the one that began first goes on, the other gives way.
  assert.equal(drainsFirst({ environmentId: here, since: 10 }, [peer("env-c", 5)])?.label, "env-c");
  assert.isUndefined(drainsFirst({ environmentId: here, since: 5 }, [peer("env-c", 10)]));
  assert.equal(drainsFirst({ environmentId: here, since: 5 }, [peer("env-a", 5)])?.label, "env-a");
  assert.isUndefined(drainsFirst({ environmentId: here, since: 5 }, [peer("env-c", 5)]));
});
