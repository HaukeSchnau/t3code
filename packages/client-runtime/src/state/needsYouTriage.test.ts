import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  EnvironmentId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadAskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { askReplyMessage } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";
import {
  EMPTY_NEEDS_YOU_DECK,
  makeNeedsYouDraftStore,
  NEEDS_YOU_SEND_BUSY,
  needsYouAnswers,
  needsYouEarlierAsk,
  needsYouAnswerSent,
  needsYouCard,
  needsYouDeckAt,
  needsYouReplyTarget,
  askReplyOutcome,
  makePendingAskReplies,
  needsYouDeckIndex,
  needsYouDeckKey,
  needsYouDeckThreads,
  needsYouPageFrame,
  needsYouPageFromIndex,
  reconcileNeedsYouDeck,
  stepNeedsYouDeck,
} from "./needsYouTriage.ts";
import type { AtomCommandResult } from "./runtime.ts";

const environmentId = EnvironmentId.make("environment-1");
const NOW = "2026-06-01T12:00:00.000Z";

function thread(
  id: string,
  options: {
    readonly askedAt?: string;
    readonly archived?: boolean;
    readonly snoozedUntil?: string;
    readonly environment?: string;
  } = {},
) {
  return {
    id: ThreadId.make(id),
    environmentId:
      options.environment === undefined ? environmentId : EnvironmentId.make(options.environment),
    updatedAt: "2026-06-01T00:00:00.000Z",
    archivedAt: options.archived ? "2026-06-01T01:00:00.000Z" : null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    snoozedAt: options.snoozedUntil === undefined ? null : "2026-06-01T11:00:00.000Z",
    snoozedUntil: options.snoozedUntil ?? null,
    openAsks:
      options.askedAt === undefined
        ? []
        : [
            {
              id: ThreadAskId.make(`turn_end:${id}`),
              source: { type: "turn_end" as const, runId: RunId.make(`run-${id}`) },
              text: `Ask ${id}`,
              raisedAt: options.askedAt,
            },
          ],
  };
}

describe("needsYouDeckThreads", () => {
  it("deals the Needs you section's threads under the list's filter and snooze rule", () => {
    const deck = needsYouDeckThreads(
      [
        thread("newer", { askedAt: "2026-06-01T10:00:00.000Z" }),
        thread("quiet"),
        thread("archived", { askedAt: "2026-06-01T08:00:00.000Z", archived: true }),
        thread("snoozed", {
          askedAt: "2026-06-01T08:00:00.000Z",
          snoozedUntil: "2026-06-01T13:00:00.000Z",
        }),
        // The list shows a snooze only once it knows the environment supports it.
        thread("snoozed-unknown", {
          askedAt: "2026-06-01T07:00:00.000Z",
          snoozedUntil: "2026-06-01T13:00:00.000Z",
          environment: "environment-2",
        }),
        thread("subagent", { askedAt: "2026-06-01T08:00:00.000Z" }),
        thread("other-project", { askedAt: "2026-06-01T08:00:00.000Z" }),
        thread("older", { askedAt: "2026-06-01T09:00:00.000Z" }),
        // In the "Older" group, so it comes last.
        thread("last-month", { askedAt: "2026-05-01T09:00:00.000Z" }),
      ],
      {
        now: NOW,
        isListed: (candidate) => candidate.id !== "subagent" && candidate.id !== "other-project",
        honorsSnooze: (candidate) => candidate.environmentId === environmentId,
      },
    );
    expect(deck.map((candidate) => candidate.id)).toEqual([
      "snoozed-unknown",
      "older",
      "newer",
      "last-month",
    ]);
  });
});

