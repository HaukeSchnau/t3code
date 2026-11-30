import { ComposerContextId, EnvironmentId, ThreadAskId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  addToast: vi.fn(),
  connected: [] as Array<string>,
}));

vi.mock("~/durableCommandOutbox", () => ({ enqueueComposerSend: vi.fn(async () => undefined) }));
vi.mock("~/state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("~/state/presentation", () => ({
  environmentSummaries: { connectedEnvironmentIdsAtom: "connected" },
}));
vi.mock("~/rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => mocks.connected } }));
vi.mock("../ui/toast", () => ({ toastManager: { add: mocks.addToast } }));

import { enqueueComposerSend } from "~/durableCommandOutbox";

import { replyToAsk } from "./askReply";

const environmentId = EnvironmentId.make("environment-1");
const threadRef = { environmentId, threadId: ThreadId.make("thread-1") };
const thread = {
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  openAsks: [],
} as never;
const ended = { id: ThreadAskId.make("turn_end:run-1"), text: "Approve the release?" };

describe("replyToAsk", () => {
  beforeEach(() => mocks.addToast.mockClear());

  it("says a reply to an ended ask is queued while offline, and leaves the rest to the stamp", async () => {
    mocks.connected = [];
    await replyToAsk(threadRef, thread, ended, "Yes");
    expect(mocks.addToast.mock.calls[0]?.[0].title).toBe("Queued as the answer to an older ask");
    // Online, the server's stamp on the delivered reply decides; the client's guess may be stale.
    mocks.connected = [environmentId];
    await replyToAsk(threadRef, thread, ended, "Yes");
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
  });

  it("keeps a page's own context beside the ask its send answers", async () => {
    mocks.connected = [environmentId];
    const page = {
      version: 1 as const,
      kind: "html-render" as const,
      contextId: ComposerContextId.make("html-render_layouts"),
      label: "From Layouts",
      renderId: "layouts",
      title: "Layouts",
    };
    await replyToAsk(threadRef, thread, ended, "Stepper", { version: 1, records: [page] });
    const sent = vi.mocked(enqueueComposerSend).mock.calls.at(-1)?.[0];
    expect(sent?.context?.records.map((record) => record.kind)).toEqual(["html-render", "ask"]);
    expect(sent?.context?.records[1]).toMatchObject({ askId: ended.id });
  });
});
