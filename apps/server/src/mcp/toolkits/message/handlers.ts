import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { newCommandId, unavailable } from "../../threadAccess.ts";
import { MessageToolkit } from "./tools.ts";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const handlers = {
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.succeed({
      sentMessage: input.message,
      message: "Shown to the user. Don't repeat it.",
    }),
  ),
  ask_and_continue: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "ask_and_continue");
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const options = new Set((input.options ?? []).map(oneLine).filter((option) => option !== ""));
      const { askId, openAsks } = yield* threads
        .declareAsk({
          threadId: thread.threadId,
          commandId: yield* newCommandId(),
          ask: oneLine(input.ask),
          options: [...options],
          why: oneLine(input.why ?? "") || undefined,
          askId: input.askId,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementAskRejectedError"
              ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
              : unavailable(),
          ),
        );
      return { askId, openAsks: openAsks.map(({ id, text }) => ({ askId: id, text })) };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
