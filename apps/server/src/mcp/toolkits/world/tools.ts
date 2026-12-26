import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectionStore.ProjectionStoreV2,
    ThreadManagementService.ThreadManagementService,
    ServerSettings.ServerSettingsService,
    ProcessRunner.ProcessRunner,
  ],
};

const WorldDir = Schema.optional(
  Schema.NonEmptyString.annotate({
    description: "Task World directory. Defaults to the calling thread's Task World.",
  }),
);

const WorldAddTool = Tool.make("world_add", {
  ...shared,
  description:
    "Check out a repository from the read-only catalog into the current Task World so you can edit it. Accepts a full name (e.g. `github.com/owner/repo`) or short basename.",
  parameters: Schema.Struct({
    repo: Schema.NonEmptyString,
    dir: Schema.optional(
      Schema.NonEmptyString.annotate({
        description: "Optional relative checkout directory inside the Task World.",
      }),
    ),
    worldDir: WorldDir,
  }),
  success: Schema.Struct({
    world: Schema.String,
    name: Schema.String,
    dir: Schema.String,
    path: Schema.String,
    branch: Schema.String,
    baseCommit: Schema.String,
  }),
})
  .annotate(Tool.Title, "Check out repository into Task World")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutTaskWorlds);

const WorldStatusTool = Tool.make("world_status", {
  ...shared,
  description:
    "Show checked-out repositories, dirty files, unpushed commits, and active worker worktrees in the current Task World.",
  parameters: Schema.Struct({ worldDir: WorldDir }),
  success: Schema.Struct({
    slug: Schema.String,
    area: Schema.String,
    path: Schema.String,
    lostOnTeardown: Schema.Boolean,
    repos: Schema.Array(
      Schema.Struct({
        repo: Schema.String,
        dir: Schema.String,
        dirty: Schema.Number,
        commits: Schema.Number,
        worktrees: Schema.optional(Schema.Array(Schema.String)),
        lostOnTeardown: Schema.Boolean,
        error: Schema.optional(Schema.String),
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Task World status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutTaskWorlds);

const WorldListTool = Tool.make("world_list", {
  ...shared,
  description: "List existing Task Worlds and their checked-out repositories.",
  parameters: Schema.Struct({
    area: Schema.optional(
      Schema.NonEmptyString.annotate({ description: "Filter by area ID (e.g. `schnau`)." }),
    ),
  }),
  success: Schema.Struct({
    worlds: Schema.Array(
      Schema.Struct({
        slug: Schema.String,
        area: Schema.String,
        path: Schema.String,
        repos: Schema.Array(Schema.Struct({ name: Schema.String, dir: Schema.String })),
      }),
    ),
  }),
})
  .annotate(Tool.Title, "List Task Worlds")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutTaskWorlds);

export const WorldToolkit = Toolkit.make(WorldAddTool, WorldStatusTool, WorldListTool);
