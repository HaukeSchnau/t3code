import { FOCUS_METHOD } from "./protocol.ts";

function takesText(element) {
  return (
    !!element?.getBoundingClientRect &&
    (element.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(element.tagName))
  );
}

// Fork (patches/html-render-bridge.md): keeps a focused field in view when a keyboard opens.
export function listenForFocus() {
  let lastHeight = window.innerHeight;
  window.addEventListener("resize", () => {
    const shrank = window.innerHeight < lastHeight;
    lastHeight = window.innerHeight;
    const active = document.activeElement;
    if (shrank && takesText(active)) active.scrollIntoView?.({ block: "nearest" });
  });
  window.addEventListener(
    "focusin",
    (event) => {
      const target = event.composedPath()[0];
      if (!takesText(target)) return;
      const { top, bottom } = target.getBoundingClientRect();
      window.parent.postMessage(
        { jsonrpc: "2.0", method: FOCUS_METHOD, params: { top, bottom } },
        "*",
      );
    },
    true,
  );
}
