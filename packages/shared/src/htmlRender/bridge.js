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
  STATE_FRAGMENT_KEY,
} from "./protocol.ts";

const framed = window.parent !== window;

function post(message) {
  window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
}

function readSavedState() {
  const state = Object.create(null);
  try {
    const match = new RegExp(`[#&]${STATE_FRAGMENT_KEY}=([^&]*)`).exec(location.hash);
    const saved = match && JSON.parse(decodeURIComponent(match[1]));
    if (saved && typeof saved === "object") {
      for (const [key, value] of Object.entries(saved)) {
        if (typeof value === "string") state[key] = value;
      }
    }
  } catch {
    // A malformed fragment starts the page without saved state.
  }
  return state;
}

/** A Storage over a plain map. `changed` runs after each change; `maxBytes` caps the whole map. */
function memoryStorage(entries, changed, maxBytes) {
  const has = (key) => Object.prototype.hasOwnProperty.call(entries, key);
  return {
    getItem(key) {
      key = String(key);
      return has(key) ? entries[key] : null;
    },
    setItem(key, value) {
      key = String(key);
      const had = has(key);
      const previous = entries[key];
      entries[key] = String(value);
      if (
        maxBytes !== undefined &&
        new TextEncoder().encode(JSON.stringify(entries)).length > maxBytes
      ) {
        if (had) entries[key] = previous;
        else delete entries[key];
        throw new DOMException(
          `Saved page state is limited to ${maxBytes / 1024} KiB.`,
          "QuotaExceededError",
        );
      }
      changed?.();
    },
    removeItem(key) {
      key = String(key);
      if (!has(key)) return;
      delete entries[key];
      changed?.();
    },
    clear() {
      for (const key of Object.keys(entries)) delete entries[key];
      changed?.();
    },
    key: (index) => Object.keys(entries)[index] ?? null,
    get length() {
      return Object.keys(entries).length;
    },
  };
}

function define(target, name, descriptor) {
  try {
    Object.defineProperty(target, name, { configurable: true, enumerable: true, ...descriptor });
  } catch {
    // A browser that refuses the override keeps its own.
  }
}

// Sandboxed frames throw on the real localStorage, so a shim over the host-stored map replaces it,
// framed or not. Changes go out on the next tick, because a torn-down frame never gets to flush.
const state = readSavedState();
let pendingSave;
function saveNow() {
  if (pendingSave === undefined) return;
  clearTimeout(pendingSave);
  pendingSave = undefined;
  post({ method: HTML_RENDER_STORAGE_METHOD, params: { state } });
}
const localStorage = memoryStorage(
  state,
  () => {
    if (framed && pendingSave === undefined) pendingSave = setTimeout(saveNow);
  },
  HTML_RENDER_STORAGE_MAX_BYTES,
);
define(window, "localStorage", { get: () => localStorage });

function refuses(read) {
  try {
    read();
    return false;
  } catch {
    return true;
  }
}

if (refuses(() => window.sessionStorage)) {
  const sessionStorage = memoryStorage(Object.create(null));
  define(window, "sessionStorage", { get: () => sessionStorage });
}

if (refuses(() => document.cookie)) {
  const cookies = Object.create(null);
  define(document, "cookie", {
    get: () =>
      Object.entries(cookies)
        .map(([name, value]) => `${name}=${value}`)
        .join("; "),
    set(text) {
      const match = /^\s*([^=;\s]+)\s*=\s*([^;]*)/.exec(String(text));
      if (!match) return;
      const expired = /;\s*(?:max-age=(?:0|-)|expires=Thu, 01 Jan 1970)/i.test(String(text));
      if (expired) delete cookies[match[1]];
      else cookies[match[1]] = match[2];
    },
  });
}

function installPageApi() {
  let nextId = 0;
  const calls = new Map();
  const subscriptions = new Map();

  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = "t3-call-" + ++nextId;
      calls.set(id, { resolve, reject });
      post({ id, method, params });
    });
  }

  function subscribe(source, args, onData, onError) {
    if (typeof onData !== "function") throw new TypeError("t3.subscribe needs an onData function.");
    const id = "t3-call-" + ++nextId;
    const subscription = {
      onData,
      onError: typeof onError === "function" ? onError : (error) => console.error(error),
    };
    subscriptions.set(id, subscription);
    calls.set(id, {
      resolve() {},
      reject(error) {
        if (subscriptions.delete(id)) subscription.onError(error);
      },
    });
    post({
      id,
      method: HTML_RENDER_SUBSCRIBE_METHOD,
      params: { source: String(source), arguments: args === undefined ? {} : args },
    });
    return () => {
      if (subscriptions.delete(id))
        post({ method: HTML_RENDER_UNSUBSCRIBE_METHOD, params: { id } });
    };
  }

  window.addEventListener("message", ({ source, data }) => {
    if (source !== window.parent || data?.jsonrpc !== "2.0") return;
    const call = calls.get(data.id);
    if (call) {
      calls.delete(data.id);
      if (data.error) call.reject(new Error(String(data.error.message || "Request failed.")));
      else call.resolve(data.result);
      return;
    }
    if (data.method !== HTML_RENDER_SUBSCRIPTION_METHOD) return;
    const subscription = subscriptions.get(data.params?.id);
    if (!subscription) return;
    if (data.params.error === undefined) subscription.onData(data.params.value);
    else subscription.onError(new Error(String(data.params.error)));
  });

  window.t3 = Object.freeze({
    send: (text) => request(HTML_RENDER_SEND_METHOD, { text: String(text) }).then(() => {}),
    callTool: (name, args) =>
      request(HTML_RENDER_CALL_TOOL_METHOD, {
        name: String(name),
        arguments: args === undefined ? {} : args,
      }),
    copy: (text) => request(HTML_RENDER_COPY_METHOD, { text: String(text) }).then(() => {}),
    subscribe,
  });
}

if (framed) {
  window.addEventListener("pagehide", () => {
    saveNow();
    post({ method: HTML_RENDER_UNLOAD_METHOD });
  });
  window.addEventListener(
    "click",
    (event) => {
      if (event.isTrusted) post({ method: HTML_RENDER_ACTIVATED_METHOD });
    },
    true,
  );
  installPageApi();
}
