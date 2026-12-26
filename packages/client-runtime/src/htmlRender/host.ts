import {
  HtmlRenderSource,
  type HtmlRenderCallToolResult,
  type HtmlRenderSubscriptionEvent,
} from "@t3tools/contracts/htmlRender";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import {
  type HtmlRenderContextRecord,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import {
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  HTML_RENDER_ACTIVATED_METHOD,
  HTML_RENDER_CALL_TOOL_METHOD,
  HTML_RENDER_COPY_METHOD,
  HTML_RENDER_SEND_METHOD,
  HTML_RENDER_STORAGE_MAX_BYTES,
  HTML_RENDER_STORAGE_METHOD,
  HTML_RENDER_SUBSCRIBE_METHOD,
  HTML_RENDER_SUBSCRIPTION_METHOD,
  HTML_RENDER_UNLOAD_METHOD,
  HTML_RENDER_UNSUBSCRIBE_METHOD,
  HTML_RENDER_PARTS_METHOD,
  HTML_RENDER_PARTS_PICK_METHOD,
  HTML_RENDER_PARTS_STATE_METHOD,
  HTML_RENDER_WRITTEN_ANSWER_MAX_LENGTH,
} from "@t3tools/shared/htmlRender";
import { ThreadDecision } from "@t3tools/contracts/threadFrontPage";
import type { HtmlRenderPartsState, HtmlRenderPlacedParts } from "@t3tools/shared/htmlRenderParts";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const MAX_PENDING_REQUESTS = 4;
const MAX_SUBSCRIPTIONS = 8;
const isSource = Schema.is(HtmlRenderSource);
// Page script can post the activated notice during a click's transient activation (about 5 s),
// so every notice earns credit and quick real clicks all work. Messages are capped at 3 per 5 s;
// writes ask first unless the reader let the page keep making them; the server rate-limits tool
// calls. Reads need no click.
const MESSAGE_WINDOW_MS = 5_000;
const MAX_MESSAGES_PER_WINDOW = 3;
const encoder = new TextEncoder();

type JsonRpcId = string | number;

// oxlint-disable-next-line effecttsgo/extends-native-error -- the host is Promise code; this is a throw sentinel, never an Effect failure.
export class HtmlRenderHostRefusal extends Error {}

/** The page version a message comes from. */
export interface HtmlRenderVersion {
  readonly renderId: string;
  /** The version shown, which each send names, so the server binds it to that version's ask. */
  readonly attachmentId: string;
  readonly title: string;
}

/**
 * One tap or keystroke in a page: a choice or the written answer of an ask, a drawing's `data-pick`,
 * or a decision to object to.
 */
export type HtmlRenderPick =
  | { readonly askId: string; readonly choiceId: string }
  | { readonly askId: string; readonly text: string }
  | { readonly pick: string }
  | { readonly decision: string };

/**
 * T3's live parts in a page (patches/front-page.md). The app shows them through `showParts`. The
 * page's own script can post a pick too, so a pick only selects, and T3's bar outside the page sends.
 */
export interface HtmlRenderPartsTarget {
  /** The parts the page has now, or null while it has none. */
  readonly placed: (parts: HtmlRenderPlacedParts | null) => void;
  readonly pick: (pick: HtmlRenderPick) => void;
}

/** A render shown in a thread; pages elsewhere only get `copy`. */
export interface HtmlRenderBridgeTarget extends HtmlRenderVersion {
  readonly send: (message: {
    readonly text: string;
    readonly context: OrchestrationMessageContext;
  }) => Promise<void>;
  readonly callTool: (input: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly confirmed: boolean;
    readonly remember?: boolean;
  }) => Promise<HtmlRenderCallToolResult>;
  /** "remember" allows this call and lets the render make it again without asking. */
  readonly confirm: (request: {
    readonly page: string;
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
    /** Whether the reader may choose "remember". */
    readonly canRemember: boolean;
  }) => Promise<"allow" | "remember" | "decline">;
  /** Calls `listener` with each read until the returned function stops it. */
  readonly subscribe: (
    request: { readonly source: HtmlRenderSource; readonly arguments: Record<string, unknown> },
    listener: (event: HtmlRenderSubscriptionEvent) => void,
  ) => () => void;
  /** Undefined where the live parts stay empty, such as for guests. */
  readonly parts?: HtmlRenderPartsTarget | undefined;
  /** Undefined for viewers who may read the state but not change it, such as guests. */
  readonly saveState: ((state: Readonly<Record<string, string>>) => void) | undefined;
}

