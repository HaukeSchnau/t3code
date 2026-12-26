import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type FollowUp,
  type FollowUpActor,
  FollowUpId,
  type FollowUpSaveInput,
} from "@t3tools/contracts/followUps";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import { ServerConfig } from "../../../config.ts";
import * as FollowUps from "../../../followUps/FollowUps.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as Scheduler from "../../../scheduling/Scheduler.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as FollowUpHandlers from "./handlers.ts";
import { FollowUpsToolkit } from "./tools.ts";

const home = EnvironmentId.make("env:srv-2");
const peer = EnvironmentId.make("env:tower");
const threadId = ThreadId.make("thread:tower-work");
const runId = RunId.make("run:mcp-test");
const messageId = MessageId.make("message:settle");

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "follow-up-tool", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "follow-up-tool", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const agentOnTower: McpInvocationContext.McpInvocationScope = {
  environmentId: peer,
  requestNamespace: "tower-session",
  thread: {
    threadId,
    providerSessionId: "tower-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const agentOnHome: McpInvocationContext.McpInvocationScope = {
  ...agentOnTower,
  environmentId: home,
};

const towerLinkOnHome: McpInvocationContext.McpInvocationScope = {
  environmentId: home,
  requestNamespace: "link-session",
  thread: undefined,
  client: { sessionId: "link-session", label: "tower", access: "full-access", linked: true },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const linkOf = (result: { readonly structuredContent?: unknown }) =>
  (result.structuredContent as { followUp?: { link?: string } } | undefined)?.followUp?.link;

const stored = (input: FollowUpSaveInput, actor: FollowUpActor): FollowUp => ({
  id: FollowUpId.make("fu-1"),
  title: input.title ?? "",
  body: "",
  status: "open",
  dueAt: null,
  condition: null,
  tags: [],
  links: [],
  type: null,
  fields: {},
  origin: input.origin ?? null,
  pickedUpThread: null,
  result: null,
  mergedInto: null,
  returnedAt: null,
  createdBy: actor,
  createdAt: "2026-11-12T00:00:00.000Z",
  updatedAt: "2026-11-12T00:00:00.000Z",
  closedAt: null,
  lane: null,
  summary: null,
  next: null,
  touches: [],
  parentId: null,
  dependsOn: [],
  priority: null,
  sightings: [],
  lastActivityAt: "2026-11-12T00:00:00.000Z",
  expiredAt: null,
  newsAt: "2026-11-12T00:00:00.000Z",
  blocks: [],
  blocked: false,
  childCounts: { open: 0, total: 0 },
});

const sighting = {
  at: "2026-11-20T00:00:00.000Z",
  origin: null,
  note: "The forwarder check failed silently again.",
};
const searched: FollowUp = {
  ...stored({ title: "Check the M2 forwarder" }, { kind: "agent", thread: null }),
  body: "A long note for whoever picks it up.",
  fields: {},
  sightings: [sighting, sighting],
};

const serve = (
  scope: McpInvocationContext.McpInvocationScope,
  config: { readonly followUpHome?: EnvironmentId },
  record: (entry: unknown) => void,
) =>
  McpHttpServer.toolkitRegistration(FollowUpsToolkit, FollowUpHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        Layer.effect(
          ServerConfig,
          Effect.map(ServerConfig, (base): ServerConfig["Service"] => ({ ...base, ...config })),
        ).pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-follow-up-tools-" })),
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
          getThreadRecords: () =>
            Effect.succeed({ runs: [{ id: runId, userMessageId: messageId }] } as never),
        }),
        Layer.mock(PeerForwarding.PeerForwarding)({
          nameOf: (environmentId) => Effect.succeed(environmentId),
          call: (_scope, tool, environmentId, params) =>
            Effect.sync(() => {
              record({ tool: tool.name, environmentId, params });
              return (
                tool.name === "follow_ups"
                  ? {
                      followUps: [{ ...searched, sightingCount: 2, lastSighting: sighting }],
                      types: [],
                    }
                  : { followUp: stored({ title: "forwarded" }, { kind: "agent", thread: null }) }
              ) as never;
            }),
        }),
        Layer.mock(FollowUps.FollowUps)({
          apply: ({ save: input }, actor) =>
            Effect.sync(() => {
              record({ input, actor });
              return input === undefined ? {} : { followUp: stored(input, actor) };
            }),
          search: () => Effect.succeed([{ followUp: searched, score: 1 }]),
          types: Effect.succeed([]),
          counts: Effect.succeed({ you: 1, ready: 0, check: 0, idea: 0, unsorted: 0, later: 0 }),
          map: Effect.succeed({ nodes: [{ id: "m2", label: "M2", kind: "host" }], edges: [] }),
        }),
      ),
    ),
    Layer.provide(Layer.succeed(McpInvocationContext.McpInvocationContext, scope)),
  );

