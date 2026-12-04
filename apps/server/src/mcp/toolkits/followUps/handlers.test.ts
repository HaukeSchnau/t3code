import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type FollowUp,
  type FollowUpActor,
  FollowUpId,
  type FollowUpSaveInput,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import { ServerConfig } from "../../../config.ts";
import * as FollowUps from "../../../followUps/FollowUps.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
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
