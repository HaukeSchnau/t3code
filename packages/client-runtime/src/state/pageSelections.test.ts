import { MessageId, RunId, ThreadAskId } from "@t3tools/contracts/baseSchemas";
import { type ThreadAsk } from "@t3tools/contracts/threadAsks";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import type { HtmlRenderPick } from "../htmlRender/host.ts";
import {
  askDraft,
  makePageSelectionStore,
  type OutgoingPageMessage,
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
  const send = async (overrides?: Partial<PageThread>) => {
    const sent: Array<OutgoingPageMessage> = [];
    const { outgoing } = thread(overrides);
    await sendSelections(bar(overrides), outgoing, mSource, async (message) => {
      sent.push({ ...message, messageId: MessageId.make(`sent-${sent.length + 1}`) });
    });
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

  it("sends a refused answer once, whether the user changed it or not", async () => {
    const { tap, rows, send } = selected();
    const [answers, objection] = await send();
    let waits = true;
    const refused = {
      ...answers!,
      takeBack: async () => {
        const left = waits;
        waits = false;
        return left;
      },
    };
    const outgoing = [refused, objection!];
    expect(rows({ outgoing })).toEqual([
      "What about the inbox? Timeline",
      "What about the note? The terrace",
    ]);
    // After a reload, or in another tab, the message alone still says it.
    expect(setup().rows({ outgoing })).toEqual(rows({ outgoing }));

    tap({ pick: "inbox:Cards" });
    const again = await send({ outgoing });
    expect(waits).toBe(false);
    expect(again.map(({ context }) => context?.records)).toMatchObject([
      [{ askId: "inbox", choiceIds: ["2"] }, { askId: "note" }],
    ]);
    // Retry in the outbox was quicker, so the refused message is the one that goes out.
    expect(await send({ outgoing })).toEqual([]);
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