describe("reconcileNeedsYouDeck", () => {
  const dealt = reconcileNeedsYouDeck(EMPTY_NEEDS_YOU_DECK, ["a", "b", "c"]);

  it("starts on the first card and stays on it while others come and go", () => {
    expect(dealt.current).toBe("a");
    const onB = stepNeedsYouDeck(dealt, 1);
    const moved = reconcileNeedsYouDeck(onB, ["new", "a", "b"]);
    expect(moved.current).toBe("b");
    expect(needsYouDeckIndex(moved)).toBe(2);
    expect(reconcileNeedsYouDeck(moved, ["new", "a", "b"])).toBe(moved);
  });

  it("moves on to the card after one that left, and back from the end", () => {
    const onB = stepNeedsYouDeck(dealt, 1);
    expect(reconcileNeedsYouDeck(onB, ["a", "c"]).current).toBe("c");
    // A card that arrived meanwhile, even one waiting longer, comes after the next one.
    expect(reconcileNeedsYouDeck(onB, ["new", "a", "c"]).current).toBe("c");
    // The next card left with it; a card that arrived meanwhile comes next.
    expect(reconcileNeedsYouDeck(onB, ["a", "d"]).current).toBe("d");
    const onC = stepNeedsYouDeck(onB, 1);
    expect(reconcileNeedsYouDeck(onC, ["a", "b"]).current).toBe("b");
    const empty = reconcileNeedsYouDeck(onC, []);
    expect(empty.current).toBeNull();
    expect(needsYouDeckIndex(empty)).toBe(-1);
  });

  it("opens on the thread whose ask line was tapped, else on the first card", () => {
    const key = (id: string) => needsYouDeckKey({ environmentId, id });
    const keys = [key("a"), key("b"), key("c")];
    const opened = reconcileNeedsYouDeck(needsYouDeckAt({ environmentId, id: "b" }), keys);
    expect(needsYouDeckIndex(opened)).toBe(1);
    const gone = reconcileNeedsYouDeck(needsYouDeckAt({ environmentId, id: "x" }), keys);
    expect(needsYouDeckIndex(gone)).toBe(0);
  });

  it("keeps a reply until its send lands, what was typed after it, and one send at a time", async () => {
    const held = new Set<string>();
    const outboxListeners = new Set<() => void>();
    let read = Promise.resolve();
    const outbox = {
      loaded: () => read,
      holdsThread: (key: string) => held.has(key),
      subscribe: (listener: () => void) => {
        outboxListeners.add(listener);
        return () => void outboxListeners.delete(listener);
      },
    };
    const release = (key: string) => {
      held.delete(key);
      for (const listener of outboxListeners) listener();
    };
    const session = makeNeedsYouDraftStore(outbox);
    session.set("a", "Use the blue one");
    session.set("b", "Ship it");
    await session.send("a", () => Promise.resolve(true), "Use the blue one");
    expect(session.getSnapshot().drafts).toEqual({ b: "Ship it" });

    let land = (_sent: boolean) => {};
    let deliveries = 0;
    const deliver = () => {
      deliveries += 1;
      return new Promise<boolean>((resolve) => {
        land = resolve;
      });
    };
    const pending = session.send("b", deliver, "Ship it");
    // Typed on while the send was pending: the send leaves the new text alone.
    session.set("b", "Ship it, then tag it");
    // Triage closed and opened again before the send landed: Send waits for it.
    expect(session.sending("b")).toBe(true);
    expect(await session.send("b", deliver, "Ship it, then tag it")).toBe(false);
    // A page on the card sends under the same rule and sees why it may not.
    await expect(session.sendFromPage("b", deliver)).rejects.toThrow(NEEDS_YOU_SEND_BUSY);
    expect(deliveries).toBe(1);
    land(true);
    await pending;
    expect(session.getSnapshot().drafts).toEqual({ b: "Ship it, then tag it" });
    expect(session.sending("b")).toBe(false);

    // A reply the outbox holds, offline say, stays on its way until the outbox lets it go.
    await session.send(
      "b",
      async () => {
        held.add("b");
        return true;
      },
      "Ship it, then tag it",
    );
    expect(session.getSnapshot().drafts).toEqual({});
    expect(session.sending("b")).toBe(true);
    await expect(session.sendFromPage("b", deliver)).rejects.toThrow(NEEDS_YOU_SEND_BUSY);
    release("b");
    expect(session.sending("b")).toBe(false);
    const fromPage = session.sendFromPage("b", deliver);
    expect(deliveries).toBe(2);
    land(true);
    await fromPage;

    // After a restart the outbox reads what it saved only once triage is open, and finds a reply
    // that no send of the new session started. Until then, any thread may hold one.
    let finishRead = () => {};
    read = new Promise((resolve) => {
      finishRead = resolve;
    });
    const restarted = makeNeedsYouDraftStore(outbox);
    let heard = 0;
    const unsubscribe = restarted.subscribe(() => void (heard += 1));
    expect(restarted.sending("a")).toBe(true);
    const early = restarted.sendFromPage("b", async () => {
      deliveries += 1;
      return true;
    });
    held.add("b");
    finishRead();
    await expect(early).rejects.toThrow(NEEDS_YOU_SEND_BUSY);
    expect(deliveries).toBe(2);
    // It heard the page's send start, the read end and the send give up.
    expect(heard).toBe(3);
    expect(restarted.sending("a")).toBe(false);
    expect(restarted.sending("b")).toBe(true);
    release("b");
    expect(heard).toBe(4);
    expect(restarted.sending("b")).toBe(false);
    unsubscribe();
  });

  it("keeps the ask a draft was started for, so a reply never answers the ask that replaced it", () => {
    const session = makeNeedsYouDraftStore({
      loaded: () => Promise.resolve(),
      holdsThread: () => false,
      subscribe: () => () => {},
    });
    const approve = { id: ThreadAskId.make("turn_end:run-1"), text: "Approve the release?" };
    const rotate = { id: ThreadAskId.make("turn_end:run-2"), text: "Rotate the token?" };
    const to = (ask: typeof approve) => ({ kind: "message" as const, ask });
    session.set("a", "Y", to(approve));
    // The newer ask replaced the first one while the reply was typed.
    session.set("a", "Yes, approve", to(rotate));
    expect(session.getSnapshot().draftTargets).toEqual({ a: to(approve) });
    // A cleared draft forgets it; the next one answers the card's ask then.
    session.set("a", "");
    session.set("a", "N", to(rotate));
    expect(session.getSnapshot().draftTargets).toEqual({ a: to(rotate) });
  });

  it("says a draft answers an earlier ask once the card's ask or its line changed", () => {
    const approve = { id: ThreadAskId.make("page:render-1"), text: "Approve the npm release?" };
    expect(needsYouEarlierAsk(approve, approve)).toBeNull();
    expect(needsYouEarlierAsk(approve, { ...approve, text: "Rotate the token?" })).toBe(approve);
    expect(needsYouEarlierAsk(approve, null)).toBe(approve);
    expect(needsYouEarlierAsk(null, approve)).toBeNull();
  });

  it("sends a draft typed for an ask to that ask, never to a question that took the card", () => {
    const approve = { id: ThreadAskId.make("turn_end:run-1"), text: "Approve the release?" };
    const asking = { replyMode: "message" as const, ask: approve, question: null };
    const questioning = { replyMode: "answer" as const, ask: null, question: { requestId: "q1" } };
    const typedForAsk = { kind: "message" as const, ask: approve };
    expect(needsYouReplyTarget(asking, undefined)).toEqual(typedForAsk);
    // The agent asked a question after the draft for the ask was started.
    expect(needsYouReplyTarget(questioning, typedForAsk)).toEqual(typedForAsk);
    // A draft started for the question answers it.
    expect(needsYouReplyTarget(questioning, undefined)).toEqual({ kind: "answer" });
    expect(
      needsYouReplyTarget({ replyMode: null, ask: null, question: null }, typedForAsk),
    ).toBeNull();
    // A card with no ask takes no typed message, which would go out unbound.
    expect(
      needsYouReplyTarget({ replyMode: "message", ask: null, question: null }, undefined),
    ).toBeNull();
  });

  it("keeps an answer typed for one question from another question or a message", () => {
    const typedForQ1 = { kind: "question" as const, requestId: "q1" };
    const card = (requestId: string) => ({
      replyMode: "answer" as const,
      ask: null,
      question: { requestId },
    });
    expect(needsYouReplyTarget(card("q1"), typedForQ1)).toEqual({ kind: "answer" });
    // The agent asked Q2 after Q1 was answered elsewhere.
    expect(needsYouReplyTarget(card("q2"), typedForQ1)).toEqual({ kind: "ended" });
    // Q1 ended and the turn ended on a new ask.
    const asking = {
      replyMode: "message" as const,
      ask: { id: ThreadAskId.make("turn_end:run-2"), text: "Ship it?" },
      question: null,
    };
    expect(needsYouReplyTarget(asking, typedForQ1)).toEqual({ kind: "ended" });
  });

  it("reads how the server stamped a sent reply's ask from the accepted message", () => {
    const sent = askReplyMessage(
      { id: ThreadAskId.make("turn_end:run-1"), text: "Approve the release?" },
      "Yes",
    );
    // The thread holds the message from acceptance on, also while its run waits in the queue.
    const message = (status: "open" | "replaced" | "withdrawn") => ({
      id: MessageId.make("message:reply"),
      context: {
        ...sent.context,
        records: sent.context.records.map((record) => ({ ...record, status })),
      },
    });
    const outcome = (messages: ReadonlyArray<ReturnType<typeof message>>, deleted = false) =>
      askReplyOutcome({ deleted, messages }, "message:reply");
    expect(outcome([])).toBeUndefined();
    expect(outcome([message("open")])).toBe("open");
    expect(outcome([message("replaced")])).toEqual({ ended: "Approve the release?" });
    // One of several answers in a message can come too late.
    const records = [...message("open").context.records, ...message("withdrawn").context.records];
    const both = { ...message("open"), context: { ...sent.context, records } };
    expect(outcome([both])).toEqual({ ended: "Approve the release?" });
    // A deleted thread will not show it.
    expect(outcome([], true)).toBe("gone");
  });

  it("watches each accepted reply to an ask or page send once, apart from any card", () => {
    const pending = makePendingAskReplies(2);
    let heard = 0;
    pending.subscribe(() => (heard += 1));
    const bound = askReplyMessage({ id: ThreadAskId.make("turn_end:run-1"), text: "Ship?" }, "Y");
    const page = {
      version: 1 as const,
      records: [
        {
          version: 1 as const,
          contextId: ComposerContextId.make("html-render_layouts"),
          label: "From Layouts",
          kind: "html-render" as const,
          renderId: "layouts",
          title: "Layouts",
        },
      ],
    };
    const accepted = (messageId: string, context?: typeof bound.context) => ({
      environmentId: "e",
      threadId: "t",
      messageId: MessageId.make(messageId),
      text: "Y",
      ...(context === undefined ? {} : { context }),
    });
    // A message bound to no ask and sent from no page is not watched.
    pending.accepted(accepted("m0"));
    pending.accepted(accepted("m1", bound.context));
    // The server binds a page's send to its version's ask.
    pending.accepted(accepted("m2", page));
    pending.accepted(accepted("m3", bound.context));
    // Two are read at a time; the third waits for a slot, not dropped.
    expect(pending.getSnapshot().map((entry) => entry.messageId)).toEqual(["m1", "m2"]);
    expect(pending.all()).toMatchObject([{ messageId: "m1", ...bound, text: "Y" }, {}, {}]);
    // Its stamp is told once, also when two readers see it at the same time.
    expect(pending.claim("m1")).toBe(true);
    expect(pending.claim("m1")).toBe(false);
    expect(pending.getSnapshot().map((entry) => entry.messageId)).toEqual(["m2", "m3"]);
    // A delivery the outbox repeats is not watched again.
    pending.accepted(accepted("m1", bound.context));
    expect(pending.getSnapshot().map((entry) => entry.messageId)).toEqual(["m2", "m3"]);
    expect(heard).toBe(4);
  });

  it("steps between cards and stops at either end", () => {
    expect(stepNeedsYouDeck(dealt, -1)).toBe(dealt);
    const last = stepNeedsYouDeck(stepNeedsYouDeck(dealt, 1), 1);
    expect(last.current).toBe("c");
    expect(stepNeedsYouDeck(last, 1)).toBe(last);
  });
});

