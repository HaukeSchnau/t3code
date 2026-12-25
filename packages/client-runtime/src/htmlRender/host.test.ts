import type { HtmlRenderCallToolResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { type HtmlRenderBridgeTarget, HtmlRenderHostRefusal, makeHtmlRenderHost } from "./host.ts";

const active = { active: true };
const idle = { active: false };
const click = { jsonrpc: "2.0", method: "t3/notifications/activated" };
const send = (id: string, text: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "t3/send",
  params: { text },
});
const callTool = (id: string, name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "t3/call-tool",
  params: { name, arguments: args },
});

function setup(
  overrides: Partial<HtmlRenderBridgeTarget> = {},
  bridge = true,
  now: () => number = () => 0,
) {
  const posted: Array<Record<string, unknown>> = [];
  const waiting = new Map<unknown, (message: Record<string, unknown>) => void>();
  const sent: Array<Parameters<HtmlRenderBridgeTarget["send"]>[0]> = [];
  const toolCalls: Array<Parameters<HtmlRenderBridgeTarget["callTool"]>[0]> = [];
  const saved: Array<Readonly<Record<string, string>>> = [];
  const host = makeHtmlRenderHost({
    post: (message) => {
      const record = message as Record<string, unknown>;
      posted.push(record);
      waiting.get(record.id)?.(record);
    },
    copy: async () => undefined,
    now,
    bridge: bridge
      ? {
          renderId: "thread-1-0f6b2b4e-html",
          attachmentId: "thread-1-0f6b2b4e-html-v2",
          title: "Quiz",
          send: async (message) => {
            sent.push(message);
          },
          callTool: async (input) => {
            toolCalls.push(input);
            return { _tag: "Completed", isError: false, value: { ok: true } };
          },
          confirm: async () => "allow",
          subscribe: () => () => undefined,
          saveState: (state) => saved.push(state),
          ...overrides,
        }
      : undefined,
  });
  /** Resolves once the host has answered the request with this id. */
  const response = (id: string) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const answered = posted.find((message) => message.id === id);
      if (answered === undefined) waiting.set(id, resolve);
      else resolve(answered);
    });
  return { host, posted, sent, toolCalls, saved, response };
}

