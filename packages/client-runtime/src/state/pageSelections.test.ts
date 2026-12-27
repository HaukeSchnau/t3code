import { MessageId, RunId, ThreadAskId } from "@t3tools/contracts/baseSchemas";
import { type ThreadAsk } from "@t3tools/contracts/threadAsks";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import type { HtmlRenderPick } from "../htmlRender/host.ts";
import {
  askDraft,
  hasUnreadRow,
  isAnswered,
  makePageSelectionStore,
  type OutgoingPageMessage,
  type PageThread,
  selectedOnPage,
  messageWords,
  sendSelections,
  takeBack,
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
const page = { renderId: "status", attachmentId: "status-2", title: "Status" };
const decision = "Merged the phone fix by hand";

function setup(asks: ReadonlyArray<ThreadAsk> = [inbox, note]) {
  const store = makePageSelectionStore();
  const thread = (overrides: Partial<PageThread> = {}): PageThread => ({
    asks,
    objections: undefined,
    messages: [],
    outgoing: [],
    selections: store.read("thread"),
    ...overrides,
  });
  /** Presses Send in the bar, and returns what would go out. */
  const send = async (save = async () => {}) => {
    const sent: Array<OutgoingPageMessage> = [];
    await sendSelections(
      bar(),
      thread().selections,
      mSource,
      async (message) => {
        await save();
        sent.push({ ...message, messageId: MessageId.make(`sent-${sent.length + 1}`) });
      },
      (change) => store.update("thread", change),
    );
    return sent;
  };
  const bar = (overrides?: Partial<PageThread>) => unsentSelections(thread(overrides), mSource);
  return {
    store,
    bar,
    send,
    tap: (...picks: ReadonlyArray<HtmlRenderPick>) => {
      for (const pick of picks) {
        store.update("thread", (selections) => selectedOnPage(thread({ selections }), page, pick));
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
    // The agent now takes one, and only the user knows which.
    expect(rows({ asks: [inbox] })).toEqual([]);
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

  it("drops a written answer once the agent offers options", () => {
    const { tap, rows } = setup();
    tap({ askId: "note", text: "The terrace" });
    expect(rows({ asks: [{ ...note, choices: inbox.choices }] })).toEqual([]);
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

  it("leaves out what has ended, what is on its way and what the agent knows", async () => {
    const { rows, send } = selected();
    const outgoing = await send();
    expect(rows({ outgoing })).toEqual([]);
    // The messages alone hold what was sent, so one the user takes out to edit leaves no copy here.
    expect(rows()).toEqual([]);
    expect(
      selected().rows({
        asks: [
          { ...inbox, status: "answered" },
          { ...note, status: "withdrawn" },
        ],
        objections: [{ decision, messageId: MessageId.make("sent") }],
      }),
    ).toEqual([]);
  });

  it("keeps the selections when the device can't save the message", async () => {
    const { rows, send } = selected();
    const before = rows();
    const full = async () => {
      throw new Error("Out of space");
    };
    await expect(send(full)).rejects.toThrow("Out of space");
    expect(rows()).toEqual(before);
  });

  it("keeps what the user changes while the answer is being saved", async () => {
    const { tap, rows, send } = setup([note]);
    tap({ askId: "note", text: "The terrace" });
    await send(async () => tap({ askId: "note", text: "The roof" }));
    expect(rows()).toEqual(["What about the note? The roof"]);
  });

  it("knows a row the user has yet to read", () => {
    const { tap, bar } = selected();
    const read = bar();
    expect(hasUnreadRow(read, bar())).toBe(false);
    expect(hasUnreadRow(read, bar().slice(1))).toBe(false);
    tap({ pick: "inbox:Cards" });
    expect(hasUnreadRow(read, bar())).toBe(true);
    expect(hasUnreadRow(read.slice(1), read)).toBe(true);
  });

  it("sends the answers as one message and each objection as its own", async () => {
    const { tap, send } = selected();
    tap({ decision: "Deleted the old branch" });
    const sent = (await send()).map(({ text, context }) => [
      text.replaceAll(/\[[^\]]*\]\([^)]*\) /g, ""),
      context?.records,
    ]);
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

describe("a refused message", () => {
  const refused = async () => {
    const { tap, send } = setup();
    tap({ decision }, { askId: "note", text: "The terrace" }, { pick: "inbox:Timeline" });
    const [answers, objection] = (await send()).map((message) => ({ ...message, refused: true }));
    return { answers: answers!, objection: objection! };
  };

  it("keeps what it says, and shows all of it", async () => {
    const { answers, objection } = await refused();
    const outgoing = [answers, objection];
    // Another tab, or this one after a reload.
    const fresh = setup();
    expect(fresh.rows({ outgoing })).toEqual([]);
    fresh.tap({ pick: "inbox:Cards" });
    expect(fresh.rows({ outgoing })).toEqual([]);
    expect(messageWords(answers)).toBe(
      "What about the inbox? Timeline\n\nWhat about the note? The terrace",
    );
    expect(isAnswered({ asks: [note], outgoing }, note)).toBe(true);
    expect(isAnswered({ asks: [note], outgoing: [] }, note)).toBe(false);
    // A thread list that still calls it open is behind the thread.
    expect(isAnswered({ asks: [{ ...note, status: "answered" }], outgoing: [] }, note)).toBe(true);
  });

  it("is selected again when the user edits it, and what no longer fits is theirs to word", async () => {
    const { answers, objection } = await refused();
    const edited = (asks: ReadonlyArray<ThreadAsk>, ...picks: ReadonlyArray<HtmlRenderPick>) => {
      const { store, rows, tap } = setup(asks);
      tap(...picks);
      const rest = [answers, objection].map((message) => {
        const taken = takeBack({ asks, selections: store.read("thread") }, message);
        store.update("thread", () => taken.selections);
        return taken.rest;
      });
      return [rows(), rest.join("")];
    };
    const [timeline, terrace, object] = [
      "What about the inbox? Timeline",
      "What about the note? The terrace",
      `Object ${decision}`,
    ];
    expect(edited([inbox, note])).toEqual([[timeline, terrace, object], ""]);
    // It says what the user sent last, not what a page selected behind it.
    expect(edited([inbox, note], { pick: "inbox:Cards" })).toEqual([
      [timeline, terrace, object],
      "",
    ]);
    expect(edited([inbox, { ...note, text: "Where on Monday?" }])).toEqual([
      [timeline, object],
      terrace,
    ]);
    expect(edited([{ ...inbox, choices: inbox.choices!.slice(0, 2) }, note])).toEqual([
      [terrace, object],
      timeline,
    ]);
  });
});
