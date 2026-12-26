// Fork (patches/front-page.md): T3's live parts. The app builds what each part shows and holds the
// user's choices; this script draws them and passes the user's own clicks on.
import {
  FOCUS_METHOD,
  HTML_RENDER_PARTS_METHOD,
  HTML_RENDER_PARTS_PICK_METHOD,
  HTML_RENDER_PARTS_STATE_METHOD,
  HTML_RENDER_WRITTEN_ANSWER_MAX_LENGTH,
} from "./protocol.ts";
import { HIDDEN_CSS, PART_CSS } from "./partsStyle.js";

const app = window.parent;
const framed = app !== window;
const notify = (method, params) => app.postMessage({ jsonrpc: "2.0", method, params }, "*");
const pick = (picked) => notify(HTML_RENDER_PARTS_PICK_METHOD, picked);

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
  node.addEventListener("click", onClick);
  return node;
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
    let next = element.nextElementSibling;
    while (next?.localName === "t3-decided" && decisionOf(next) === "") {
      next = next.nextElementSibling;
    }
    const more = next?.localName === "t3-decided";
    body.classList.toggle("more", more);
    body.replaceChildren(
      h("span", {}, text),
      decision === undefined
        ? ""
        : decision.picked === undefined
          ? h("em", { role: "status" }, decision.label)
          : button(
              { "aria-pressed": decision.picked },
              () => pick({ decision: text }),
              decision.label,
            ),
      // Once for a list of decisions.
      decision?.offline === undefined || more ? "" : h("small", {}, decision.offline),
    );
    return text !== "";
  },

  ask({ id: askId }, view) {
    const { body } = view;
    const ask = state?.asks[askId];
    // The answer and the connection change under the user's hands, so the rest is drawn once and
    // keeps focus.
    const { text, picked: _picked, offline, choices, ...fixed } = ask ?? {};
    const shape = JSON.stringify([fixed, choices?.map(({ picked: _, ...choice }) => choice)]);
    if (view.shape !== shape) {
      view.shape = shape;
      body.replaceChildren(...drawAsk(askId, ask));
    }
    if (ask?.state === "open") {
      body.querySelector("[data-offline]").textContent = offline ?? "";
      for (const option of body.querySelectorAll("[data-choice]")) {
        const choice = choices.find(({ id }) => id === option.dataset.choice);
        option.setAttribute("aria-checked", String(choice.picked));
      }
      const field = body.querySelector("textarea");
      const takenBack = text === "";
      const typing = view.root.activeElement === field;
      if (field && (takenBack || !typing)) field.value = text ?? "";
    }
    return ask !== undefined || !framed;
  },
};

function drawAsk(askId, ask) {
  if (ask === undefined) return framed ? [] : [h("h6", {}, "Live question"), h("p", {}, askId)];
  if (ask.state === "closed") {
    return [h("h6", {}, ask.question), h("p", { role: "status" }, ask.outcome)];
  }
  const options = ask.choices.map((choice) =>
    button(
      { class: "option", role: ask.multiple ? "checkbox" : "radio", "data-choice": choice.id },
      () => pick({ askId, choiceId: choice.id }),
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
  return [
    h("h6", {}, ask.question),
    ask.background === undefined ? "" : h("p", {}, ask.background),
    h("small", { "data-offline": "" }),
    ask.field === undefined ? "" : answerField(askId, ask.field),
    h(
      "div",
      { class: "options", role: ask.multiple ? "group" : "radiogroup", "aria-label": ask.question },
      ...options,
    ),
  ];
}

const APP_BAR_GROWS_MS = 300;

function answerField(askId, name) {
  const field = h("textarea", {
    rows: "2",
    maxlength: HTML_RENDER_WRITTEN_ANSWER_MAX_LENGTH,
    "aria-label": name,
    placeholder: name,
  });
  // focus.js can't see into a part, so the part itself asks for room above the keyboard.
  const askForRoom = () => {
    const { top, bottom } = field.getBoundingClientRect();
    notify(FOCUS_METHOD, { top, bottom });
  };
  let growing;
  field.addEventListener("focus", askForRoom);
  field.addEventListener("input", () => {
    pick({ askId, text: field.value });
    clearTimeout(growing);
    growing = setTimeout(() => field.matches(":focus") && askForRoom(), APP_BAR_GROWS_MS);
  });
  window.addEventListener("resize", () => {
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
  window.addEventListener("message", ({ source, data }) => {
    if (source !== app || data?.method !== HTML_RENDER_PARTS_STATE_METHOD) return;
    state = data.params;
    update();
  });
  let last;
  window.addEventListener(
    "click",
    ({ target }) => {
      const drawn = target.closest?.("[data-pick]");
      // A click on a label clicks its field too, at once, and the second one would take the pick back.
      if (!drawn || drawn === last) return;
      last = drawn;
      setTimeout(() => (last = undefined));
      pick({ pick: drawn.dataset.pick });
    },
    true,
  );
}

document.addEventListener("DOMContentLoaded", update);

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
