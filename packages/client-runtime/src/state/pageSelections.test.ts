import { MessageId, RunId, ThreadAskId } from "@t3tools/contracts/baseSchemas";
import { type ThreadAsk } from "@t3tools/contracts/threadAsks";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import type { HtmlRenderPick } from "../htmlRender/host.ts";
import {
  askDraft,
  hasUnreadRow,
  makePageSelectionStore,
  type OutgoingPageMessage,
  type PageThread,
  selectedOnPage,
  sendSelections,
  unsentSelections,
  withoutSelection,
  withRefusedMessage,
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
  /** Presses Send in the bar, and returns what would go out and the refused entries it replaces. */
  const send = async (overrides?: Partial<PageThread>, save = async () => true) => {
    const sent: Array<OutgoingPageMessage & { readonly replaces: ReadonlyArray<number> }> = [];
    await sendSelections(
      bar(overrides),
      thread(overrides),
      mSource,
      async (message, replaces) => {
        const saved = await save();
        const messageId = MessageId.make(`sent-${sent.length + 1}`);
        if (saved) sent.push({ ...message, messageId, replaces });
        return saved;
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
      askDraft({ outgoing: [], selections: store.read("thread") }, { ...inbox, ...next });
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
    expect(askDraft({ outgoing: [], selections: store.read("thread") }, note).text).toBe("");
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

  it("sends what was refused once more, in place of the refused messages", async () => {
    const { tap, rows, send } = selected();
    const outgoing = (await send()).map((message, index) => ({ ...message, refusedEntry: index }));
    const said = [
      "What about the inbox? Timeline",
      "What about the note? The terrace",
      `Object ${decision}`,
    ];
    expect(rows({ outgoing })).toEqual(said);
    // The messages alone say it, so another tab and a reload show the same.
    const fresh = setup();
    expect(fresh.rows({ outgoing })).toEqual(said);
    const [, , objection] = fresh.bar({ outgoing });
    fresh.store.update("thread", (now) => withoutSelection(now, objection!));
    expect(fresh.rows({ outgoing })).toEqual(said.slice(0, 2));
    fresh.store.update("thread", (now) =>
      selectedOnPage({ asks: [], outgoing, selections: now }, page, { decision }),
    );
    expect(fresh.rows({ outgoing })).toEqual(said);

    tap({ askId: "inbox", choiceId: "2" }, { askId: "note", text: "The roof" });
    const changed = ["What about the inbox? Cards", "What about the note? The roof", said[2]];
    // Nothing is lost when the device can't save it, or when Retry in the outbox was quicker.
    const full = async () => {
      throw new Error("Out of space");
    };
    await expect(send({ outgoing }, full)).rejects.toThrow("Out of space");
    expect(await send({ outgoing }, async () => false)).toEqual([]);
    expect(rows({ outgoing })).toEqual(changed);
    const again = await send({ outgoing });
    expect(again.map(({ replaces }) => replaces)).toEqual([[0], [1]]);
    expect(again[0]?.context?.records).toMatchObject([
      { askId: "inbox", choiceIds: ["2"] },
      { askId: "note" },
    ]);
    expect(rows()).toEqual([]);
  });

  it("keeps what the user changes while the answer is being saved", async () => {
    const { tap, rows, send } = setup([note]);
    tap({ askId: "note", text: "The terrace" });
    await send({}, async () => {
      tap({ askId: "note", text: "The roof" });
      return true;
    });
    expect(rows()).toEqual(["What about the note? The roof"]);
  });

  it("takes back what a phone's outbox no longer holds, except what the user chose since", async () => {
    const [answers, objection] = await selected().send();
    const relaunched = setup();
    relaunched.tap({ askId: "note", text: "The roof" });
    for (const message of [answers!, objection!]) {
      relaunched.store.update("thread", (now) => withRefusedMessage(now, message));
    }
    expect(relaunched.rows()).toEqual([
      "What about the inbox? Timeline",
      "What about the note? The roof",
      `Object ${decision}`,
    ]);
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