export interface HtmlRenderHostOptions {
  readonly post: (message: unknown) => void;
  readonly copy: (text: string) => Promise<void>;
  readonly bridge: HtmlRenderBridgeTarget | undefined;
  /** Milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Resolves the sent message's chip label; defaults to English. */
  readonly resolve?: M;
}

export interface HtmlRenderHost {
  /**
   * Handles one message the page posted; the caller has already checked its source. `active`
   * means the reader is using the frame now: it is focused and has transient user activation.
   */
  readonly receive: (data: unknown, activity: { readonly active: boolean }) => void;
  /** Draws the page's live parts, once the page has said that it has any. */
  readonly showParts: (state: HtmlRenderPartsState) => void;
  readonly dispose: () => void;
}

/** The text carries a reference to the record, so the agent and the chip both see the page. */
export function htmlRenderMessage(
  render: HtmlRenderVersion,
  text: string,
  resolve: M,
  objectsTo?: string,
): { readonly text: string; readonly context: OrchestrationMessageContext } {
  const contextId = toKindScopedComposerContextId("html-render", render.renderId);
  const record: HtmlRenderContextRecord = {
    version: 1,
    kind: "html-render",
    contextId,
    label: resolve(msg`From ${{ title: render.title }}`),
    renderId: render.renderId,
    title: render.title,
    versionId: render.attachmentId,
    ...(objectsTo === undefined ? {} : { objectsTo }),
  };
  return {
    text: `${formatComposerContextReference(record)} ${text}`,
    context: { version: 1, records: [record] },
  };
}

const errorMessage = (error: unknown) =>
  error instanceof Error && error.message.trim() !== "" ? error.message : "Request failed.";

const isId = (value: unknown): value is JsonRpcId =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value));

const isDecision = Schema.is(ThreadDecision);

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];

function readPick({
  askId,
  choiceId,
  text,
  pick,
  decision,
}: Record<PropertyKey, unknown>): HtmlRenderPick | undefined {
  if (typeof pick === "string") return { pick };
  if (typeof decision === "string") {
    const line = decision.replace(/\s+/g, " ").trim();
    return isDecision(line) ? { decision: line } : undefined;
  }
  if (typeof askId !== "string") return undefined;
  if (typeof choiceId === "string") return { askId, choiceId };
  return typeof text === "string" && text.length <= HTML_RENDER_WRITTEN_ANSWER_MAX_LENGTH
    ? { askId, text }
    : undefined;
}

const readState = (value: unknown): Record<string, string> | undefined => {
  if (!Predicate.isObject(value)) return undefined;
  const entries = Object.entries(value);
  return entries.every(([, entry]) => typeof entry === "string") &&
    encoder.encode(JSON.stringify(value)).byteLength <= HTML_RENDER_STORAGE_MAX_BYTES
    ? (Object.fromEntries(entries) as Record<string, string>)
    : undefined;
};

