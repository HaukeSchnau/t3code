import { EnvironmentId, ThreadAskId, ThreadId } from "@t3tools/contracts";

import { triagePageSend } from "../needs-you/triageSession";
import type { HtmlRenderBridgeTarget } from "../threads/HtmlRenderWebView";

/** The bridge of a page opened full screen, which reaches its thread when the route names one. */
export function htmlRenderRouteBridge(params: {
  readonly environmentId?: string;
  readonly threadId?: string;
  readonly renderId?: string;
  readonly triage?: "1";
  /**
   * The ask the reader saw with the page on the triage card, which its sends answer. Without one,
   * the page sends nothing: a send from triage always names its ask.
   */
  readonly askId?: string;
  readonly askText?: string;
}): HtmlRenderBridgeTarget | undefined {
  if (!params.environmentId?.trim() || params.threadId === undefined || !params.renderId) {
    return undefined;
  }
  const thread = {
    environmentId: EnvironmentId.make(params.environmentId),
    threadId: ThreadId.make(params.threadId),
  };
  return {
    ...thread,
    renderId: params.renderId,
    send:
      params.triage === "1" && params.askId !== undefined
        ? triagePageSend(thread, {
            id: ThreadAskId.make(params.askId),
            text: params.askText ?? "",
          })
        : undefined,
  };
}