describe("makeHtmlRenderHost", () => {
  it("takes quick real clicks and caps messages, not tool calls", async () => {
    let time = 0;
    const { host, sent, toolCalls, response } = setup({}, true, () => time);
    const act = async (at: number, request: Record<string, unknown>) => {
      time = at;
      host.receive(click, active);
      host.receive(request, active);
      return response(String(request.id));
    };
    // Three reads and a send, half a second apart, are four real clicks.
    await act(0, callTool("a", "t3_thread_read"));
    await act(500, callTool("b", "t3_thread_read"));
    await act(1_000, callTool("c", "t3_thread_read"));
    await act(1_500, send("pick", "One"));
    // Page script can post the notice itself while the click's activation lasts.
    await act(1_600, send("second", "Two"));
    await act(1_700, send("third", "Three"));
    const capped = await act(1_800, send("capped", "Four"));
    await act(6_600, send("later", "Five"));

    expect(toolCalls).toHaveLength(3);
    expect(sent.map((message) => message.text.split(") ")[1])).toEqual([
      "One",
      "Two",
      "Three",
      "Five",
    ]);
    expect(capped).toMatchObject({ error: { message: expect.stringContaining("Wait a moment") } });
  });

  it("sends one message per click, marked as coming from the page", async () => {
    const sent: Array<Parameters<HtmlRenderBridgeTarget["send"]>[0]> = [];
    let busy = false;
    const { host, response } = setup({
      send: async (message) => {
        if (busy) throw new HtmlRenderHostRefusal("Still sending the last reply.");
        sent.push(message);
      },
    });
    host.receive(click, active);
    host.receive(send("first", "  Answer B "), active);
    host.receive(send("second", "Answer C"), active);

    expect(sent).toHaveLength(1);
    const [message] = sent;
    expect(message?.text).toMatch(
      /^\[From Quiz\]\(t3-context:\/\/v1\/html-render\/[^)]+\) Answer B$/,
    );
    // It names the version shown, so the server binds it to the ask that version raised.
    expect(message?.context.records).toEqual([
      expect.objectContaining({
        kind: "html-render",
        renderId: "thread-1-0f6b2b4e-html",
        versionId: "thread-1-0f6b2b4e-html-v2",
      }),
    ]);
    expect(await response("first")).toMatchObject({ result: null });
    expect(await response("second")).toMatchObject({ error: { code: -32000 } });

    // Sends the client refused never went out: the click and the cap do not count them, so the
    // page can try again.
    busy = true;
    host.receive(click, active);
    for (const id of ["busy-1", "busy-2", "busy-3"]) {
      host.receive(send(id, "Answer D"), active);
      expect(await response(id)).toMatchObject({
        error: { code: -32000, message: "Still sending the last reply." },
      });
    }
    busy = false;
    host.receive(send("retry", "Answer D"), active);
    expect(await response("retry")).toMatchObject({ result: null });
    expect(sent).toHaveLength(2);
  });

  it("gives no credit for a click while the reader is not using the frame", async () => {
    const { host, sent, response } = setup();
    host.receive(click, idle);
    host.receive(send("background", "hi"), active);
    host.receive(click, active);
    host.receive(send("unfocused", "hi"), idle);
    expect(sent).toEqual([]);
    expect(await response("background")).toMatchObject({ error: { code: -32000 } });
    expect(await response("unfocused")).toMatchObject({ error: { code: -32000 } });
  });

  it("refuses empty text", async () => {
    const { host, response } = setup();
    host.receive(click, active);
    host.receive(send("empty", "   "), active);
    expect(await response("empty")).toMatchObject({ error: { code: -32602 } });
  });

  it("asks before a tool that changes things and returns its result", async () => {
    const results: Array<HtmlRenderCallToolResult> = [
      { _tag: "ConfirmationRequired", title: "Send to a T3 thread" },
      { _tag: "Completed", isError: false, value: { sequence: 3 } },
    ];
    const asked: Array<unknown> = [];
    const { host, toolCalls, response } = setup({
      callTool: async (input) => {
        toolCalls.push(input);
        return results.shift()!;
      },
      confirm: async (request) => {
        asked.push(request);
        return "allow";
      },
    });
    host.receive(click, active);
    host.receive(callTool("send", "t3_thread_send", { message: "go" }), active);

    expect(await response("send")).toMatchObject({ result: { sequence: 3 } });
    expect(asked).toEqual([
      {
        page: "Quiz",
        tool: "Send to a T3 thread",
        arguments: { message: "go" },
        canRemember: false,
      },
    ]);
    expect(toolCalls.map((call) => call.confirmed)).toEqual([false, true]);
  });

  it("does not run a tool the reader declined", async () => {
    const { host, toolCalls, response } = setup({
      callTool: async (input) => {
        toolCalls.push(input);
        return { _tag: "ConfirmationRequired", title: "Interrupt a thread" };
      },
      confirm: async () => "decline",
    });
    host.receive(click, active);
    host.receive(callTool("interrupt", "t3_thread_interrupt"), active);
    expect(await response("interrupt")).toMatchObject({
      error: { message: "Declined by the user." },
    });
    expect(toolCalls).toHaveLength(1);
  });

  it("runs reads when the page opens and needs a click only for a tool that changes things", async () => {
    const { host, toolCalls, response } = setup({
      callTool: async (input) => {
        toolCalls.push(input);
        return input.name === "t3_thread_send" && input.confirmed !== true
          ? { _tag: "ConfirmationRequired", title: "Send to a T3 thread" }
          : { _tag: "Completed", isError: false, value: { ok: true } };
      },
    });
    host.receive(callTool("list", "follow_ups"), idle);
    expect(await response("list")).toMatchObject({ result: { ok: true } });

    host.receive(callTool("unclicked", "t3_thread_send"), idle);
    expect(await response("unclicked")).toMatchObject({
      error: { message: expect.stringContaining("needs a click") },
    });

    // A read the page makes before its write leaves the click to the write.
    host.receive(click, active);
    host.receive(callTool("before", "follow_ups"), active);
    expect(await response("before")).toMatchObject({ result: { ok: true } });
    host.receive(callTool("clicked", "t3_thread_send"), active);
    expect(await response("clicked")).toMatchObject({ result: { ok: true } });
    expect(toolCalls.map((call) => [call.name, call.confirmed])).toEqual([
      ["follow_ups", false],
      ["t3_thread_send", false],
      ["follow_ups", false],
      ["t3_thread_send", false],
      ["t3_thread_send", true],
    ]);
  });

  it("gives each of two quick clicks its own save while the server answers", async () => {
    const answer = Promise.withResolvers<void>();
    const { host, response } = setup({
      callTool: async (input) => {
        if (input.confirmed) return { _tag: "Completed", isError: false, value: { saved: true } };
        await answer.promise;
        return { _tag: "ConfirmationRequired", title: "Save a follow-up" };
      },
    });
    host.receive(click, active);
    host.receive(callTool("first", "follow_up_save"), active);
    host.receive(click, active);
    host.receive(callTool("second", "follow_up_save"), active);
    answer.resolve();
    expect(await response("first")).toMatchObject({ result: { saved: true } });
    expect(await response("second")).toMatchObject({ result: { saved: true } });
  });

  it("lets the reader allow a page to keep calling a tool without asking", async () => {
    let remembered = false;
    const asked: Array<unknown> = [];
    const { host, toolCalls, response } = setup({
      callTool: async (input) => {
        toolCalls.push(input);
        if (input.confirmed === true) {
          remembered ||= input.remember === true;
          return { _tag: "Completed", isError: false, value: { saved: true } };
        }
        return {
          _tag: "ConfirmationRequired",
          title: "Save a follow-up",
          canRemember: true,
          remembered,
        };
      },
      confirm: async (request) => {
        asked.push(request);
        return "remember";
      },
    });
    host.receive(click, active);
    host.receive(callTool("first", "follow_up_save", { title: "A" }), active);
    expect(await response("first")).toMatchObject({ result: { saved: true } });
    host.receive(click, active);
    host.receive(callTool("second", "follow_up_save", { title: "B" }), active);
    expect(await response("second")).toMatchObject({ result: { saved: true } });

    expect(asked).toEqual([expect.objectContaining({ canRemember: true })]);
    expect(
      toolCalls.filter((call) => call.confirmed === true).map((call) => call.remember),
    ).toEqual([true, undefined]);
  });

  it("passes a subscription's reads to the page until it unsubscribes or the page goes", async () => {
    const listeners = new Map<string, Parameters<HtmlRenderBridgeTarget["subscribe"]>[1]>();
    const stopped: Array<string> = [];
    const { host, posted, response } = setup({
      subscribe: (request, listener) => {
        listeners.set(request.source, listener);
        return () => stopped.push(request.source);
      },
    });
    const subscribe = (id: string, source: string) => ({
      jsonrpc: "2.0",
      id,
      method: "t3/subscribe",
      params: { source, arguments: {} },
    });
    host.receive(subscribe("follow", "follow_ups"), idle);
    host.receive(subscribe("threads", "threads"), idle);
    host.receive(subscribe("unknown", "weather"), idle);
    expect(await response("follow")).toMatchObject({ result: null });
    expect(await response("unknown")).toMatchObject({ error: { code: -32602 } });

    listeners.get("follow_ups")?.({ _tag: "Data", value: { followUps: [] } });
    listeners.get("follow_ups")?.({ _tag: "Failed", message: "Could not read follow-ups" });
    expect(posted.filter((message) => message.method === "t3/notifications/subscription")).toEqual([
      {
        jsonrpc: "2.0",
        method: "t3/notifications/subscription",
        params: { id: "follow", value: { followUps: [] } },
      },
      {
        jsonrpc: "2.0",
        method: "t3/notifications/subscription",
        params: { id: "follow", error: "Could not read follow-ups" },
      },
    ]);

    host.receive(
      { jsonrpc: "2.0", method: "t3/notifications/unsubscribe", params: { id: "follow" } },
      idle,
    );
    expect(stopped).toEqual(["follow_ups"]);
    host.dispose();
    expect(stopped).toEqual(["follow_ups", "threads"]);
  });

  it("ends the bridge when the page's document goes, before another loads in its frame", async () => {
    const stopped: Array<string> = [];
    const { host, posted, toolCalls } = setup({
      subscribe: (request) => () => stopped.push(request.source),
    });
    host.receive(
      {
        jsonrpc: "2.0",
        id: "s",
        method: "t3/subscribe",
        params: { source: "threads", arguments: {} },
      },
      idle,
    );
    host.receive({ jsonrpc: "2.0", method: "t3/notifications/unload" }, idle);
    host.receive(callTool("replacement", "follow_ups"), idle);
    expect(stopped).toEqual(["threads"]);
    expect(toolCalls).toEqual([]);
    expect(posted.some((message) => message.id === "replacement")).toBe(false);
  });

  it("rejects with the tool's own error text", async () => {
    const { host, response } = setup({
      callTool: async () => ({ _tag: "Completed", isError: true, value: "Thread not found." }),
    });
    host.receive(click, active);
    host.receive(callTool("read", "t3_thread_list"), active);
    expect(await response("read")).toMatchObject({ error: { message: "Thread not found." } });
  });

  it("saves state only for viewers who may change it, within the size cap", () => {
    const writer = setup();
    writer.host.receive(
      { jsonrpc: "2.0", method: "t3/notifications/storage", params: { state: { a: "1" } } },
      idle,
    );
    writer.host.receive(
      {
        jsonrpc: "2.0",
        method: "t3/notifications/storage",
        params: { state: { big: "x".repeat(70 * 1024) } },
      },
      idle,
    );
    expect(writer.saved).toEqual([{ a: "1" }]);

    const guest = setup({ saveState: undefined });
    guest.host.receive(
      { jsonrpc: "2.0", method: "t3/notifications/storage", params: { state: { a: "1" } } },
      idle,
    );
    expect(guest.saved).toEqual([]);
  });

  it("lets a page outside a thread copy but not send", async () => {
    const { host, response } = setup({}, false);
    host.receive(click, active);
    host.receive(send("send", "hi"), active);
    host.receive({ jsonrpc: "2.0", id: "copy", method: "t3/copy", params: { text: "x" } }, active);
    expect(await response("send")).toMatchObject({ error: { code: -32000 } });
    expect(await response("copy")).toMatchObject({ result: null });
  });
});