const callTool = (
  name: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });
const callSave = (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
  callTool("follow_up_save", scope, args);

it.effect(
  "an agent away from the home forwards its follow-up with its thread as the origin",
  () => {
    const calls: Array<unknown> = [];
    const readThread = ThreadId.make("thread:tower-read");
    return Effect.all([
      callSave(agentOnTower, { title: "Check the M2 forwarder" }),
      // A thread it names lives on its own machine, so the forward says which one.
      callSave(agentOnTower, {
        title: "From a thread it read",
        fromThread: { threadId: readThread },
      }),
    ]).pipe(
      Effect.tap((results) =>
        Effect.sync(() => {
          expect(results.map((result) => result.isError)).not.toContain(true);
          // The home's answer carries no link of its own here; tower names the home.
          expect(results.map(linkOf)).toEqual([
            "[forwarded](t3-follow-up://env:srv-2/fu-1)",
            "[forwarded](t3-follow-up://env:srv-2/fu-1)",
          ]);
        }),
      ),
      Effect.andThen(
        Effect.sync(() =>
          expect(calls).toEqual([
            {
              tool: "follow_up_save",
              environmentId: home,
              params: {
                title: "Check the M2 forwarder",
                // The home cannot read tower's threads, so the title travels along.
                fromThread: { threadId, environmentId: peer, messageId, title: threadId },
              },
            },
            {
              tool: "follow_up_save",
              environmentId: home,
              params: {
                title: "From a thread it read",
                fromThread: { threadId: readThread, environmentId: peer, title: readThread },
              },
            },
          ]),
        ),
      ),
      Effect.provide(serve(agentOnTower, { followUpHome: home }, (entry) => calls.push(entry))),
    );
  },
);

it.effect("the home records a linked peer's thread as origin and actor", () => {
  const calls: Array<unknown> = [];
  return callSave(towerLinkOnHome, {
    title: "Check the M2 forwarder",
    fromThread: { threadId, environmentId: peer, messageId, title: "Tower work" },
  }).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        expect(result.isError).not.toBe(true);
        expect(linkOf(result)).toBe("[Check the M2 forwarder](t3-follow-up://env:srv-2/fu-1)");
      }),
    ),
    Effect.andThen(
      Effect.sync(() =>
        expect(calls).toEqual([
          {
            input: {
              title: "Check the M2 forwarder",
              origin: {
                environmentId: peer,
                threadId,
                messageId,
                quote: null,
                threadTitle: "Tower work",
              },
            },
            actor: { kind: "agent", thread: { environmentId: peer, threadId } },
          },
        ]),
      ),
    ),
    // The home may name itself, as every host in its space does.
    Effect.provide(serve(towerLinkOnHome, { followUpHome: home }, (entry) => calls.push(entry))),
  );
});

it.effect("an outside client, which cannot open follow-up links, gets none", () => {
  const outside: McpInvocationContext.McpInvocationScope = {
    ...towerLinkOnHome,
    client: {
      sessionId: "claude-desktop",
      label: "Claude",
      access: "full-access",
      hostedAppUrl: "https://app.t3.codes",
    },
  };
  return callSave(outside, { title: "Check the M2 forwarder" }).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        expect(result.isError).not.toBe(true);
        expect(linkOf(result)).toBeUndefined();
      }),
    ),
    Effect.provide(serve(outside, { followUpHome: home }, () => {})),
  );
});

