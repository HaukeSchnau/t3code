// oxlint-disable effecttsgo/node-builtin-import -- Task World MCP tests create disposable temp worlds.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorldHandlers from "./handlers.ts";
import { WorldToolkit } from "./tools.ts";

const FIXED_EPOCH_MS = 1_700_000_000_000;

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "world-toolkit-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "world-toolkit-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

describe("WorldToolkit", () => {
  const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-world-mcp-test-"));
  const worldsDir = NodePath.join(tmpRoot, "worlds");
  const taskWorldDir = NodePath.join(worldsDir, "billing-v2");
  NodeFS.mkdirSync(taskWorldDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(taskWorldDir, "world.toml"),
    'version = 1\nslug = "billing-v2"\narea = "schnau"\n',
  );

  // Portable stub world CLI exercising JSON protocol + arguments end-to-end.
  const stubBin = NodePath.join(tmpRoot, "world-stub.mjs");
  NodeFS.writeFileSync(
    stubBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const cmd = args[0];
const sep = args.indexOf("--");
const positional = sep >= 0 ? args.slice(sep + 1) : [];
if (cmd === "add") {
  const worldIdx = args.indexOf("--world");
  const dirIdx = args.indexOf("--dir");
  const worldDir = args[worldIdx + 1];
  const repo = positional[0];
  const dir = dirIdx >= 0 ? args[dirIdx + 1] : repo.split("/").pop();
  process.stdout.write(JSON.stringify({
    world: worldDir,
    repos: [{ name: repo, dir, branch: "main", baseCommit: "abc1234" }],
  }));
} else if (cmd === "status") {
  const worldDir = positional[0];
  process.stdout.write(JSON.stringify({
    slug: "billing-v2",
    area: "schnau",
    path: worldDir,
    repos: [{ name: "git.schnau.dev/schnau/t3code", dir: "t3code", dirty: 2, unpushedGit: 1, unpushedJj: 0, worktrees: ["w1"], lostOnTeardown: true }],
    notesDirty: 0,
    notesAhead: 0,
    lostOnTeardown: true,
  }));
} else if (cmd === "ls") {
  process.stdout.write(JSON.stringify([
    { version: 1, slug: "billing-v2", area: "schnau", originDir: ${JSON.stringify(taskWorldDir)}, repos: [{ name: "git.schnau.dev/schnau/t3code", dir: "t3code", branch: "main", baseCommit: "abc1234" }] },
    { version: 1, slug: "other-area", area: "buildlinx", originDir: "/tmp/other", repos: [] },
  ]));
} else {
  process.stderr.write("unexpected cmd: " + cmd);
  process.exit(1);
}
`,
    { mode: 0o755 },
  );

  afterAll(() => {
    NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const makeServerLayer = (
    worktreePath: string | null,
    modes: {
      readonly runtimeMode?: "full-access" | "approval-required";
      readonly interactionMode?: "default" | "plan";
    } = {},
  ) => {
    const projectionsLayer = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed({
          ...McpToolAccessTestkit.liveThreadShell(threadId, modes),
          worktreePath,
        }),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);
    const settingsLayer = ServerSettings.layerTest({
      worlds: {
        schnau: {
          title: "Schnau",
          path: "/home/test/Schnau",
          mounts: [],
          mode: "task",
          worldsDir,
        },
      },
    });
    return McpHttpServer.toolkitRegistration(WorldToolkit, WorldHandlers.layer).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(projectionsLayer),
      Layer.provide(settingsLayer),
      Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      Layer.provide(ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer))),
    );
  };

  const threadScope = (threadId = "thread-world-1"): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("env-test"),
    capabilities: new Set(["orchestration"]),
    issuedAt: FIXED_EPOCH_MS,
    requestNamespace: "test",
    thread: {
      threadId: ThreadId.make(threadId),
      providerSessionId: "session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    taskWorlds: true,
  });

  const callTool = (
    name: string,
    args: Record<string, unknown>,
    scope: McpInvocationContext.McpInvocationScope = threadScope(),
  ) =>
    McpServer.McpServer.pipe(
      Effect.flatMap((server) => server.callTool({ name, arguments: args })),
      Effect.map(({ content, isError }) => ({
        isError: isError === true,
        payload: JSON.parse(
          content.map((part) => (part.type === "text" ? part.text : "")).join(""),
        ) as unknown,
      })),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );

  it.effect("runs world_add, world_status, and world_list for a Task World thread", () =>
    Effect.gen(function* () {
      const added = yield* callTool("world_add", { repo: "git.schnau.dev/schnau/t3code" });
      expect(added.isError).toBe(false);
      expect(added.payload).toEqual({
        world: taskWorldDir,
        name: "git.schnau.dev/schnau/t3code",
        dir: "t3code",
        path: NodePath.join(taskWorldDir, "t3code"),
        branch: "main",
        baseCommit: "abc1234",
      });

      const status = yield* callTool("world_status", {});
      expect(status.isError).toBe(false);
      expect(status.payload).toMatchObject({
        slug: "billing-v2",
        area: "schnau",
        path: taskWorldDir,
        lostOnTeardown: true,
      });

      const listed = yield* callTool("world_list", { area: "schnau" });
      expect(listed.isError).toBe(false);
      expect(listed.payload).toEqual({
        worlds: [
          {
            slug: "billing-v2",
            area: "schnau",
            path: taskWorldDir,
            repos: [{ name: "git.schnau.dev/schnau/t3code", dir: "t3code" }],
          },
        ],
      });
    }).pipe(
      Effect.provide(makeServerLayer(taskWorldDir)),
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        T3CODE_WORLD_BINARY: stubBin,
      }),
    ),
  );

  it.effect("returns invalid_request when called from a thread outside any Task World", () =>
    Effect.gen(function* () {
      const result = yield* callTool("world_add", { repo: "t3code" });
      expect(result.isError).toBe(true);
      expect(result.payload).toMatchObject({ code: "invalid_request" });
    }).pipe(
      Effect.provide(makeServerLayer(NodePath.join(tmpRoot, "plain-project"))),
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        T3CODE_WORLD_BINARY: stubBin,
      }),
    ),
  );

  it.effect("refuses world_add in plan mode or targeting another Task World", () =>
    Effect.gen(function* () {
      const otherWorld = NodePath.join(worldsDir, "other-world");
      NodeFS.mkdirSync(otherWorld, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(otherWorld, "world.toml"),
        'version = 1\nslug = "other-world"\narea = "schnau"\n',
      );
      const crossWorld = yield* callTool("world_add", { repo: "t3code", worldDir: otherWorld });
      expect(crossWorld.isError).toBe(true);
      expect(crossWorld.payload).toMatchObject({ code: "invalid_request" });
    }).pipe(
      Effect.provide(makeServerLayer(taskWorldDir)),
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        T3CODE_WORLD_BINARY: stubBin,
      }),
    ),
  );

  it.effect("refuses world_add when the calling thread is in plan mode", () =>
    Effect.gen(function* () {
      const planResult = yield* callTool("world_add", { repo: "t3code" });
      expect(planResult.isError).toBe(true);
      expect(planResult.payload).toMatchObject({ code: "invalid_request" });
    }).pipe(
      Effect.provide(makeServerLayer(taskWorldDir, { interactionMode: "plan" })),
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        T3CODE_WORLD_BINARY: stubBin,
      }),
    ),
  );
});
