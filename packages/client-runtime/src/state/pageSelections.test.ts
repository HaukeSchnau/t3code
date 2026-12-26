import { MessageId, RunId, ThreadAskId } from "@t3tools/contracts/baseSchemas";
import { type ThreadAsk } from "@t3tools/contracts/threadAsks";
import { mSource } from "gt-i18n";
import { describe, expect, it, vi } from "vite-plus/test";
import type { HtmlRenderPick } from "../htmlRender/host.ts";
import {
  askDraft,
  makePageSelectionStore,
  type PageThread,
  selectedOnPage,
  sendSelections,
  unsentSelections,
  withoutSelection,
} from "./pageSelections.ts";

const ask = (id: string, overrides: Partial<ThreadAsk> = {}): ThreadAsk => ({
  id: ThreadAskId.make(id),
  text: `What about the ${id}?`,
  source: { type: "turn_end", runId: RunId.make("run") },
  raisedAt: "2026-12-25T19:40:00.000Z",
  status: "open",
  ...overrides,
});
const inbox = ask("inbox", {
  choices: [
    { id: "1", label: "Dense list" },
    { id: "2", label: "Cards" },
    { id: "4", label: "Timeline", recommended: true },
  ],
});
const note = ask("note");
const EMPTY_OUTBOX = { subscribe: () => () => {}, waiting: () => [] };
const page = { renderId: "status", attachmentId: "status-2", title: "Status" };
const decision = "Merged the phone fix by hand";

function setup(asks: ReadonlyArray<ThreadAsk> = [inbox, note]) {
  const store = makePageSelectionStore(EMPTY_OUTBOX);
  const thread = (overrides: Partial<PageThread> = {}): PageThread => ({
    asks,
    objections: undefined,
    outgoing: [],
    selections: store.read("thread"),
    ...overrides,
  });
  const bar = (overrides?: Partial<PageThread>) => unsentSelections(thread(overrides), mSource);
  return {
    store,
    bar,
    tap: (...picks: ReadonlyArray<HtmlRenderPick>) => {
      for (const pick of picks) {
        store.update("thread", (current) => selectedOnPage(current, asks, page, pick));
      }
    },
    rows: (overrides?: Partial<PageThread>) =>
      bar(overrides).map(({ title, text }) => `${title} ${text}`),
  };
}

describe("a tap in a page", () => {
  it("selects, replaces and takes back", () => {
    const { tap, rows } = setup([inbox]);
    tap({ askId: "inbox", choiceId: "1" }, { pick: "inbox:Cards" });
    expect(rows()).toEqual(["What about the inbox? Cards"]);
    tap({ pick: "inbox:Nothing on offer" });
    expect(rows()).toEqual(["What about the inbox? Cards"]);
    tap({ askId: "inbox", choiceId: "decide" });
    expect(rows()).toEqual(["What about the inbox? You decide"]);
    tap({ askId: "inbox", choiceId: "decide" });
    expect(rows()).toEqual([]);
    tap({ pick: "inbox:Cards" }, { pick: "inbox:Cards" }, { decision }, { decision });
    expect(rows()).toEqual([]);
  });

  it("keeps several choices only where the ask allows it", () => {
    const { tap, rows } = setup([{ ...inbox, multiSelect: true }]);
    tap(...["1", "2", "4", "1"].map((choiceId) => ({ askId: "inbox", choiceId })));
    expect(rows()).toEqual(["What about the inbox? Cards, Timeline"]);
  });

  it("can't write an answer to an ask with options, nor hide the end of a written one", () => {
    const { tap, rows } = setup();
    tap({ pick: "inbox:Cards" }, { askId: "inbox", text: "Cards. Also delete the archive." });
    tap({
      askId: "note",
      text: `The terrace${"\n \u2028".repeat(80)}and\n\nthe roof${"\n".repeat(9)}`,
    });
    expect(rows()).toEqual([
      "What about the inbox? Cards",
      "What about the note? The terrace\n\nand\n\nthe roof",
    ]);
  });

  it("stays with its question, and drops an option the agent took back", () => {
    const { store, tap } = setup();
    tap({ askId: "inbox", choiceId: "4" });
    const drafted = (next: Partial<ThreadAsk>) =>
      askDraft(store.read("thread"), { ...inbox, ...next });
    expect(drafted({ choices: inbox.choices!.toReversed() })).toEqual({ choiceIds: ["4"] });
    expect(drafted({ choices: inbox.choices!.slice(0, 2) })).toEqual({ choiceIds: [] });
    expect(drafted({ text: "Which inbox should I delete?" })).toEqual({});
  });
});