describe("live parts", () => {
  const key = "key-of-t3s-script";
  const parts = (id: string | undefined, method: string, params: Record<string, unknown> = {}) => ({
    jsonrpc: "2.0",
    ...(id === undefined ? {} : { id }),
    method,
    params: { key, ...params },
  });
  const setupParts = () => {
    const calls: Array<unknown> = [];
    const run = setup({
      parts: {
        placed: (placed) => calls.push(["placed", placed]),
        pick: (pick) => calls.push(["pick", pick]),
        answer: async (askId) => void calls.push(["answer", askId]),
        object: async ({ context }) => void calls.push(["object", context.records]),
      },
    });
    run.host.receive(parts(undefined, "t3/notifications/parts"), idle);
    calls.length = 0;
    return { ...run, calls };
  };

  it("says which parts a page has, also when it has only a status", () => {
    const { host, calls } = setupParts();
    host.receive(parts(undefined, "t3/notifications/parts", { status: true }), idle);
    host.receive(parts(undefined, "t3/notifications/parts", {}), idle);
    const none = { asks: [], changes: [], decisions: [], picks: [] };
    expect(calls).toEqual([
      ["placed", { status: true, ...none }],
      ["placed", null],
    ]);
  });

  it("takes picks for free and sends one answer or objection per click", async () => {
    const { host, calls, response } = setupParts();
    host.receive(parts(undefined, "t3/notifications/parts-pick", { pick: "ask-1:Cards" }), idle);
    host.receive(parts("early", "t3/parts/answer", { askId: "ask-1" }), active);
    expect((await response("early")).error).toBeDefined();

    host.receive(click, active);
    host.receive(parts("first", "t3/parts/answer", { askId: "ask-1" }), active);
    host.receive(parts("second", "t3/parts/answer", { askId: "ask-1" }), active);
    expect((await response("first")).error).toBeUndefined();
    expect((await response("second")).error).toBeDefined();

    host.receive(click, active);
    host.receive(parts("object", "t3/parts/object", { decision: "Merged it" }), active);
    expect((await response("object")).error).toBeUndefined();
    expect(calls).toMatchObject([
      ["pick", { pick: "ask-1:Cards" }],
      ["answer", "ask-1"],
      ["object", [{ kind: "html-render", objectsTo: "Merged it" }]],
    ]);
  });

  it("takes nothing for the parts from a page's own script", async () => {
    const { host, calls, response } = setupParts();
    const forged = { key: "guessed" };
    host.receive(parts(undefined, "t3/notifications/parts", { ...forged, asks: ["ask-1"] }), idle);
    host.receive(parts(undefined, "t3/notifications/parts-pick", { ...forged, pick: "a:b" }), idle);
    host.receive(click, active);
    host.receive(parts("forged", "t3/parts/answer", { ...forged, askId: "ask-1" }), active);
    expect((await response("forged")).error).toBeDefined();
    host.receive(parts("bare", "t3/parts/object", { key: undefined, decision: "x" }), active);
    expect((await response("bare")).error).toBeDefined();
    expect(calls).toEqual([]);

    // Nor before any key is known.
    const fresh = setup({
      parts: { placed() {}, pick() {}, answer: async () => {}, object: async () => {} },
    });
    fresh.host.receive(click, active);
    fresh.host.receive(parts("unset", "t3/parts/answer", { key: undefined, askId: "a" }), active);
    expect((await fresh.response("unset")).error).toBeDefined();
  });
});
