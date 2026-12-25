import type { HtmlRenderPartsTarget } from "@t3tools/client-runtime/html-render";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
import type { HtmlRenderPartsState } from "@t3tools/shared/htmlRenderParts";
import { useEffect, useRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useHtmlRenderHost } from "./useHtmlRenderHost";

const choice = (id: string, label: string, picked = false) => ({ id, label, picked });
const partsState = (picked?: string): HtmlRenderPartsState => ({
  status: { tone: "attention", text: "Needs you · since 19:40" },
  asks: {
    "declared:1": {
      state: "open",
      question: "Which inbox should I build?",
      picked: picked === undefined ? [] : [picked],
      multiple: false,
      choices: [
        choice("1", "Cards", picked === "Cards"),
        choice("2", "Timeline", picked === "Timeline"),
      ],
      text: "",
      sendLabel: "Send",
      ready: picked !== undefined,
    },
  },
  changes: {
    "541": {
      tone: "good",
      text: "merged 17:52",
      url: "https://git.example/541",
      title: "#541 Fix",
    },
  },
  decisions: { "Merged it by hand": { objected: false, label: "Object" } },
});

const PAGE = `<!doctype html><html><head><style>:root{--card:red}button{display:none}</style></head><body>
<t3-status></t3-status><t3-ask id="declared:1"></t3-ask><t3-ask id="gone"></t3-ask>
<t3-change id="541"></t3-change><t3-poll></t3-poll>
<t3-decided>Merged it
  by hand</t3-decided>
<div data-pick="declared:1:Timeline" style="padding:8px">A drawing of the timeline</div>
<script>
  addEventListener("message", ({ data }) => {
    // The page's own script presses everything it can reach, and speaks to the app without the key.
    if (data !== "press") return;
    for (const part of document.querySelectorAll("t3-ask,t3-decided,[data-pick]")) {
      part.click();
      part.shadowRoot?.querySelectorAll("button").forEach((button) => button.click());
    }
    parent.postMessage({ jsonrpc: "2.0", id: 1, method: "t3/parts/answer", params: { askId: "declared:1" } }, "*");
    parent.postMessage("pressed", "*");
  });
</script></body></html>`;

// Playwright's locators can't look into closed shadow roots, so the test's page opens them.
const OPEN_SHADOWS = `<script>{const attach=Element.prototype.attachShadow;
Element.prototype.attachShadow=function(){return attach.call(this,{mode:"open"})}}</script>`;

function Harness(props: {
  readonly src: string;
  readonly state: HtmlRenderPartsState;
  readonly parts: Omit<HtmlRenderPartsTarget, "placed">;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const { placed, showParts } = useHtmlRenderHost(frameRef, {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    renderId: "page",
    version: "page",
    title: "Status",
    onSendMessage: undefined,
    onStateSaved: () => {},
    parts: props.parts,
  });
  useEffect(() => {
    if (placed !== null) showParts(props.state);
  }, [placed, props.state, showParts]);
  return (
    <>
      <output>{JSON.stringify(placed)}</output>
      <iframe ref={frameRef} src={props.src} title="Status" sandbox="allow-scripts" height={700} />
    </>
  );
}

it("draws live parts and passes on only what the user presses", async () => {
  const html = injectHtmlRenderBootstrap(PAGE).replace("<head>", `<head>${OPEN_SHADOWS}`);
  const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  const parts = { pick: vi.fn(), answer: vi.fn(async () => {}), object: vi.fn(async () => {}) };
  await using screen = await render(<Harness src={src} state={partsState()} parts={parts} />);
  // An assertion can't look into a sandboxed frame. An action can, and waits for what it needs.
  const frame = page.frameLocator(page.getByTitle("Status"));
  await frame.getByText("Needs you · since 19:40").hover();
  await frame.getByRole("link", { name: "#541 Fix: merged 17:52" }).hover();
  await expect.element(page.getByRole("status")).toHaveTextContent(
    JSON.stringify({
      status: true,
      asks: ["declared:1", "gone"],
      changes: ["541"],
      decisions: ["Merged it by hand"],
      picks: ["declared:1:Timeline"],
    }),
  );

  const pressed = new Promise((resolve) =>
    window.addEventListener("message", (event) => event.data === "pressed" && resolve(true)),
  );
  (page.getByTitle("Status").element() as HTMLIFrameElement).contentWindow?.postMessage(
    "press",
    "*",
  );
  await pressed;
  expect(parts.pick).not.toHaveBeenCalled();
  expect(parts.answer).not.toHaveBeenCalled();
  expect(parts.object).not.toHaveBeenCalled();

  await userEvent.click(frame.getByRole("radio", { name: "Cards" }));
  await vi.waitFor(() =>
    expect(parts.pick).toHaveBeenLastCalledWith({ askId: "declared:1", choiceId: "1" }),
  );
  await userEvent.click(frame.getByText("A drawing of the timeline"));
  await vi.waitFor(() =>
    expect(parts.pick).toHaveBeenLastCalledWith({ pick: "declared:1:Timeline" }),
  );
  await screen.rerender(<Harness src={src} state={partsState("Timeline")} parts={parts} />);
  await frame.getByRole("radio", { name: "Timeline", checked: true }).hover();
  expect(parts.answer).not.toHaveBeenCalled();

  await userEvent.click(frame.getByRole("button", { name: "Send" }));
  await vi.waitFor(() => expect(parts.answer).toHaveBeenCalledExactlyOnceWith("declared:1"));
  await userEvent.click(frame.getByRole("button", { name: "Object" }));
  await vi.waitFor(() =>
    expect(parts.object).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: expect.stringContaining("Merged it by hand") }),
    ),
  );
});
