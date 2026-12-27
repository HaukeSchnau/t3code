import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadAskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadAsk } from "@t3tools/contracts/threadAsks";
import { askRepliesMessage } from "@t3tools/shared/composerContextReferences";
import type { QueuedThreadMessage } from "./thread-outbox-model";

const state = vi.hoisted(() => ({
  dispatching: {} as Record<string, true>,
  held: {} as Record<string, true>,
  draft: {
    text: "Existing draft",
    attachments: [] as { id: string }[],
    freshContext: undefined as boolean | undefined,
  },
  confirm: vi.fn(async () => true),
  remove: vi.fn(async () => true),
  flush: vi.fn(async () => {}),
}));
vi.mock("./atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: string) => (atom === "dispatching" ? state.dispatching : state.held),
  },
}));
vi.mock("./use-thread-outbox", () => ({
  dispatchingQueuedMessageIdsAtom: "dispatching",
  editingQueuedMessageIdsAtom: "editing",
  holdEditingQueuedMessage: (id: string) => {
    state.held[id] = true;
  },
  releaseEditingQueuedMessage: (id: string) => {
    delete state.held[id];
  },
}));
vi.mock("./thread-outbox", () => ({
  confirmThreadOutboxMessageQueued: state.confirm,
  threadOutboxRevision: () => 1,
}));
vi.mock("./thread-outbox-removal", () => ({ removeThreadOutboxMessage: state.remove }));
vi.mock("./use-composer-drafts", () => ({
  waitForComposerDraftsLoaded: async () => {},
  getComposerDraftSnapshot: () => state.draft,
  mergeComposerDraftContent: async (_key: string, message: QueuedThreadMessage) => {
    state.draft = {
      ...state.draft,
      text: `${state.draft.text}\n\n${message.text}`,
      attachments: [...state.draft.attachments, ...message.attachments],
    };
  },
  updateComposerDraftSettings: (_key: string, patch: { readonly freshContext?: boolean }) => {
    state.draft = { ...state.draft, ...patch };
  },
  flushComposerDrafts: state.flush,
  undoComposerDraftMerge: async (_key: string, snapshot: typeof state.draft) => {
    state.draft = snapshot;
  },
}));
import { editPendingThreadMessage } from "./edit-pending-thread-message";
import { pageSelectionStore } from "./page-selections";

const message: QueuedThreadMessage = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("message"),
  commandId: CommandId.make("command"),
  text: "Queued task",
  freshContext: true,
  createdAt: "2026-09-06T10:00:00.000Z",
  attachments: [
    {
      id: "file",
      type: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
      fileUri: "file:///notes.txt",
    },
  ],
};
beforeEach(() => {
  vi.clearAllMocks();
  state.dispatching = {};
  state.held = {};
  state.draft = { text: "Existing draft", attachments: [], freshContext: undefined };
  state.confirm.mockResolvedValue(true);
  state.remove.mockResolvedValue(true);
  state.flush.mockResolvedValue(undefined);
});
describe("editing a pending message", () => {
  it("locks delivery and persists text, attachments, and freshContext before removing the queued copy", async () => {
    state.confirm.mockImplementationOnce(async () => {
      expect(state.held[message.messageId]).toBe(true);
      return true;
    });
    state.remove.mockImplementationOnce(async () => {
      expect(state.flush).toHaveBeenCalled();
      expect(state.draft.text).toBe("Existing draft\n\nQueued task");
      expect(state.draft.attachments).toEqual(message.attachments);
      expect(state.draft.freshContext).toBe(true);
      return true;
    });
    expect(await editPendingThreadMessage(message)).toBe(true);
    expect(state.held).toEqual({});
  });
  it("does not reclaim a message already being dispatched", async () => {
    state.dispatching = { [message.messageId]: true };
    expect(await editPendingThreadMessage(message)).toBe(false);
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.draft.text).toBe("Existing draft");
  });
  it("selects a page's answers again, and gives the composer only what no longer fits", async () => {
    const asked = (id: string, text: string): ThreadAsk => ({
      id: ThreadAskId.make(id),
      text,
      source: { type: "turn_end", runId: RunId.make("run") },
      raisedAt: "2026-12-26T10:00:00.000Z",
      status: "open",
    });
    const [day, place] = [asked("day", "Which day?"), asked("place", "Where?")];
    const answers = {
      ...message,
      attachments: [],
      fromPage: true,
      ...askRepliesMessage([
        { ask: day, text: "Monday" },
        { ask: place, text: "The garden" },
      ]),
    };
    const selected = () => [...pageSelectionStore.read("env:thread").answers.values()];
    // Retry was quicker, so nothing is selected beside the message on its way.
    state.remove.mockResolvedValueOnce(false);
    expect(await editPendingThreadMessage(answers, [day, place])).toBe(false);
    expect(selected()).toEqual([]);
    expect(await editPendingThreadMessage(answers, [day, asked("place", "Where on Monday?")])).toBe(
      true,
    );
    expect(selected()).toEqual([{ text: "Monday" }]);
    expect(state.draft.text).toBe("Existing draft\n\nWhere? The garden");
  });
  it("rolls back when a newer queue revision wins", async () => {
    state.remove.mockResolvedValueOnce(false);
    expect(await editPendingThreadMessage(message)).toBe(false);
    expect(state.draft.text).toBe("Existing draft");
  });
});