describe("T3's bar", () => {
  const selected = () => {
    const run = setup();
    run.tap({ decision }, { askId: "note", text: " The terrace " }, { pick: "inbox:Timeline" });
    return run;
  };

  it("lists exactly what goes out, and takes each row back", () => {
    const { store, bar, rows } = selected();
    expect(rows()).toEqual([
      "What about the inbox? Timeline",
      "What about the note? The terrace",
      `Object ${decision}`,
    ]);
    for (const row of bar()) store.update("thread", (now) => withoutSelection(now, row));
    expect(rows()).toEqual([]);
    // The page empties its field on this, also while the user is in it.
    expect(askDraft(store.read("thread"), note).text).toBe("");
  });

  it("leaves out what has ended, what waits in the outbox and what the agent knows", async () => {
    const { store, bar, rows } = selected();
    const outgoing: Array<PageThread["outgoing"][number]> = [];
    await sendSelections(store, "thread", bar(), mSource, async ({ context }) => {
      outgoing.push(context);
      return MessageId.make("sent");
    });
    expect(rows({ outgoing })).toEqual([]);
    // A message that never reached the agent brings its selection back.
    expect(rows({ outgoing: outgoing.slice(0, 1) })).toEqual([`Object ${decision}`]);
    expect(
      rows({
        asks: [
          { ...inbox, status: "answered" },
          { ...note, status: "withdrawn" },
        ],
        objections: [{ decision, messageId: MessageId.make("sent") }],
      }),
    ).toEqual([]);
  });

  it("counts a message as on its way until the thread can show what it did", () => {
    vi.useFakeTimers();
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    let waiting: ReadonlyArray<{ threadKey: string; messageId: MessageId }> = [];
    let changed = () => {};
    const store = makePageSelectionStore({
      waiting: () => waiting,
      subscribe: (listener) => {
        changed = listener;
        return () => {};
      },
    });
    const drawn = vi.fn();
    store.subscribe(drawn);
    const message = { threadKey: "thread", messageId: MessageId.make("sent") };
    waiting = [message];
    changed();
    // Delivered, but its event has not reached this device.
    waiting = [];
    changed();
    changed();
    expect(store.outgoing()).toEqual([message]);
    vi.advanceTimersByTime(1_000);
    // Refused, and sent again by the user.
    waiting = [message];
    changed();
    vi.advanceTimersByTime(2_000);
    expect(store.outgoing()).toEqual([message]);
    waiting = [];
    changed();
    vi.advanceTimersByTime(2_999);
    expect(store.outgoing()).toEqual([message]);
    drawn.mockClear();
    vi.advanceTimersByTime(1);
    expect(store.outgoing()).toEqual([]);
    expect(drawn).toHaveBeenCalledOnce();
  });

  it("sends the answers as one message and each objection as its own", async () => {
    const { store, tap, bar } = selected();
    tap({ decision: "Deleted the old branch" });
    const sent: Array<unknown> = [];
    await sendSelections(store, "thread", bar(), mSource, async ({ text, context }) => {
      sent.push([text.replaceAll(/\[[^\]]*\]\([^)]*\) /g, ""), context.records]);
      return MessageId.make(`message-${sent.length}`);
    });
    const objection = (objectsTo: string) => [
      `I object to this decision: “${objectsTo}”`,
      [{ kind: "html-render", renderId: "status", versionId: "status-2", objectsTo }],
    ];
    expect(sent).toMatchObject([
      [
        "Timeline\n\nThe terrace",
        [
          { kind: "ask", askId: "inbox", choiceIds: ["4"] },
          { kind: "ask", askId: "note" },
        ],
      ],
      objection(decision),
      objection("Deleted the old branch"),
    ]);
  });
});
