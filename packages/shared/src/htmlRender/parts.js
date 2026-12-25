// Fork (patches/front-page.md): T3's live parts. The app builds what each part shows and holds the
// user's choices; this script draws them and passes the user's own clicks on.
import {
  FOCUS_METHOD,
  HTML_RENDER_PARTS_ANSWER_METHOD,
  HTML_RENDER_PARTS_METHOD,
  HTML_RENDER_PARTS_OBJECT_METHOD,
  HTML_RENDER_PARTS_PICK_METHOD,
  HTML_RENDER_PARTS_STATE_METHOD,
} from "./protocol.ts";
import { HIDDEN_CSS, PART_CSS } from "./partsStyle.js";

// Taken before any page script runs, so a page that replaces them neither reads the key nor hears
// a click as if it were the user's.
const { apply } = Reflect;
const addListener = EventTarget.prototype.addEventListener;
const app = window.parent;
const framed = app !== window;
const postToApp = app.postMessage.bind(app);

/** The app takes the first key it hears from a document, and this script speaks first. */
const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
  byte.toString(16).padStart(2, "0"),
).join("");

/** Hears only what the browser itself sends: the user's input and the app's messages. */
const listen = (target, type, listener, capture = false) =>
  apply(addListener, target, [type, (event) => event.isTrusted && listener(event), capture]);
const notify = (method, params) =>
  postToApp({ jsonrpc: "2.0", method, params: { key, ...params } }, "*");

let nextId = 0;
const requests = new Map();

function request(method, params) {
  const id = `t3-part-${++nextId}`;
  return new Promise((resolve, reject) => {
    requests.set(id, { resolve, reject });
    postToApp({ jsonrpc: "2.0", id, method, params: { key, ...params } }, "*");
  });
}

/** What the app last pushed. Unset until it does, and for good in an app without live parts. */
let state;

function h(tag, attributes, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined) node.setAttribute(name, value);
  }
  node.append(...children.filter((child) => child !== undefined));
  return node;
}

function button(attributes, onClick, ...children) {
  const node = h("button", { type: "button", ...attributes }, ...children);
  listen(node, "click", () => onClick(node));
  return node;
}

/** A button that sends. When the message does not go out, the reason shows after it. */
function sendButton(label, method, params) {
  return button(
    {},
    (node) => {
      node.disabled = true;
      node.parentNode.querySelector("[role=alert]")?.remove();
      request(method, params).then(
        () => (node.disabled = false),
        (error) => {
          node.disabled = false;
          node.after(h("p", { role: "alert" }, error.message));
        },
      );
    },
    label,
  );
}

const dot = (tone) => h("i", { class: `dot ${tone}` });
const oneLine = (text) => text.replace(/\s+/g, " ").trim();
const decisionOf = (element) => oneLine(element.textContent).slice(0, 400);

// Each draws its part into `view.body` and returns whether there is anything to show. Outside T3,
// as in html_preview, a part stands in for itself, so that an agent sees where it goes.
const PARTS = {
  status(_element, { body }) {
    const status = state?.status ?? (framed ? undefined : { tone: "quiet", text: "Live status" });
    if (status) body.replaceChildren(dot(status.tone), status.text);
    return status !== undefined;
  },

  change({ id }, { body }) {
    const change = state?.changes[id];
    if (change) {
      const label = `${change.title}: ${change.text}`;
      body.replaceChildren(
        h(
          "a",
          { href: change.url, title: change.title, "aria-label": label },
          dot(change.tone),
          change.text,
        ),
      );
    } else if (!framed) body.replaceChildren(dot("quiet"), `Live state of ${id}`);
    return change !== undefined || !framed;
  },

  decided(element, { body }) {
    const text = decisionOf(element);
    const decision = state?.decisions[text];
    body.classList.toggle("more", element.nextElementSibling?.localName === "t3-decided");
    body.replaceChildren(
      h("span", {}, text),
      decision === undefined
        ? ""
        : decision.objected
          ? h("em", { role: "status" }, decision.label)
          : sendButton(decision.label, HTML_RENDER_PARTS_OBJECT_METHOD, { decision: text }),
    );
    return text !== "";
  },

  ask({ id: askId }, view) {
    const { body } = view;
    const ask = state?.asks[askId];
    // Only the answer changes under the user's hands, so the rest is drawn once and keeps focus.
    const { text, ready, picked: _picked, choices, ...fixed } = ask ?? {};
    const shape = JSON.stringify([fixed, choices?.map(({ picked: _, ...choice }) => choice)]);
    if (view.shape !== shape) {
      view.shape = shape;
      body.replaceChildren(...drawAsk(askId, ask));
    }
    if (ask?.state === "open") {
      for (const option of body.querySelectorAll("[data-choice]")) {
        const choice = choices.find(({ id }) => id === option.dataset.choice);
        option.setAttribute("aria-checked", String(choice.picked));
      }
      const field = body.querySelector("textarea");
      // While the user types, the field is ahead of what the app has heard.
      if (field && view.root.activeElement !== field) field.value = text;
      body.querySelector(".send").hidden = !ready;
    }
    return ask !== undefined || !framed;
  },
};