describe("needsYouCard", () => {
  const option = { label: "Blue", description: "The calm one" };
  const question = (
    questions: number,
    extra: {
      readonly multiSelect?: boolean;
      readonly allowCustomAnswer?: boolean;
      readonly initialAnswer?: string;
    } = {},
  ) => ({
    requestId: RuntimeRequestId.make("request-1"),
    createdAt: "2026-06-01T09:00:00.000Z",
    responseCapability: "live" as const,
    dismissible: false,
    questions: Array.from({ length: questions }, (_, index) => ({
      id: `q${index}`,
      header: "Logo",
      question: "Which color?",
      options: [option],
      multiSelect: extra.multiSelect ?? false,
      ...(extra.allowCustomAnswer === undefined
        ? {}
        : { allowCustomAnswer: extra.allowCustomAnswer }),
      ...(extra.initialAnswer === undefined ? {} : { initialAnswer: extra.initialAnswer }),
    })),
  });
  const asking = {
    ...thread("q"),
    hasPendingUserInput: true,
    pendingUserInputAt: "2026-06-01T09:00:00.000Z",
  };
  const offers = (card: ReturnType<typeof needsYouCard>) => ({
    reply: card.replyMode,
    options: card.question?.options.length ?? 0,
    here: card.answersHere,
    waitingOn: card.waitingOn.length,
  });

  it("answers asks with a reply and single questions in place, and opens the thread otherwise", () => {
    const rows: never[] = [];
    expect(
      offers(
        needsYouCard({
          thread: thread("t", { askedAt: NOW }),
          rows,
          requests: null,
        }),
      ),
    ).toEqual({ reply: "message", options: 0, here: true, waitingOn: 0 });
    expect(
      offers(
        needsYouCard({
          thread: asking,
          rows,
          requests: { approvals: [], userInputs: [question(1)] },
        }),
      ),
    ).toEqual({ reply: "answer", options: 1, here: true, waitingOn: 0 });
    expect(
      offers(
        needsYouCard({
          thread: asking,
          rows,
          requests: { approvals: [], userInputs: [question(1, { allowCustomAnswer: false })] },
        }),
      ),
    ).toEqual({ reply: null, options: 1, here: true, waitingOn: 0 });
    // An editor prompt hands the user text to edit, which the thread's own card keeps verbatim.
    for (const pending of [
      question(2),
      question(1, { multiSelect: true }),
      question(1, { initialAnswer: "  keep this indent" }),
    ]) {
      expect(
        offers(
          needsYouCard({
            thread: asking,
            rows,
            requests: { approvals: [], userInputs: [pending] },
          }),
        ),
      ).toEqual({
        reply: null,
        options: 0,
        here: false,
        waitingOn: pending.questions.length,
      });
    }
    expect(
      offers(
        needsYouCard({
          thread: { ...thread("a", { askedAt: NOW }), hasPendingApprovals: true },
          rows,
          requests: {
            approvals: [
              {
                requestId: RuntimeRequestId.make("approval-1"),
                requestKind: "command",
                createdAt: NOW,
                detail: "rm -rf dist",
                responseCapability: "live",
              },
            ],
            userInputs: [],
          },
        }),
      ),
    ).toEqual({ reply: null, options: 0, here: false, waitingOn: 1 });
  });

  it("shows every question a lost question's ask stands for, from the thread's asks", () => {
    const lostThread = thread("lost", { askedAt: NOW });
    const askId = ThreadAskId.make("turn_end:lost");
    const asks = (question: string) => [
      { id: askId, lostQuestion: { requestId: RuntimeRequestId.make("request-1"), question } },
    ];
    const line = lostThread.openAsks[0]!.text;
    // Thread lists carry the line alone; the detail has the questions and choices.
    expect(needsYouCard({ thread: lostThread, rows: [], requests: null }).lostQuestion).toBeNull();
    expect(
      needsYouCard({
        thread: lostThread,
        rows: [],
        requests: null,
        asks: asks(`${line}\nOptions: Now (at once); Tonight (at 22:00)`),
      }).lostQuestion,
    ).toBe("Options: Now (at once); Tonight (at 22:00)");
    const batch = `1. Deploy: ${line}\n   Options: Now (at once)\n2. Notify: Tell the testers?`;
    expect(
      needsYouCard({ thread: lostThread, rows: [], requests: null, asks: asks(batch) })
        .lostQuestion,
    ).toBe(batch);
  });

  it("sends answers the way the thread's question card builds them", () => {
    const only = {
      id: "q0",
      options: [{ label: " Blue " }, { label: "Teal", value: " teal " }],
    };
    expect(needsYouAnswers(only, { option: " Blue " })).toEqual({ q0: "Blue" });
    expect(needsYouAnswers(only, { option: " teal " })).toEqual({ q0: " teal " });
    expect(needsYouAnswers(only, { option: "Red" })).toBeNull();
    expect(needsYouAnswers(only, { text: "  Navy  " })).toEqual({ q0: "Navy" });
    expect(needsYouAnswers(only, { text: "   " })).toBeNull();
  });

  it("keeps an answer's draft unless it went out, and reports failures but not interrupts", async () => {
    const session = makeNeedsYouDraftStore({
      loaded: () => Promise.resolve(),
      holdsThread: () => false,
      subscribe: () => () => undefined,
    });
    const reported: unknown[] = [];
    const answer = (result: AtomCommandResult<unknown, unknown>) => async () =>
      needsYouAnswerSent(result, (error) => reported.push(error));
    session.set("a", "Navy");
    // Cut off on the way, it may never have arrived.
    await session.send("a", answer(AsyncResult.failure(Cause.interrupt())), "Navy");
    expect(session.getSnapshot().drafts).toEqual({ a: "Navy" });
    expect(reported).toEqual([]);
    const declined = new Error("The question was already answered.");
    await session.send("a", answer(AsyncResult.failure(Cause.fail(declined))), "Navy");
    expect(session.getSnapshot().drafts).toEqual({ a: "Navy" });
    expect(reported).toEqual([declined]);
    await session.send("a", answer(AsyncResult.success(undefined)), "Navy");
    expect(session.getSnapshot().drafts).toEqual({});
  });

  it("shows only the version paired with the ask's line, from the timeline or the index", () => {
    // S59: the timeline holds v1 to v3; the ask's current line was shown by v2.
    const version = (attachmentId: string) => ({
      itemId: `item-${attachmentId}`,
      htmlRender: { attachmentId, title: "Logos", height: 300 },
    });
    const versions = [version("render-1"), version("v2"), version("v3")];
    const page = (attachmentId: string | undefined, loaded = versions) => ({
      renderId: "render-1",
      attachmentId,
      versions: loaded,
    });
    expect(needsYouPageFrame(page("v2"), null)).toEqual({
      render: versions[0]!.htmlRender,
      versions: [versions[1]],
    });
    expect(needsYouPageFromIndex(page("v2"))).toBe(false);
    // No version showed the current line yet (its ask is still being recorded, or it is a page
    // asked before versions were recorded): the card offers the thread, not a page.
    expect(needsYouPageFrame(page(undefined), null)).toBeNull();
    expect(needsYouPageFromIndex(page(undefined))).toBe(false);

    // The timeline does not hold the paired version: the index names the page, never its newest.
    const indexed = [
      { renderId: "render-0", title: "Other" },
      { renderId: "render-1", title: "Logos v4" },
    ];
    expect(needsYouPageFromIndex(page("v4"))).toBe(true);
    const frame = needsYouPageFrame(page("v4"), indexed);
    expect(frame?.render.attachmentId).toBe("render-1");
    expect(frame?.versions.map((entry) => entry.htmlRender.attachmentId)).toEqual(["v4"]);
    expect(needsYouPageFrame({ ...page("v4", []), versions: null }, [])).toBeNull();
  });
});
