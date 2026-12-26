import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as AgentWatches from "../../../watches/AgentWatches.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    AgentWatches.AgentWatches,
  ],
};

const WatchTool = Tool.make("t3_watch", {
  ...shared,
  description:
    "Wait for something without spending tokens. T3 Code keeps watching after your turn ends and across server restarts, then wakes this thread with a notification: it starts the thread when idle and queues behind an active turn. " +
    'create: `source` {type:"thread",threadId,runId?} fires once when that run completes, fails, is interrupted, or is cancelled, in any project. Use it to be woken by a thread you started with t3_thread_launch: pass the runId it returned (t3_thread_send and delegate_task return run ids too); a run that already finished fires at once. Without runId it follows the active run, else the next queued run, else the latest run, else the thread\'s first run. ' +
    '`source` {type:"command",command,cwd?} runs a long-lived shell command on the server in this thread\'s workspace (cwd is relative to it). Each burst of stdout/stderr lines wakes you with those lines; a burst identical to the previous one is skipped, so print only lines worth waking for. When the command exits the watch closes and wakes you once more with the exit status. Command watches need a full-access thread. ' +
    '`deadline` (ISO date-time or a duration such as "30 minutes") is when you expect it to be done: if the watch has not fired by then, it closes and wakes you. A delegated child\'s task stays open while it watches; there the default is 4 hours. ' +
    "list: this thread's watches, newest first; closed ones only with `includeClosed`. cancel: `watchId`; a command watch stops its command, and a closed watch returns unchanged.",
  parameters: Schema.Struct({
    action: Schema.Literals(["create", "list", "cancel"]),
    source: Schema.optional(AgentWatches.WatchSourceInput),
    label: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
    deadline: Schema.optional(Schema.String),
    includeClosed: Schema.optional(Schema.Boolean),
    watchId: Schema.optional(AgentWatches.WatchId),
  }),
  success: Schema.Union([
    AgentWatches.AgentWatch,
    Schema.Struct({ watches: Schema.Array(AgentWatches.AgentWatch) }),
  ]),
})
  .annotate(Tool.Title, "Watch and wake this thread")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const WatchToolkit = Toolkit.make(WatchTool);
