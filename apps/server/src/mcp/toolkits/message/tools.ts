import {
  OrchestratorMcpFailure,
  THREAD_ASK_OPTION_MAX_LENGTH,
  THREAD_ASK_OPTIONS_MAX,
  THREAD_ASK_TEXT_MAX_LENGTH,
  THREAD_ASK_WHY_MAX_LENGTH,
  ThreadAskId,
} from "@t3tools/contracts";
import { SEND_TO_USER_MAX_LENGTH, SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Claude 5.1+ returns text written before a tool call only as a short summary; tool input arrives intact.
// It affects only the caller's thread, so read-only sandboxes and plan mode may use it.
const SendToUserTool = Tool.make(SEND_TO_USER_TOOL_NAME, {
  description:
    "Show the user a Markdown message in this thread, exactly as written, before your turn ends. Use it for content the user must read in full mid-turn, such as a draft, a code block, or what a question you are about to ask refers to. Don't repeat it in your reply.",
  parameters: Schema.Struct({
    message: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SEND_TO_USER_MAX_LENGTH),
    ).annotate({ description: "Markdown, shown verbatim." }),
  }),
  success: Schema.Struct({
    sentMessage: Schema.String,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Send a message to the user")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  // Claude Code defers MCP tools behind ToolSearch; Anthropic says to declare this from the first request.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

// Like send_to_user, it touches only the caller's thread, so read-only sandboxes and plan mode may ask.
const AskAndContinueTool = Tool.make("ask_and_continue", {
  description:
    "Ask the user for a decision, approval or action without waiting: it shows under Needs you and alerts them, this returns at once, and their reply comes as a message. For when you can go on with other work or wait for other agents. When you can't go on without the answer, use your question tool. Never raise the same thing twice; `openAsks` lists what still waits, `answeredAsks` answers whose message has yet to reach you. Withdraw an ask that became moot.",
  parameters: Schema.Struct({
    ask: Schema.String.check(Schema.isMaxLength(THREAD_ASK_TEXT_MAX_LENGTH)).annotate({
      description:
        'One line for someone who has not read the thread: what to decide or do. "" with `askId` withdraws that ask.',
    }),
    options: Schema.optional(
      Schema.Array(Schema.String.check(Schema.isMaxLength(THREAD_ASK_OPTION_MAX_LENGTH)))
        .check(Schema.isMaxLength(THREAD_ASK_OPTIONS_MAX))
        .annotate({ description: "The choices, each a short reply the user can send." }),
    ),
    why: Schema.optional(
      Schema.String.check(Schema.isMaxLength(THREAD_ASK_WHY_MAX_LENGTH)).annotate({
        description: "One line: what is blocked or at stake.",
      }),
    ),
    askId: Schema.optional(
      ThreadAskId.annotate({
        description: "An open ask to change: replaces its text, options and why.",
      }),
    ),
  }),
  success: Schema.Struct({
    askId: ThreadAskId,
    openAsks: Schema.Array(Schema.Struct({ askId: ThreadAskId, text: Schema.String })),
    answeredAsks: Schema.optional(
      Schema.Array(
        Schema.Struct({ askId: ThreadAskId, text: Schema.String, answer: Schema.String }),
      ),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Ask the user and continue")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const MessageToolkit = Toolkit.make(SendToUserTool, AskAndContinueTool);
