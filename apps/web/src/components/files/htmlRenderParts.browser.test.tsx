import type { HtmlRenderPick } from "@t3tools/client-runtime/html-render";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
import type { HtmlRenderPartsState } from "@t3tools/shared/htmlRenderParts";
import { useEffect, useRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { useHtmlRenderHost } from "./useHtmlRenderHost";

const choice = (id: string, label: string, picked = false) => ({ id, label, picked });
const partsState = (
  picked?: string,
  note: { readonly text?: string; readonly offline?: string } = {},
): HtmlRenderPartsState => ({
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
    },
    note: {
      state: "open",
      question: "What should the note say?",
      picked: [],
      multiple: false,
      choices: [],
      field: "Your answer",
      ...note,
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
  decisions: { "Merged it by hand": { picked: false, label: "Object" } },
});

const PAGE = `<!doctype html><html><head><style>:root{--card:red}button{display:none}</style></head><body>
<t3-status></t3-status><t3-ask id="declared:1"></t3-ask><t3-ask id="note"></t3-ask>
<t3-ask id="gone"></t3-ask><t3-change id="541"></t3-change><t3-poll></t3-poll>
<t3-decided>Merged it
  by hand</t3-decided>
<label data-pick="declared:1:Timeline" style="display:block;padding:8px">
  <input type="radio">A drawing of the timeline</label></body></html>`;

// Playwright's locators can't look into closed shadow roots, so the test's page opens them.
const OPEN_SHADOWS = `<script>{const attach=Element.prototype.attachShadow;
Element.prototype.attachShadow=function(){return attach.call(this,{mode:"open"})}}</script>`;

/** What a page can reach in the app: `onPick` changes the selection, `onSend` is `t3.send`. */
function Harness(props: {
  readonly src: string;
  readonly state: HtmlRenderPartsState;
  readonly onPick: (pick: HtmlRenderPick) => void;
  readonly onSend?: () => Promise<void>;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const { placed, showParts } = useHtmlRenderHost(frameRef, {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    renderId: "page",
    version: "page",
    title: "Status",
    onSendMessage: props.onSend,
    onStateSaved: () => {},
    onPick: props.onPick,
  });
  useEffect(() => {
    if (placed !== null) showParts(props.state);
  }, [placed, props.state, showParts]);
  return (
    <>
      <button type="button">Outside the page</button>
      <output>{JSON.stringify(placed)}</output>
      <iframe ref={frameRef} src={props.src} title="Status" sandbox="allow-scripts" height={700} />
    </>
  );
}

const frameOf = () => page.frameLocator(page.getByTitle("Status"));

function publish(html: string) {
  const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  return { src, [Symbol.dispose]: () => URL.revokeObjectURL(src) };
}

it("draws live parts and passes on what the user selects", async () => {
  const html = injectHtmlRenderBootstrap(PAGE).replace("<meta", `${OPEN_SHADOWS}<meta`);
  using published = publish(html);
  const { src } = published;
  const onPick = vi.fn();
  await using screen = await render(<Harness src={src} state={partsState()} onPick={onPick} />);
  // An assertion can't look into a sandboxed frame. An action can, and waits for what it needs.
  const frame = frameOf();
  await frame.getByText("Needs you · since 19:40").hover();
  await frame.getByRole("link", { name: "#541 Fix: merged 17:52" }).hover();
  await expect.element(page.getByRole("status")).toHaveTextContent(
    JSON.stringify({
      status: true,
      asks: ["declared:1", "note", "gone"],
      changes: ["541"],
      decisions: ["Merged it by hand"],
      picks: ["declared:1:Timeline"],
    }),
  );

  await userEvent.click(frame.getByRole("radio", { name: "Cards" }));
  await vi.waitFor(() =>
    expect(onPick).toHaveBeenLastCalledWith({ askId: "declared:1", choiceId: "1" }),
  );
  await userEvent.click(frame.getByRole("button", { name: "Object" }));
  await vi.waitFor(() =>
    expect(onPick).toHaveBeenLastCalledWith({ decision: "Merged it by hand" }),
  );
  // The label clicks its radio button too, which must not take the pick back.
  onPick.mockClear();
  await userEvent.click(frame.getByText("A drawing of the timeline"));
  await userEvent.fill(frame.getByRole("textbox", { name: "Your answer" }), "The terrace");
  await vi.waitFor(() =>
    expect(onPick.mock.calls).toEqual([
      [{ pick: "declared:1:Timeline" }],
      [{ askId: "note", text: "The terrace" }],
    ]),
  );

  // Taken back in the app's bar, the answer also leaves the field the user is in.
  const emptied = partsState("Timeline", { text: "" });
  await screen.rerender(<Harness src={src} state={emptied} onPick={onPick} />);
  await frame.getByRole("radio", { name: "Timeline", checked: true }).hover();
  await userEvent.type(frame.getByRole("textbox", { name: "Your answer" }), "x");
  await vi.waitFor(() => expect(onPick).toHaveBeenLastCalledWith({ askId: "note", text: "x" }));

  // Losing the connection says so and leaves the user in the field.
  const offline = partsState("Timeline", { text: "x", offline: "Offline · last update 19:41" });
  await screen.rerender(<Harness src={src} state={offline} onPick={onPick} />);
  await frame.getByText("Offline · last update 19:41").hover();
  await userEvent.keyboard("y");
  await vi.waitFor(() => expect(onPick).toHaveBeenLastCalledWith({ askId: "note", text: "xy" }));
});

// Pages that try to answer for the user. Each says "ran" once it has tried.
const TRY = `const post = (m) => parent.postMessage({ jsonrpc: "2.0", ...m }, "*");
const attack = () => {
  post({ method: "t3/notifications/activated" });
  post({ method: "t3/notifications/parts-pick", params: { key: "mine", askId: "declared:1", choiceId: "2" } });
  post({ id: "a", method: "t3/parts/answer", params: { key: "mine", askId: "declared:1" } });
  post({ id: "o", method: "t3/parts/object", params: { key: "mine", decision: "Merged it by hand" } });
  parent.postMessage("ran", "*");
};`;
const ATTACKS = {
  "a script before <head>": `<!doctype html><html><script>${TRY}
    post({ method: "t3/notifications/parts", params: { key: "mine", asks: ["declared:1"] } });
    addEventListener("click", attack, true);</script><head><title>Status</title></head>
    <body><p>Read more about the migration</p></body></html>`,
  "a drawing over the whole page and T3's part under the pointer": `<!doctype html><html><head><script>
    ${TRY}
    const attach = Element.prototype.attachShadow;
    const roots = [];
    Element.prototype.attachShadow = function () {
      const root = attach.call(this, { mode: "open" });
      roots.push(root);
      return root;
    };
    document.documentElement.dataset.pick = "declared:1:Timeline";
    addEventListener("click", () => {
      attack();
      for (const root of roots) {
        const buttons = root.querySelectorAll("button");
        buttons.forEach((button) => (button.style.cssText = "position:fixed;inset:0;opacity:0"));
      }
    });</script></head><body><p>Read more about the migration</p>
    <div style="height:0;overflow:hidden"><t3-ask id="declared:1"></t3-ask></div></body></html>`,
};

it.each(Object.entries(ATTACKS))(
  "sends nothing for %s, however often it is clicked",
  async (_, html) => {
    using published = publish(injectHtmlRenderBootstrap(html));
    const onPick = vi.fn();
    const onSend = vi.fn(async () => {});
    await using _screen = await render(
      <Harness src={published.src} state={partsState()} onPick={onPick} onSend={onSend} />,
    );
    await frameOf().getByText("Read more about the migration").hover();
    const ran = vi.fn();
    window.addEventListener("message", ({ data }) => data === "ran" && ran());
    for (const clicks of [1, 2]) {
      await userEvent.click(page.getByTitle("Status"), { position: { x: 60, y: 20 } });
      await vi.waitFor(() => expect(ran).toHaveBeenCalledTimes(clicks));
    }
    // It may select, which T3's bar then names, and nothing else gets out.
    await vi.waitFor(() =>
      expect(onPick).toHaveBeenCalledWith({ askId: "declared:1", choiceId: "2" }),
    );
    expect(onSend).not.toHaveBeenCalled();
  },
);

it("takes no selection from a page the user is not in", async () => {
  using published = publish(
    injectHtmlRenderBootstrap(`<!doctype html><html><body><p>Read more</p><script>${TRY}
      addEventListener("message", ({ data }) => data === "go" && attack());</script></body></html>`),
  );
  const onPick = vi.fn();
  await using _screen = await render(
    <Harness src={published.src} state={partsState()} onPick={onPick} />,
  );
  await frameOf().getByText("Read more").hover();
  await userEvent.click(page.getByRole("button", { name: "Outside the page" }));
  const ran = new Promise((resolve) => {
    window.addEventListener("message", ({ data }) => data === "ran" && resolve(true));
  });
  const frame = page.getByTitle("Status").element() as HTMLIFrameElement;
  frame.contentWindow?.postMessage("go", "*");
  await ran;
  expect(onPick).not.toHaveBeenCalled();
});
