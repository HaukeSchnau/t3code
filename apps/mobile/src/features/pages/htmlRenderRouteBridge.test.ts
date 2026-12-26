import {
  NEEDS_YOU_SEND_BUSY,
  needsYouDeckKey,
} from "@t3tools/client-runtime/state/needs-you-triage";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { EnvironmentId, ThreadAskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

const outbox = vi.hoisted(() => ({
  manager: null as unknown as ReturnType<
    typeof import("../../state/thread-outbox-manager").createThreadOutboxManager
  >,
}));

vi.mock("../../state/thread-outbox", async () => {
  const { createThreadOutboxManager } = await import("../../state/thread-outbox-manager");
  const { appAtomRegistry } = await import("../../state/atom-registry");
  outbox.manager = createThreadOutboxManager({
    registry: appAtomRegistry,
    storage: {
      load: async () => ({ messages: [], errors: [] }),
      write: async () => undefined,
      remove: async () => undefined,
    },
  });
  return {
    threadOutboxManager: outbox.manager,
    enqueueThreadOutboxMessage: (
      message: Parameters<typeof outbox.manager.enqueue>[0],
    ): Promise<void> => outbox.manager.enqueue(message),
  };
});

import { appAtomRegistry } from "../../state/atom-registry";
import { replyToAsk, triageDrafts } from "../needs-you/triageSession";
import { htmlRenderRouteBridge } from "./htmlRenderRouteBridge";

describe("htmlRenderRouteBridge", () => {
  it("holds a page expanded from a triage card behind the card's queued reply", async () => {
    const thread = {
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
    };
    const key = needsYouDeckKey({ environmentId: thread.environmentId, id: thread.threadId });
    const ask = { id: ThreadAskId.make("page:page-1"), text: "Ship it?" };
    await triageDrafts.send(key, () => replyToAsk(thread, ask, "Ship it"));

    const bridge = htmlRenderRouteBridge({
      environmentId: "environment-1",
      threadId: "thread-1",
      renderId: "page-1",
      attachmentId: "page-1-v2",
      triage: "1",
    });
    await expect(
      bridge?.send?.({ text: "Approve", context: { version: 1, records: [] } }),
    ).rejects.toThrow(NEEDS_YOU_SEND_BUSY);
    expect(
      Object.values(appAtomRegistry.get(outbox.manager.queuedMessagesByThreadKeyAtom))
        .flat()
        .map((message) => message.text),
    ).toEqual([expect.stringContaining("Ship it")]);
  });

  it("names the version shown, from triage or not, and leaves the ask to the server", async () => {
    const params = {
      environmentId: "environment-2",
      threadId: "thread-2",
      renderId: "page-2",
      attachmentId: "page-2-v3",
    };
    // Outside triage, the page queues its own sends; the host names this version on each.
    expect(htmlRenderRouteBridge(params)).toMatchObject({
      attachmentId: "page-2-v3",
      send: undefined,
    });
    const triage = htmlRenderRouteBridge({ ...params, triage: "1" });
    expect(triage?.attachmentId).toBe("page-2-v3");
    const record = {
      version: 1 as const,
      kind: "html-render" as const,
      contextId: ComposerContextId.make("html-render_page-2"),
      label: "From Layouts",
      renderId: "page-2",
      title: "Layouts",
      versionId: "page-2-v3",
    };
    await triage?.send?.({ text: "Stepper", context: { version: 1, records: [record] } });
    const sent = Object.values(appAtomRegistry.get(outbox.manager.queuedMessagesByThreadKeyAtom))
      .flat()
      .find((message) => message.threadId === "thread-2");
    expect(sent?.context?.records).toEqual([record]);
  });
});
