import {
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadAskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { askReplyMessage } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";
import { acceptShownEntries, type DurableComposerEntry } from "./durableCommandOutbox";
import { pendingAskReplies } from "./state/needsYou";

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");

describe("acceptShownEntries", () => {
  it("reports a reply to an ask the server shows though its acknowledgement was lost", () => {
    const bound = askReplyMessage(
      { id: ThreadAskId.make("turn_end:run-1"), text: "Approve the release?" },
      "Yes",
    );
    const entry = (messageId: string): DurableComposerEntry => ({
      id: 1,
      enqueuedAt: 0,
      state: { _tag: "Pending" },
      command: {
        environmentId,
        threadId,
        commandId: CommandId.make(`command-${messageId}`),
        messageId: MessageId.make(messageId),
        createdAt: "2026-11-20T10:00:00.000Z",
        ...bound,
        attachments: [],
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        dispatchMode: "queue",
        titleSeed: "Yes",
        inheritThreadSettings: true,
      },
    });

    expect(acceptShownEntries([entry("shown"), entry("waiting")], new Set(["shown"]))).toBe(1);
    expect(pendingAskReplies.getSnapshot()).toEqual([
      { environmentId, threadId, messageId: "shown", ...bound },
    ]);
  });
});
