import {
  type HtmlRenderHost,
  HtmlRenderHostRefusal,
  type HtmlRenderPartsTarget,
  makeHtmlRenderHost,
} from "@t3tools/client-runtime/html-render";
import { followHtmlRenderSubscription } from "@t3tools/client-runtime/state/html-render";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  HtmlRenderState,
  OrchestrationMessageContext,
  ThreadId,
} from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import type { HtmlRenderPartsState, HtmlRenderPlacedParts } from "@t3tools/shared/htmlRenderParts";
import { type RefObject, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { requestConfirmAnswer } from "~/confirmDialog";
import { useStableCallback } from "~/hooks/useStableCallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { htmlRenderEnvironment } from "~/state/htmlRender";
import { useAtomCommand } from "~/state/use-atom-command";

/** What a page shown in a thread may reach through `window.t3`. */
export interface HtmlRenderPageBridge {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly renderId: string;
  /** The version shown, which each send names (`HtmlRenderBridgeTarget.attachmentId`). */
  readonly version: string;
  readonly title: string;
  /** Undefined where this view cannot send, such as a held timeline. */
  readonly onSendMessage:
    | ((message: {
        readonly text: string;
        readonly context: OrchestrationMessageContext;
      }) => Promise<void>)
    | undefined;
  readonly onStateSaved: (state: HtmlRenderState) => void;
  /** Undefined where T3's live parts can't send, such as a held timeline. */
  readonly parts: Omit<HtmlRenderPartsTarget, "placed"> | undefined;
}

const unavailable = async () =>
  new HtmlRenderHostRefusal((await getMessages())(msg("Messages are not available here.")));

const commandFailure = (result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}) => {
  const error = squashAtomCommandFailure(result);
  return new HtmlRenderHostRefusal(
    error instanceof Error && error.message.trim() !== "" ? error.message : "Request failed.",
  );
};

/**
 * Answers the page's `window.t3` requests; without a bridge it can only copy. Returns T3's live
 * parts the page has, once it has any, and what draws them.
 */
export function useHtmlRenderHost(
  frameRef: RefObject<HTMLIFrameElement | null>,
  bridge: HtmlRenderPageBridge | undefined,
) {
  const callTool = useAtomCommand(htmlRenderEnvironment.callTool, { reportFailure: false });
  const readLive = useEffectEvent(() => ({ bridge, callTool }));
  const bridged = bridge !== undefined;
  const [placed, setPlaced] = useState<HtmlRenderPlacedParts | null>(null);
  const shownHost = useRef<HtmlRenderHost | null>(null);
  const showParts = useStableCallback((state: HtmlRenderPartsState) =>
    shownHost.current?.showParts(state),
  );
  // At commit, before a fast page posts: T3's script in the page speaks first, and the host trusts
  // the first key it hears (`HtmlRenderPartsTarget`).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The page posts to this window; listen while the frame is mounted.
  useLayoutEffect(() => {
    const target = () => frameRef.current?.contentWindow ?? null;
    const live = () => {
      const current = readLive().bridge;
      if (current === undefined) throw new HtmlRenderHostRefusal("This page has no thread.");
      return current;
    };
    const host = makeHtmlRenderHost({
      // Opaque origins require "*"; the window reference scopes delivery to this frame.
      post: (message) => target()?.postMessage(message, "*"),
      copy: (text) => navigator.clipboard.writeText(text),
      // Each page document gets its own host, so its render and title are fixed for the host's life.
      bridge: bridged
        ? {
            renderId: live().renderId,
            attachmentId: live().version,
            title: live().title,
            send: async (message) => {
              const send = live().onSendMessage;
              if (send === undefined) throw await unavailable();
              await send(message);
            },
            callTool: async (input) => {
              const { environmentId, threadId, renderId } = live();
              const result = await readLive().callTool({
                environmentId,
                input: { threadId, renderId, ...input },
              });
              if (result._tag !== "Success") throw commandFailure(result);
              return result.value;
            },
            confirm: async ({ page, tool, arguments: args, canRemember }) => {
              const m = await getMessages();
              const answer = await requestConfirmAnswer(
                `${m(msg`Allow ${{ page }} to run ${{ tool }}?`)}\n${JSON.stringify(args, null, 2)}`,
                canRemember ? { rememberLabel: m(msg("Always allow this page")) } : undefined,
              );
              if (answer === undefined) {
                throw new HtmlRenderHostRefusal("T3 could not ask for approval here.");
              }
              return answer === "remember" ? "remember" : answer ? "allow" : "decline";
            },
            subscribe: (request, listener) => {
              const { environmentId, threadId, renderId } = live();
              return followHtmlRenderSubscription(
                appAtomRegistry,
                htmlRenderEnvironment.subscription({
                  environmentId,
                  input: { threadId, renderId, ...request },
                }),
                listener,
              );
            },
            saveState: (state) => live().onStateSaved(state),
            parts: {
              placed: setPlaced,
              pick: (pick) => live().parts?.pick(pick),
              answer: async (askId) => {
                const { parts } = live();
                if (parts === undefined) throw await unavailable();
                await parts.answer(askId);
              },
              object: async (message) => {
                const { parts } = live();
                if (parts === undefined) throw await unavailable();
                await parts.object(message);
              },
            },
          }
        : undefined,
    });
    shownHost.current = host;
    const receive = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (frame === null || event.source !== frame.contentWindow) return;
      host.receive(event.data, {
        active: document.activeElement === frame && navigator.userActivation?.isActive !== false,
      });
    };
    // A reload remounts the frame, so a second load is another document the page navigated to.
    // It gets no bridge, as mobile's relay drops a navigated page.
    const frame = frameRef.current;
    let loads = 0;
    const loaded = () => {
      loads += 1;
      if (loads > 1) host.dispose();
    };
    frame?.addEventListener("load", loaded);
    window.addEventListener("message", receive);
    return () => {
      frame?.removeEventListener("load", loaded);
      window.removeEventListener("message", receive);
      shownHost.current = null;
      host.dispose();
    };
  }, [frameRef, bridged]);
  return { placed, showParts };
}
