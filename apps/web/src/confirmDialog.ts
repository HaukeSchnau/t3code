import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts/ipc";
import type { ReactNode } from "react";
import { useThreadPopoutStore } from "./threadPopoutStore";

/** `true` confirms, `"remember"` confirms and remembers, `false` cancels. */
export type ConfirmDialogAnswer = boolean | "remember";

type ConfirmDialogRequestOptions = ConfirmDialogOptions & {
  /** Scrolls between the question and the buttons. */
  readonly details?: ReactNode;
  /** A second way to confirm that also remembers the answer, such as for a page's tool. */
  readonly rememberLabel?: string | undefined;
};

/** What the host shows: the message, plus the caller's explicit title and action label. */
type ConfirmDialogRequest = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly title?: string | undefined;
  readonly confirmLabel?: string | undefined;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  readonly deleteIcon?: true | undefined;
  /** A second way to confirm that also remembers the answer, such as for a page's tool. */
  readonly rememberLabel?: string | undefined;
  readonly details: ReactNode;
};

export type ConfirmDialogState =
  | { readonly status: "idle" }
  | ({ readonly status: "confirming" } & ConfirmDialogRequest)
  | ({ readonly status: "closing" } & ConfirmDialogRequest);

type PendingConfirmation = ConfirmDialogRequest & {
  readonly resolve: (answer: ConfirmDialogAnswer) => void;
};

function requestOf(confirmation: ConfirmDialogRequest): ConfirmDialogRequest {
  return {
    message: confirmation.message,
    variant: confirmation.variant,
    title: confirmation.title,
    confirmLabel: confirmation.confirmLabel,
    initialFocus: confirmation.initialFocus,
    deleteIcon: confirmation.deleteIcon,
    rememberLabel: confirmation.rememberLabel,
    details: confirmation.details,
  };
}

// The options type is shared with desktop IPC, so a delete confirm is marked here instead.
const deleteConfirmOptions = new WeakSet<ConfirmDialogOptions>();

/** Marks a destructive confirm as a delete, so its button carries the trash icon. */
export function deleteConfirm(options: ConfirmDialogOptions): ConfirmDialogOptions {
  deleteConfirmOptions.add(options);
  return options;
}

const idleState: ConfirmDialogState = { status: "idle" };

function createConfirmDialogQueue() {
  let state: ConfirmDialogState = idleState;
  const pending: Array<PendingConfirmation> = [];
  const listeners = new Set<() => void>();

  function publish(next: ConfirmDialogState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function showNext() {
    const next = pending[0];
    if (!next) return publish(idleState);
    publish({ status: "confirming", ...requestOf(next) });
  }

  function reset() {
    listeners.clear();
    for (const confirmation of pending.splice(0)) confirmation.resolve(false);
    state = idleState;
  }

  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) reset();
      };
    },
    request(message: string, options?: ConfirmDialogRequestOptions) {
      if (listeners.size === 0) return undefined;
      return new Promise<ConfirmDialogAnswer>((resolve) => {
        pending.push({
          message,
          variant: options?.variant ?? "default",
          initialFocus: options?.initialFocus,
          title: options?.title,
          confirmLabel: options?.confirmLabel,
          deleteIcon: options && deleteConfirmOptions.has(options) ? true : undefined,
          rememberLabel: options?.rememberLabel,
          details: options?.details,
          resolve,
        });
        if (state.status === "idle") showNext();
      });
    },
    // A late click or animation callback must never answer the next question.
    respond(shown: ConfirmDialogState, answer: ConfirmDialogAnswer) {
      if (state !== shown || state.status !== "confirming") return;
      pending.shift()?.resolve(answer);
      publish({ ...state, status: "closing" });
    },
    completeClose(shown: ConfirmDialogState) {
      if (state === shown && state.status === "closing") showNext();
    },
    reset,
  };
}

const mainQueue = createConfirmDialogQueue();
const popoutQueues = new WeakMap<Window, typeof mainQueue>();

/** Each window mounts its own host. Unmounting cancels its active and queued questions. */
export function confirmDialogsFor(view: Window) {
  if (view === globalThis.window) return mainQueue;
  let queue = popoutQueues.get(view);
  if (!queue) {
    queue = createConfirmDialogQueue();
    popoutQueues.set(view, queue);
  }
  return queue;
}

function workingWindow() {
  const { popouts, workingKey } = useThreadPopoutStore.getState();
  return popouts.find((popout) => popout.key === workingKey)?.window ?? globalThis.window;
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogRequestOptions,
  view = workingWindow(),
): Promise<boolean> | undefined {
  return requestConfirmAnswer(message, options, view)?.then((answer) => answer !== false);
}

/** Like `requestConfirmDialog`, with a second confirm button that remembers the answer. */
export function requestConfirmAnswer(
  message: string,
  options?: ConfirmDialogRequestOptions,
  view = workingWindow(),
): Promise<ConfirmDialogAnswer> | undefined {
  if (view?.closed) return undefined;
  return confirmDialogsFor(view).request(message, options);
}

export function isConfirmDialogActive(): boolean {
  return confirmDialogsFor(workingWindow()).read().status !== "idle";
}

export const resetConfirmDialogForTests = mainQueue.reset;
