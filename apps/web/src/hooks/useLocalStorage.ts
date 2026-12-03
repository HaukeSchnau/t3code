import * as Schema from "effect/Schema";
import * as Record from "effect/Record";
import { useSyncExternalStore } from "react";

export class LocalStorageOperationError extends Schema.TaggedError<LocalStorageOperationError>()(
  "LocalStorageOperationError",
  {
    operation: Schema.Literals(["read", "decode", "encode", "update", "write", "remove", "notify"]),
    storageKey: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} local storage item ${this.storageKey}.`;
  }
}

const fallbackStorage: Storage = (() => {
  const store = new Map<string, string>();
  return {
    clear: () => store.clear(),
    getItem: (_) => store.get(_) ?? null,
    key: (_) => Record.keys(store).at(_) ?? null,
    get length() {
      return store.size;
    },
    removeItem: (_) => store.delete(_),
    setItem: (_, value) => store.set(_, value),
  };
})();

const getStorage = (): Storage =>
  typeof window !== "undefined" ? window.localStorage : fallbackStorage;

// Values the browser refused to store for writers that opted in with `keepRejected`, so this
// session still reads them back. A later write or another tab's change to the key supersedes them.
const unsavedValues = new Map<string, string>();
let watchingOtherTabs = false;
const keepUnsaved = (key: string, value: string) => {
  unsavedValues.set(key, value);
  if (watchingOtherTabs || typeof window === "undefined") return;
  watchingOtherTabs = true;
  // Capture listeners run first at the target, so subscribers added earlier re-read fresh values.
  window.addEventListener(
    "storage",
    (event) => {
      if (event.key === null) unsavedValues.clear();
      else unsavedValues.delete(event.key);
    },
    { capture: true },
  );
};

const read = (key: string) => {
  const unsaved = unsavedValues.get(key);
  if (unsaved !== undefined) return unsaved;
  try {
    return getStorage().getItem(key);
  } catch (cause) {
    throw new LocalStorageOperationError({ operation: "read", storageKey: key, cause });
  }
};

const jsonDecoders = new WeakMap<Schema.Top, (input: string) => unknown>();
const jsonEncoders = new WeakMap<Schema.Top, (input: unknown) => string>();

function getJsonDecoder<T, E>(schema: Schema.Codec<T, E>): (input: string) => T {
  let cached = jsonDecoders.get(schema);
  if (!cached) {
    cached = Schema.decodeSync(Schema.fromJsonString(schema)) as (input: string) => unknown;
    jsonDecoders.set(schema, cached);
  }
  return cached as (input: string) => T;
}

function getJsonEncoder<T, E>(schema: Schema.Codec<T, E>): (input: T) => string {
  let cached = jsonEncoders.get(schema);
  if (!cached) {
    cached = Schema.encodeSync(Schema.fromJsonString(schema)) as (input: unknown) => string;
    jsonEncoders.set(schema, cached);
  }
  return cached as (input: T) => string;
}

const decode = <T, E>(key: string, schema: Schema.Codec<T, E>, value: string) => {
  try {
    return getJsonDecoder(schema)(value);
  } catch (cause) {
    throw new LocalStorageOperationError({ operation: "decode", storageKey: key, cause });
  }
};

const encode = <T, E>(key: string, schema: Schema.Codec<T, E>, value: T) => {
  try {
    return getJsonEncoder(schema)(value);
  } catch (cause) {
    throw new LocalStorageOperationError({ operation: "encode", storageKey: key, cause });
  }
};

export const getLocalStorageItem = <T, E>(key: string, schema: Schema.Codec<T, E>): T | null => {
  const item = read(key);
  return item === null ? null : decode(key, schema, item);
};

const writeItem = (key: string, value: string, keepRejected: boolean) => {
  try {
    getStorage().setItem(key, value);
    unsavedValues.delete(key);
  } catch (cause) {
    if (keepRejected) keepUnsaved(key, value);
    else unsavedValues.delete(key);
    throw new LocalStorageOperationError({ operation: "write", storageKey: key, cause });
  }
};

export const setLocalStorageItem = <T, E>(key: string, value: T, schema: Schema.Codec<T, E>) =>
  writeItem(key, encode(key, schema, value), false);

export const removeLocalStorageItem = (key: string) => {
  unsavedValues.delete(key);
  try {
    getStorage().removeItem(key);
  } catch (cause) {
    throw new LocalStorageOperationError({ operation: "remove", storageKey: key, cause });
  }
};

const LOCAL_STORAGE_CHANGE_EVENT = "t3code:local_storage_change";

interface LocalStorageChangeDetail {
  key: string;
}

function dispatchLocalStorageChange(key: string) {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent<LocalStorageChangeDetail>(LOCAL_STORAGE_CHANGE_EVENT, {
        detail: { key },
      }),
    );
  } catch (cause) {
    throw new LocalStorageOperationError({ operation: "notify", storageKey: key, cause });
  }
}

function readSerializedValue(key: string): string | null {
  try {
    return read(key);
  } catch (error) {
    console.error("[LOCALSTORAGE] Could not read stored value.", error);
    return null;
  }
}

function decodeOrInitial<T, E>(
  key: string,
  schema: Schema.Codec<T, E>,
  serializedValue: string | null,
  initialValue: T,
): T {
  if (serializedValue === null) {
    return initialValue;
  }
  try {
    return decode(key, schema, serializedValue);
  } catch (error) {
    console.error("[LOCALSTORAGE] Could not decode stored value.", error);
    return initialValue;
  }
}

export function readLocalStorageValue<T, E>(
  key: string,
  initialValue: T,
  schema: Schema.Codec<T, E>,
): T {
  return decodeOrInitial(key, schema, readSerializedValue(key), initialValue);
}

const localStorageListeners = new Map<string, Set<() => void>>();
let attachedStorageWindow: Window | null = null;

function handleSharedStorageChange(event: StorageEvent) {
  if (event.key === null) {
    for (const listeners of Array.from(localStorageListeners.values())) {
      for (const listener of Array.from(listeners)) listener();
    }
    return;
  }
  const listeners = localStorageListeners.get(event.key);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) listener();
}

function handleSharedLocalChange(event: Event) {
  const key = (event as CustomEvent<LocalStorageChangeDetail>).detail?.key;
  if (typeof key !== "string") return;
  const listeners = localStorageListeners.get(key);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) listener();
}

/** Fires on writes from this tab and from other tabs. */
export function subscribeLocalStorageKey(key: string, onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  if (attachedStorageWindow !== window) {
    if (attachedStorageWindow !== null) {
      attachedStorageWindow.removeEventListener("storage", handleSharedStorageChange);
      attachedStorageWindow.removeEventListener(
        LOCAL_STORAGE_CHANGE_EVENT,
        handleSharedLocalChange,
      );
    }
    window.addEventListener("storage", handleSharedStorageChange);
    window.addEventListener(LOCAL_STORAGE_CHANGE_EVENT, handleSharedLocalChange);
    attachedStorageWindow = window;
  }
  let listeners = localStorageListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    localStorageListeners.set(key, listeners);
  }
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) {
      localStorageListeners.delete(key);
      if (localStorageListeners.size === 0 && attachedStorageWindow !== null) {
        attachedStorageWindow.removeEventListener("storage", handleSharedStorageChange);
        attachedStorageWindow.removeEventListener(
          LOCAL_STORAGE_CHANGE_EVENT,
          handleSharedLocalChange,
        );
        attachedStorageWindow = null;
      }
    }
  };
}

export function writeLocalStorageValue<T, E>(
  key: string,
  value: T | ((val: T) => T),
  initialValue: T,
  schema: Schema.Codec<T, E>,
  options?: { readonly keepRejected?: boolean },
): void {
  const hadUnsaved = unsavedValues.has(key);
  try {
    let valueToStore: T;
    if (typeof value === "function") {
      // Fall back to the initial value so corrupt storage cannot block later writes.
      let currentValue = initialValue;
      try {
        currentValue = getLocalStorageItem(key, schema) ?? initialValue;
      } catch (error) {
        console.error("[LOCALSTORAGE] Could not read stored value.", error);
      }
      try {
        valueToStore = (value as (val: T) => T)(currentValue);
      } catch (cause) {
        throw new LocalStorageOperationError({
          operation: "update",
          storageKey: key,
          cause,
        });
      }
    } else {
      valueToStore = value;
    }
    if (valueToStore === null) {
      removeLocalStorageItem(key);
    } else {
      writeItem(key, encode(key, schema, valueToStore), options?.keepRejected ?? false);
    }
  } catch (error) {
    console.error("[LOCALSTORAGE] Could not update stored value.", error);
    // Subscribers re-read only when the value this tab sees changed.
    if (!hadUnsaved && !unsavedValues.has(key)) return;
  }
  try {
    dispatchLocalStorageChange(key);
  } catch (error) {
    console.error("[LOCALSTORAGE] Could not update stored value.", error);
  }
}

export function useLocalStorage<T, E>(
  key: string,
  initialValue: T,
  schema: Schema.Codec<T, E>,
): [T, (value: T | ((val: T) => T)) => void] {
  const getSnapshot = () => readSerializedValue(key);

  const subscribe = (onStoreChange: () => void) => subscribeLocalStorageKey(key, onStoreChange);

  const serializedValue = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const storedValue = decodeOrInitial(key, schema, serializedValue, initialValue);

  const setValue = (value: T | ((val: T) => T)) => {
    writeLocalStorageValue(key, value, initialValue, schema);
  };

  return [storedValue, setValue];
}