it.effect("a sighting from a linked peer's thread names that thread", () => {
  const calls: Array<unknown> = [];
  return callSave(towerLinkOnHome, {
    id: "fu-1",
    seenAgain: "The forwarder check failed silently again.",
    fromThread: { threadId, environmentId: peer, messageId, title: "Tower work" },
  }).pipe(
    Effect.tap((result) => Effect.sync(() => expect(result.isError).not.toBe(true))),
    Effect.andThen(
      Effect.sync(() =>
        expect(calls).toEqual([
          {
            input: {
              id: "fu-1",
              seenAgain: {
                note: "The forwarder check failed silently again.",
                origin: {
                  environmentId: peer,
                  threadId,
                  messageId,
                  quote: null,
                  threadTitle: "Tower work",
                },
              },
            },
            actor: { kind: "agent", thread: { environmentId: peer, threadId } },
          },
        ]),
      ),
    ),
    Effect.provide(serve(towerLinkOnHome, { followUpHome: home }, (entry) => calls.push(entry))),
  );
});

it.effect("an agent's search gets short rows, and a peer gets whole ones to shorten itself", () => {
  const rowsOf = (result: { readonly structuredContent?: unknown }) =>
    (
      result.structuredContent as {
        followUps: ReadonlyArray<Record<string, unknown>>;
        map?: unknown;
      }
    ).followUps;
  const search = (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
    callTool("follow_ups", scope, args).pipe(
      Effect.provide(serve(scope, { followUpHome: home }, () => {})),
    );
  return Effect.all([
    search(agentOnHome, { query: "forwarder" }),
    search(agentOnHome, { query: "forwarder", full: true, includeMap: true }),
    search(towerLinkOnHome, { query: "forwarder" }),
    search(agentOnTower, { query: "forwarder" }),
  ]).pipe(
    Effect.tap(([short, whole, peer, forwarded]) =>
      Effect.sync(() => {
        for (const result of [short, forwarded]) {
          const [row] = rowsOf(result);
          expect(row).not.toHaveProperty("body");
          expect(row).not.toHaveProperty("sightings");
          expect(row).toMatchObject({ sightingCount: 2, lastSighting: sighting });
        }
        expect(short.structuredContent).not.toHaveProperty("map");
        for (const result of [whole, peer]) {
          expect(rowsOf(result)[0]).toMatchObject({
            body: searched.body,
            sightings: searched.sightings,
          });
        }
        expect(whole.structuredContent).toHaveProperty("map.nodes.0.id", "m2");
      }),
    ),
  );
});

it.effect("a sighting names the thread that ran into it, not the one fromThread names", () => {
  const calls: Array<{ readonly input?: { readonly seenAgain?: unknown } }> = [];
  return callSave(agentOnHome, {
    id: "fu-1",
    seenAgain: "Failed again.",
    fromThread: { threadId: ThreadId.make("thread:elsewhere") },
  }).pipe(
    Effect.andThen(
      Effect.sync(() =>
        expect(calls[0]?.input?.seenAgain).toEqual({
          note: "Failed again.",
          origin: { environmentId: home, threadId, messageId, quote: null, threadTitle: threadId },
        }),
      ),
    ),
    Effect.provide(
      serve(agentOnHome, { followUpHome: home }, (entry) => calls.push(entry as never)),
    ),
  );
});

it.effect("links leave as bare ids, which a home from before links understands", () => {
  const calls: Array<{ readonly params: Record<string, unknown> }> = [];
  const link = (id: string) => `[A title](t3-follow-up://${home}/${id})`;
  return callSave(agentOnTower, {
    environmentId: home,
    id: `t3-follow-up://${home}/fu-1`,
    parentId: link("fu-2"),
    dependsOn: [link("fu-3"), "fu-4"],
    links: [{ kind: "same as", target: { type: "followUp", followUpId: link("fu-5") } }],
  }).pipe(
    Effect.andThen(
      Effect.sync(() => {
        expect(calls[0]?.params).not.toHaveProperty("environmentId");
        expect(calls[0]?.params).toMatchObject({
          id: "fu-1",
          parentId: "fu-2",
          dependsOn: ["fu-3", "fu-4"],
          links: [{ kind: "same as", target: { type: "followUp", followUpId: "fu-5" } }],
        });
      }),
    ),
    Effect.provide(serve(agentOnTower, {}, (entry) => calls.push(entry as never))),
  );
});

const srv2 = descriptorOf(home, "srv-2");
const devHauke = descriptorOf("env:dev-hauke", "dev-hauke");
const devThread = ThreadId.make("thread:dev-work");
const agentOnDev: McpInvocationContext.McpInvocationScope = {
  ...agentOnTower,
  environmentId: devHauke.environmentId,
  thread: { ...agentOnTower.thread!, threadId: devThread },
};

/** A store and the thread reads the tools need, for one environment. */
const buildStore = Layer.build(
  Layer.mergeAll(
    FollowUps.layer.pipe(
      Layer.provide(Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void })),
      Layer.provide(SqlitePersistence.layerMemory),
    ),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
      getThreadRecords: () =>
        Effect.succeed({ runs: [{ id: runId, userMessageId: messageId }] } as never),
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-follow-up-homes-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  ),
);