function drawAsk(askId, ask) {
  if (ask === undefined) return framed ? [] : [h("h6", {}, "Live question"), h("p", {}, askId)];
  if (ask.state === "closed") {
    return [h("h6", {}, ask.question), h("p", { role: "status" }, ask.outcome)];
  }
  const pick = (choice) => notify(HTML_RENDER_PARTS_PICK_METHOD, { askId, ...choice });
  const options = ask.choices.map((choice) =>
    button(
      { class: "option", role: ask.multiple ? "checkbox" : "radio", "data-choice": choice.id },
      () => pick({ choiceId: choice.id }),
      h("i", {}),
      h(
        "span",
        {},
        choice.label,
        choice.recommended === undefined ? "" : h("b", {}, choice.recommended),
        choice.description === undefined ? "" : h("small", {}, choice.description),
      ),
    ),
  );
  const send = h(
    "div",
    { class: "send" },
    sendButton(ask.sendLabel, HTML_RENDER_PARTS_ANSWER_METHOD, { askId }),
  );
  return [
    h("h6", {}, ask.question),
    ask.background === undefined ? "" : h("p", {}, ask.background),
    ask.field === undefined ? "" : answerField(ask, pick),
    h(
      "div",
      { class: "options", role: ask.multiple ? "group" : "radiogroup", "aria-label": ask.question },
      ...options,
    ),
    send,
  ];
}

function answerField(ask, pick) {
  const field = h("textarea", { rows: "2", "aria-label": ask.field, placeholder: ask.field });
  listen(field, "input", () => pick({ text: field.value }));
  // focus.js can't see into a part, so the part itself asks for room above the keyboard.
  listen(field, "focus", () => {
    const { top, bottom } = field.getBoundingClientRect();
    postToApp({ jsonrpc: "2.0", method: FOCUS_METHOD, params: { top, bottom } }, "*");
  });
  listen(window, "resize", () => {
    if (field.matches(":focus")) field.scrollIntoView?.({ block: "nearest" });
  });
  return field;
}

const themeSheet = new CSSStyleSheet();
const partSheet = new CSSStyleSheet();
const hiddenSheet = new CSSStyleSheet();
partSheet.replaceSync(PART_CSS);
hiddenSheet.replaceSync(HIDDEN_CSS);

/** Parts take T3's colors from its own sheet, not from what a page made of the variables. */
function followTheme(sheet) {
  const copy = () => themeSheet.replaceSync(sheet.textContent.replaceAll(":root", ".t3"));
  copy();
  new MutationObserver(copy).observe(sheet, {
    childList: true,
    characterData: true,
    subtree: true,
  });
}

const placed = new Map();

for (const [name, draw] of Object.entries(PARTS)) {
  customElements.define(
    `t3-${name}`,
    class extends HTMLElement {
      #view;
      connectedCallback() {
        if (this.#view === undefined) {
          const root = this.attachShadow({ mode: "closed" });
          const body = h("div", { class: `t3 ${name}` });
          root.append(body);
          this.#view = { root, body };
        }
        const view = this.#view;
        placed.set(this, () => {
          view.root.adoptedStyleSheets = draw(this, view) ? [themeSheet, partSheet] : [hiddenSheet];
        });
        update();
      }
      disconnectedCallback() {
        placed.delete(this);
      }
    },
  );
}

/** Whether a `data-pick="ASKID:option label"` names a choice the user has picked. */
function isPicked(pick) {
  for (const [askId, ask] of Object.entries(state.asks)) {
    if (!pick.startsWith(`${askId}:`)) continue;
    return ask.picked.includes(pick.slice(askId.length + 1).trim());
  }
  return false;
}

let lastPlaced = "";

/** Draws every part and tells the app which ones the page has. */
function update() {
  const parts = { status: false, asks: [], changes: [], decisions: [], picks: [] };
  for (const [element, draw] of placed) {
    draw();
    if (element.localName === "t3-status") parts.status = true;
    if (element.localName === "t3-ask") parts.asks.push(element.id);
    if (element.localName === "t3-change") parts.changes.push(element.id);
    if (element.localName === "t3-decided") parts.decisions.push(decisionOf(element));
  }
  for (const drawn of document.querySelectorAll("[data-pick]")) {
    parts.picks.push(drawn.dataset.pick);
    if (state !== undefined) {
      const pressed = String(isPicked(drawn.dataset.pick));
      if (drawn.getAttribute("aria-pressed") !== pressed) {
        drawn.setAttribute("aria-pressed", pressed);
      }
    }
  }
  const now = JSON.stringify(parts);
  if (!framed || document.readyState === "loading" || now === lastPlaced) return;
  lastPlaced = now;
  notify(HTML_RENDER_PARTS_METHOD, parts);
}

const sheet = document.getElementById("t3-theme");
if (sheet) followTheme(sheet);
if (framed) {
  // Speaks before the page does, which settles the key.
  notify(HTML_RENDER_PARTS_METHOD, {});
  listen(window, "message", ({ source, data }) => {
    if (source !== app || data?.jsonrpc !== "2.0") return;
    if (data.method === HTML_RENDER_PARTS_STATE_METHOD) {
      state = data.params;
      update();
      return;
    }
    const waiting = requests.get(data.id);
    if (waiting === undefined) return;
    requests.delete(data.id);
    if (data.error) waiting.reject(new Error(String(data.error.message)));
    else waiting.resolve();
  });
  listen(
    window,
    "click",
    (event) => {
      const drawn = event.target.closest?.("[data-pick]");
      if (drawn) notify(HTML_RENDER_PARTS_PICK_METHOD, { pick: drawn.dataset.pick });
    },
    true,
  );
}

listen(document, "DOMContentLoaded", update);

let scheduled = false;
new MutationObserver(() => {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    if (placed.size > 0 || document.querySelector("[data-pick]") !== null) update();
  });
}).observe(document, {
  childList: true,
  characterData: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["id", "data-pick"],
});
