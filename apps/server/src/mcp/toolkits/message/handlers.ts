import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { threadManagementFailure } from "../../OrchestratorMcpService.ts";
import { newCommandId } from "../../threadAccess.ts";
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
      const options = new Map(
        (input.options ?? []).map((option) => {
          const label = oneLine(option.label);
          return [
            label,
            { ...option, label, description: oneLine(option.description) || undefined },
          ] as const;
        }),
      );
      options.delete("");
      const { askId, openAsks, answers } = yield* threads
        .declareAsk({
          threadId: thread.threadId,
          commandId: yield* newCommandId(),
          ask: input.ask === undefined ? undefined : oneLine(input.ask),
          header: oneLine(input.header ?? "") || undefined,
          background: input.background?.trim() || undefined,
          options: [...options.values()],
          multiSelect: input.multiSelect,
          askId: input.askId,
          answered: input.answered,
        })
        .pipe(Effect.mapError(threadManagementFailure));
      return {
        ...(askId === undefined ? {} : { askId }),
        openAsks: openAsks.map(({ id, text }) => ({ askId: id, text })),
        ...(answers.length === 0 ? {} : { answeredAsks: answers }),
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
