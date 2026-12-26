import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { SEND_TO_USER_MAX_LENGTH, SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import {
  THREAD_ASK_OPTION_MAX_LENGTH,
  THREAD_ASK_OPTIONS_MAX,
  THREAD_ASK_TEXT_MAX_LENGTH,
  THREAD_ASK_WHY_MAX_LENGTH,
  THREAD_ASK_HEADER_MAX_LENGTH,
  THREAD_ASK_OPTION_DESCRIPTION_MAX_LENGTH,
} from "@t3tools/contracts/threadAsks";
import { ThreadAskId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as SecureRandom from "effect/crypto/SecureRandom";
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
    "Ask the user for a decision, approval or action without waiting: it alerts them, and their reply comes as a message. For when you can go on or wait for other agents. Else use your question tool. Never raise the same thing twice; `openAsks` lists what still waits, `answeredAsks` answers whose message has yet to reach you. Withdraw an ask that became moot.",
  parameters: Schema.Struct({
    ask: Schema.optional(
      Schema.String.check(Schema.isMaxLength(THREAD_ASK_TEXT_MAX_LENGTH)).annotate({
        description:
          'The full question, for someone who has not read the thread. "" with `askId` withdraws that ask.',
      }),
    ),
    header: Schema.optional(
      Schema.String.check(Schema.isMaxLength(THREAD_ASK_HEADER_MAX_LENGTH)).annotate({
        description: "Required to ask: one or two words.",
      }),
    ),
    background: Schema.optional(
      Schema.String.check(Schema.isMaxLength(THREAD_ASK_WHY_MAX_LENGTH)).annotate({
        description: "Required to ask: what this is about, and what happens until they answer.",
      }),
    ),
    options: Schema.optional(
      Schema.Array(
        Schema.Struct({
          label: Schema.String.check(Schema.isMaxLength(THREAD_ASK_OPTION_MAX_LENGTH)),
          description: Schema.String.check(
            Schema.isMaxLength(THREAD_ASK_OPTION_DESCRIPTION_MAX_LENGTH),
          ).annotate({ description: "What happens if they pick it." }),
          recommended: Schema.optional(Schema.Boolean),
        }),
      ).check(Schema.isMaxLength(THREAD_ASK_OPTIONS_MAX)),
    ),
    askId: Schema.optional(
      ThreadAskId.annotate({
        description: "Replaces that open ask.",
      }),
    ),
    answered: Schema.optional(
      Schema.Array(ThreadAskId).annotate({
        description:
          "Closes the asks a user's message answered, a page's too. No message closes one by itself. Works without `ask`.",
      }),
    ),
  }),
  success: Schema.Struct({
    askId: Schema.optional(ThreadAskId),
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
