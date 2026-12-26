import { msg, T, useMessages } from "gt-react";
import { useSyncExternalStore, useRef, useState } from "react";
import { confirmDialogsFor } from "../confirmDialog";
import { useOwnerWindow } from "../lib/ownerWindow";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogAction,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { ScrollArea } from "./ui/scroll-area";
import type { MessageResolver } from "../i18n/messages";
import { returnKeyboardToFocusedPane } from "../layout/layoutPaneContext";
import { useDialogActionInitialFocus } from "./ui/dialog";
import { Trash2Icon } from "lucide-react";

type ConfirmationCopy = {
  readonly title: string;
  readonly description: string | null;
};

// LocalApi.confirm takes one string; translated questions may end in a full-width mark.
const QUESTION_MARK = /[?？]/;
// Avoid splitting on ASCII `?` inside URLs (e.g. `https://example.com?foo=bar`).
const SENTENCE_QUESTION_MARK = /？|\?(?=\s|$)/;

export function resolveConfirmDialogCopy(
  message: string,
  resolve: MessageResolver,
): ConfirmationCopy {
  const normalizedMessage = message.trim();
  const lines = normalizedMessage.split("\n");
  const questionLineIndex = lines.findIndex((line) => QUESTION_MARK.test(line.trim().slice(-1)));

  if (questionLineIndex >= 0) {
    const title = lines[questionLineIndex]!.trim();
    const description = lines
      .filter((_, index) => index !== questionLineIndex)
      .join("\n")
      .trim();
    return { title, description: description || null };
  }

  const questionMarkIndex = normalizedMessage.search(SENTENCE_QUESTION_MARK);
  if (questionMarkIndex >= 0) {
    return {
      title: normalizedMessage.slice(0, questionMarkIndex + 1).trim(),
      description: normalizedMessage.slice(questionMarkIndex + 1).trim() || null,
    };
  }

  return {
    title: resolve(msg("Confirm action")),
    description: normalizedMessage || resolve(msg("This action requires your confirmation.")),
  };
}

export function ConfirmDialogHost() {
  const queue = confirmDialogsFor(useOwnerWindow());
  const state = useSyncExternalStore(queue.subscribe, queue.read, queue.read);
  const [everOpened, setEverOpened] = useState(state.status !== "idle");
  if (state.status !== "idle" && !everOpened) setEverOpened(true);
  if (!everOpened) return null;
  return <ConfirmDialogContent state={state} queue={queue} />;
}

function ConfirmDialogContent({
  state,
  queue,
}: {
  readonly queue: ReturnType<typeof confirmDialogsFor>;
  readonly state: ReturnType<typeof queue.read>;
}) {
  const m = useMessages();
  const view = useOwnerWindow();

  const openerRef = useRef<Element | null>(null);
  const { popupRef, initialFocus } = useDialogActionInitialFocus();

  const copy =
    state.status !== "idle" && state.title
      ? { title: state.title, description: state.message.trim() || null }
      : resolveConfirmDialogCopy(state.status === "idle" ? "" : state.message, m);
  const confirmVariant = state.status === "idle" ? "default" : state.variant;
  const focusConfirm = state.status !== "idle" && state.initialFocus === "confirm";
  const confirmLabel =
    (state.status === "idle" ? undefined : state.confirmLabel) ?? m(msg("Confirm"));
  const showDeleteIcon =
    state.status !== "idle" && confirmVariant === "destructive" && state.deleteIcon === true;
  const details = state.status === "idle" ? null : state.details;
  const onCancel = () => queue.respond(state, false);
  const onConfirm = () => queue.respond(state, true);
  const rememberLabel = state.status === "idle" ? undefined : state.rememberLabel;

  return (
    <AlertDialog
      open={state.status === "confirming"}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) queue.completeClose(state);
      }}
    >
      <AlertDialogPopup
        ref={popupRef}
        className="sm:max-w-105"
        initialFocus={(openType) => {
          openerRef.current = view.document.activeElement;
          return initialFocus(openType);
        }}
        finalFocus={() => {
          const opener = openerRef.current;
          if (opener?.isConnected && !opener.closest("[data-layout-strip]")) return true;
          if (view !== window) return true;
          if (returnKeyboardToFocusedPane()) return false;
          // A chat pane takes it in its composer.
          return (
            document.querySelector<HTMLElement>(
              "[data-layout-pane-focused] [contenteditable='true']",
            ) ?? true
          );
        }}
      >
        <AlertDialogHeader className={details ? "shrink-0" : undefined}>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          {copy.description ? (
            <AlertDialogDescription className="whitespace-pre-line">
              {copy.description}
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {details ? (
          <ScrollArea scrollFade>
            <div className="px-5 pb-4">{details}</div>
          </ScrollArea>
        ) : null}
        <AlertDialogFooter variant="bare">
          <AlertDialogClose render={<Button size="standard" variant="secondary" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          {rememberLabel === undefined ? null : (
            <Button variant="secondary" onClick={() => queue.respond(state, "remember")}>
              {rememberLabel}
            </Button>
          )}
          {focusConfirm && confirmVariant === "default" ? (
            <AlertDialogAction size="standard" onClick={onConfirm}>
              {confirmLabel}
            </AlertDialogAction>
          ) : (
            <Button size="standard" variant={confirmVariant} onClick={onConfirm}>
              {showDeleteIcon ? <Trash2Icon aria-hidden /> : null}
              {confirmLabel}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
