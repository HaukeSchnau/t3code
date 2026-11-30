import {
  NEEDS_YOU_SEND_BUSY,
  needsYouDeckKey,
} from "@t3tools/client-runtime/state/needs-you-triage";
import { ComposerContextId, EnvironmentId, ThreadAskId, ThreadId } from "@t3tools/contracts";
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
      triage: "1",
      askId: ask.id,
      askText: ask.text,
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

  it("gives a page opened from triage without its ask no send, which would go out unbound", () => {
    const bridge = htmlRenderRouteBridge({
      environmentId: "environment-3",
      threadId: "thread-3",
      renderId: "page-3",
      triage: "1",
    });
    expect(bridge?.renderId).toBe("page-3");
    expect(bridge?.send).toBeUndefined();
  });

  it("binds a send from a page opened on a triage card to the ask the reader saw", async () => {
    const bridge = htmlRenderRouteBridge({
      environmentId: "environment-2",
      threadId: "thread-2",
      renderId: "page-2",
      triage: "1",
      askId: "page:page-2",
      askText: "Pick a layout",
    });
    await bridge?.send?.({
      text: "Stepper",
      context: {
        version: 1,
        records: [
          {
            version: 1,
            kind: "html-render",
            contextId: ComposerContextId.make("html-render_page-2"),
            label: "From Layouts",
            renderId: "page-2",
            title: "Layouts",
          },
        ],
      },
    });
    const queued = appAtomRegistry.get(outbox.manager.queuedMessagesByThreadKeyAtom);
    const sent = Object.values(queued)
      .flat()
      .find((message) => message.threadId === "thread-2");
    expect(sent?.context?.records.map((record) => record.kind)).toEqual(["html-render", "ask"]);
    expect(sent?.context?.records[1]).toMatchObject({
      askId: "page:page-2",
      text: "Pick a layout",
    });
  });
});