/** dev-hauke keeps its own follow-ups and links to srv-2, which keeps others, over real `/mcp`. */
const twoHomes = (access: AuthMcpClientAccess = "full-access") =>
  Effect.gen(function* () {
    const tools = McpHttpServer.toolkitRegistration(FollowUpsToolkit, FollowUpHandlers.layer);
    const there = yield* buildStore;
    const here = yield* buildStore;
    const b = yield* servePeer(
      srv2,
      tools.pipe(
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.succeedContext(there)),
      ),
    );
    const linking = yield* Layer.build(layerLinkingEnvironment(devHauke));
    yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b, access);
    const server = yield* Layer.build(
      tools.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(PeerForwarding.layer),
        Layer.provide(Layer.succeedContext(linking)),
        Layer.provide(Layer.succeedContext(here)),
        Layer.fresh,
      ),
    );
    const write = (store: Context.Context<FollowUps.FollowUps>, title: string) =>
      Context.get(store, FollowUps.FollowUps).save(
        { title, lane: "ready", summary: "Plain words.", next: "The next step." },
        { kind: "agent", thread: null },
      );
    return {
      b,
      there: yield* write(there, "Kept by srv-2"),
      here: yield* write(here, "Kept by dev-hauke"),
      read: (id: FollowUpId) =>
        Context.get(there, FollowUps.FollowUps)
          .search({ ids: [id] })
          .pipe(Effect.map((matches) => matches[0]!.followUp)),
      call: (name: string, args: Record<string, unknown>) =>
        callTool(name, agentOnDev, args).pipe(
          Effect.provideContext(server),
          Effect.map((result) => ({
            text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
            isError: result.isError === true,
            structured: result.structuredContent as {
              readonly followUps: ReadonlyArray<FollowUp>;
              readonly notFound?: string;
            },
          })),
        ),
    };
  });

const srv2Link = (id: string) => `t3-follow-up://${home}/${id}`;