export function makeHtmlRenderHost(options: HtmlRenderHostOptions): HtmlRenderHost {
  let disposed = false;
  let pending = 0;
  const subscriptions = new Map<JsonRpcId, () => void>();
  // One trusted click in the page buys one send or tool call.
  let clickCredit = false;
  let messages: ReadonlyArray<number> = [];
  let shownParts = "";
  const now = options.now ?? Date.now;

  const post = (message: unknown) => {
    if (!disposed) options.post(message);
  };
  const fail = (id: JsonRpcId, code: number, message: string) =>
    post({ jsonrpc: "2.0", id, error: { code, message } });

  const answer = (id: JsonRpcId, run: () => Promise<unknown>) => {
    if (pending >= MAX_PENDING_REQUESTS) {
      fail(id, -32000, "Too many requests in flight.");
      return;
    }
    pending += 1;
    void run().then(
      (result) => {
        pending -= 1;
        post({ jsonrpc: "2.0", id, result: result ?? null });
      },
      (error: unknown) => {
        pending -= 1;
        fail(id, -32000, errorMessage(error));
      },
    );
  };

  const spendClick = (active: boolean) => {
    if (!active || !clickCredit) return false;
    clickCredit = false;
    return true;
  };

  const recentMessages = () => {
    const at = now();
    messages = messages.filter((sent) => at - sent < MESSAGE_WINDOW_MS);
    return messages.length;
  };

  // A request takes the click when it arrives, so two quick clicks make two writes. The server says
  // whether the call reads; a read gives the click back for the write that may follow it.
  const callTool = async (
    bridge: HtmlRenderBridgeTarget,
    name: string,
    args: Record<string, unknown>,
    clicked: boolean,
  ) => {
    let result = await bridge.callTool({ name, arguments: args, confirmed: false });
    if (result._tag !== "ConfirmationRequired" && clicked) clickCredit = true;
    if (result._tag === "ConfirmationRequired") {
      if (!clicked) {
        throw new HtmlRenderHostRefusal(
          "A tool that changes things needs a click in the page, one call per click.",
        );
      }
      const answer =
        result.remembered === true
          ? "allow"
          : await bridge.confirm({
              page: bridge.title,
              tool: result.title,
              arguments: args,
              canRemember: result.canRemember === true,
            });
      if (answer === "decline") throw new HtmlRenderHostRefusal("Declined by the user.");
      result = await bridge.callTool({
        name,
        arguments: args,
        confirmed: true,
        ...(answer === "remember" ? { remember: true } : {}),
      });
    }
    if (result._tag !== "Completed") throw new HtmlRenderHostRefusal("The tool did not run.");
    if (result.isError) {
      throw new HtmlRenderHostRefusal(
        typeof result.value === "string" && result.value.trim() !== ""
          ? result.value
          : `${name} failed.`,
      );
    }
    return result.value;
  };

  const handleRequest = (
    id: JsonRpcId,
    method: string,
    params: Record<PropertyKey, unknown>,
    active: boolean,
  ) => {
    const bridge = options.bridge;
    switch (method) {
      case HTML_RENDER_COPY_METHOD: {
        if (typeof params.text !== "string") {
          fail(id, -32602, "copy needs text.");
          return;
        }
        if (!active) {
          fail(id, -32000, "Copying needs a click in the page.");
          return;
        }
        const text = params.text;
        answer(id, () => options.copy(text));
        return;
      }
      case HTML_RENDER_SEND_METHOD: {
        const text = typeof params.text === "string" ? params.text.trim() : "";
        if (text === "" || text.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
          fail(
            id,
            -32602,
            `send needs text of 1 to ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS} characters.`,
          );
          return;
        }
        if (bridge === undefined) {
          fail(id, -32000, "Only a page shown in a thread can send messages.");
          return;
        }
        if (recentMessages() >= MAX_MESSAGES_PER_WINDOW) {
          fail(id, -32000, "This page sent 3 messages in the last 5 seconds. Wait a moment.");
          return;
        }
        if (!spendClick(active)) {
          fail(id, -32000, "Sending needs a click in the page, one message per click.");
          return;
        }
        const sentAt = now();
        messages = [...messages, sentAt];
        answer(id, () =>
          bridge
            .send(htmlRenderMessage(bridge, text, options.resolve ?? mSource))
            .catch((error: unknown) => {
              // A refused send never went out: the page keeps its click and its place under the
              // cap, so it can try again.
              if (error instanceof HtmlRenderHostRefusal) {
                clickCredit = true;
                const index = messages.indexOf(sentAt);
                if (index !== -1)
                  messages = [...messages.slice(0, index), ...messages.slice(index + 1)];
              }
              throw error;
            }),
        );
        return;
      }
      case HTML_RENDER_CALL_TOOL_METHOD: {
        const name = params.name;
        const args = params.arguments ?? {};
        if (typeof name !== "string" || name.trim() === "" || !Predicate.isObject(args)) {
          fail(id, -32602, "callTool needs a tool name and object arguments.");
          return;
        }
        if (bridge === undefined) {
          fail(id, -32000, "Only a page shown in a thread can call tools.");
          return;
        }
        const clicked = spendClick(active);
        answer(id, () => callTool(bridge, name, args as Record<string, unknown>, clicked));
        return;
      }
      case HTML_RENDER_SUBSCRIBE_METHOD: {
        const source = params.source;
        const args = params.arguments ?? {};
        if (!isSource(source) || !Predicate.isObject(args)) {
          fail(
            id,
            -32602,
            `subscribe needs one of ${HtmlRenderSource.literals.join(", ")} and object arguments.`,
          );
          return;
        }
        if (bridge === undefined) {
          fail(id, -32000, "Only a page shown in a thread can subscribe.");
          return;
        }
        if (subscriptions.has(id) || subscriptions.size >= MAX_SUBSCRIPTIONS) {
          fail(id, -32000, `A page can keep ${MAX_SUBSCRIPTIONS} subscriptions at a time.`);
          return;
        }
        post({ jsonrpc: "2.0", id, result: null });
        const stop = bridge.subscribe(
          { source, arguments: args as Record<string, unknown> },
          (event) =>
            post({
              jsonrpc: "2.0",
              method: HTML_RENDER_SUBSCRIPTION_METHOD,
              params:
                event._tag === "Data" ? { id, value: event.value } : { id, error: event.message },
            }),
        );
        subscriptions.set(id, stop);
        return;
      }
      default:
    }
  };

  const dispose = () => {
    disposed = true;
    for (const stop of subscriptions.values()) stop();
    subscriptions.clear();
  };

  return {
    receive: (data, { active }) => {
      if (disposed || !Predicate.isObject(data) || data.jsonrpc !== "2.0") return;
      const method = data.method;
      if (typeof method !== "string") return;
      const params = Predicate.isObject(data.params) ? data.params : {};
      if (isId(data.id)) {
        handleRequest(data.id, method, params, active);
        return;
      }
      if (method === HTML_RENDER_ACTIVATED_METHOD) {
        if (active) clickCredit = true;
        return;
      }
      if (method === HTML_RENDER_PARTS_METHOD) {
        const status = params.status === true;
        const placed = {
          asks: strings(params.asks),
          changes: strings(params.changes),
          decisions: strings(params.decisions).filter(isDecision),
          picks: strings(params.picks),
        };
        const any = status || Object.values(placed).some((ids) => ids.length > 0);
        options.bridge?.parts?.placed(any ? { status, ...placed } : null);
        return;
      }
      if (method === HTML_RENDER_PARTS_PICK_METHOD) {
        const pick = active ? readPick(params) : undefined;
        if (pick !== undefined) options.bridge?.parts?.pick(pick);
        return;
      }
      if (method === HTML_RENDER_STORAGE_METHOD) {
        const state = readState(params.state);
        if (state !== undefined) options.bridge?.saveState?.(state);
        return;
      }
      if (method === HTML_RENDER_UNSUBSCRIBE_METHOD && isId(params.id)) {
        subscriptions.get(params.id)?.();
        subscriptions.delete(params.id);
        return;
      }
      // A page the frame navigates away from says so first, so the next document gets no bridge.
      if (method === HTML_RENDER_UNLOAD_METHOD) dispose();
    },
    showParts: (state) => {
      const next = JSON.stringify(state);
      if (next === shownParts) return;
      shownParts = next;
      post({ jsonrpc: "2.0", method: HTML_RENDER_PARTS_STATE_METHOD, params: state });
    },
    dispose,
  };
}