it.effect("an agent reads, updates and closes a follow-up that another home keeps", () =>
  Effect.gen(function* () {
    const { there, here, read, call } = yield* twoHomes();

    const byId = yield* call("follow_ups", { environmentId: home, ids: [there.id] });
    const byLink = yield* call("follow_ups", { ids: [`[Any title](${srv2Link(there.id)})`] });
    for (const { structured } of [byId, byLink]) {
      expect(structured.followUps).toMatchObject([
        { id: there.id, link: `[Kept by srv-2](${srv2Link(there.id)})` },
      ]);
      expect(structured.notFound).toBeUndefined();
    }

    expect(
      yield* call("follow_up_save", { id: srv2Link(there.id), seenAgain: "Seen on dev-hauke." }),
    ).toMatchObject({ isError: false });
    expect(
      yield* call("follow_up_save", {
        environmentId: home,
        id: there.id,
        status: "done",
        result: "Fixed.",
      }),
    ).toMatchObject({ isError: false });
    expect(yield* read(there.id)).toMatchObject({
      status: "done",
      result: "Fixed.",
      sightings: [
        {
          note: "Seen on dev-hauke.",
          origin: { environmentId: devHauke.environmentId, threadId: devThread },
        },
      ],
    });

    // Without a home, a call stays in this environment's store.
    const own = yield* call("follow_ups", { query: "kept" });
    expect(own.structured.followUps.map((row) => row.id)).toEqual([here.id]);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an id the asked home lacks names that home, and homes are never mixed", () =>
  Effect.gen(function* () {
    const { there, here, read, call } = yield* twoHomes();

    const hereOnly = yield* call("follow_ups", { ids: [there.id, here.id] });
    expect(hereOnly.structured.followUps.map((row) => row.id)).toEqual([here.id]);
    expect(hereOnly.structured.notFound).toContain(
      `${devHauke.environmentId} (this environment) has no ${there.id}.`,
    );
    const thereOnly = yield* call("follow_ups", { environmentId: home, ids: [here.id] });
    expect(thereOnly.structured.notFound).toContain(`srv-2 (${home}) has no ${here.id}.`);

    const saved = yield* call("follow_up_save", { id: there.id, status: "done" });
    expect(saved).toMatchObject({ isError: true });
    expect(saved.text).toContain(
      `Follow-up home ${devHauke.environmentId} (this environment): There is no`,
    );
    const savedThere = yield* call("follow_up_save", {
      environmentId: home,
      id: here.id,
      next: "x",
    });
    expect(savedThere).toMatchObject({ isError: true });
    expect(savedThere.text).toContain(`Follow-up home srv-2 (${home}): There is no`);

    // A parent without children is there; one this home lacks is not an empty list.
    const childless = yield* call("follow_ups", { parentId: here.id });
    expect(childless.structured.notFound).toBeUndefined();
    for (const args of [{ parentId: there.id }, { environmentId: home, parentId: here.id }]) {
      const children = yield* call("follow_ups", args);
      expect(children.structured.notFound).toContain(`has no ${args.parentId}.`);
    }

    const mixed = yield* call("follow_up_save", {
      id: srv2Link(there.id),
      dependsOn: [`t3-follow-up://${devHauke.environmentId}/${here.id}`],
    });
    expect(mixed).toMatchObject({ isError: true });
    expect((yield* read(there.id)).dependsOn).toEqual([]);

    // A new follow-up stays home: a loose link to another home refuses it instead of moving it.
    const fresh = { title: "Work matter", lane: "ready", summary: "Plain words.", next: "Do it." };
    const moved = yield* call("follow_up_save", {
      ...fresh,
      links: [{ kind: "came from", target: { type: "followUp", followUpId: srv2Link(there.id) } }],
    });
    expect(moved).toMatchObject({ isError: true });
    const part = yield* call("follow_up_save", { ...fresh, parentId: srv2Link(there.id) });
    expect(part.isError).toBe(false);
    expect((yield* read(there.id)).childCounts.total).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a home that does not answer is an error with its name", () =>
  Effect.gen(function* () {
    const { b, there, call } = yield* twoHomes();
    // Its address no longer answers as srv-2.
    yield* Ref.set(b.descriptor, descriptorOf("env:other", "Other"));
    const failed = yield* call("follow_ups", { ids: [srv2Link(there.id)] });
    expect(failed).toMatchObject({ isError: true });
    expect(failed.text).toContain(`Follow-up home srv-2 (${home}):`);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a read-only link reads the other home's follow-ups but saves nothing there", () =>
  Effect.gen(function* () {
    const { there, read, call } = yield* twoHomes("read-only");
    const found = yield* call("follow_ups", { ids: [srv2Link(there.id)] });
    expect(found.structured.followUps.map((row) => row.id)).toEqual([there.id]);
    const saved = yield* call("follow_up_save", { id: srv2Link(there.id), status: "done" });
    expect(saved).toMatchObject({ isError: true });
    expect(saved.text).toContain("read-only access");
    expect((yield* read(there.id)).status).toBe("open");
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
