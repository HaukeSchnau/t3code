import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useId, useRef, useState } from "react";
import { readThreadShell } from "~/state/entities";
import { followUpEnvironment, followUpHomeOfAtom } from "~/state/followUps";
import { DictatedTextarea, useDictatedField } from "~/speech/useTextFieldSpeech";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { toastManager } from "../ui/toast";

/** Turns a passage the user selected in an assistant message into a follow-up on the home. */
export function QuoteFollowUpDialog(props: {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
  readonly quote: string;
  readonly onClose: () => void;
}) {
  const { threadRef } = props;
  const gt = useGT();
  const id = useId();
  const titleRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const home = useAtomValue(followUpHomeOfAtom(threadRef.environmentId));
  const canSave = useAtomValue(followUpEnvironment.save.permissionAtom(home));
  const save = useAtomCommand(followUpEnvironment.save, { reportFailure: false });
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  const saveFollowUp = async (body: string) => {
    const trimmed = title.trim();
    if (trimmed === "" || saving) return;
    setSaving(true);
    const result = await save({
      environmentId: home,
      input: {
        title: trimmed,
        body: body.trim(),
        origin: {
          environmentId: threadRef.environmentId,
          threadId: threadRef.threadId,
          messageId: props.messageId,
          quote: props.quote,
          threadTitle: readThreadShell(threadRef)?.title ?? null,
        },
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not save the follow-up`,
          description: failure instanceof Error ? failure.message : gt`An error occurred.`,
        });
      }
      return;
    }
    props.onClose();
    const followUpId = result.value.id;
    const toastId = toastManager.add({
      type: "success",
      title: gt`Follow-up saved`,
      description: trimmed,
      actionProps: {
        children: gt({ context: "verb, opens the follow-up" })`Open`,
        onClick: () => {
          toastManager.close(toastId);
          void navigate({ to: "/follow-ups", search: { id: followUpId } });
        },
      },
    });
  };

  const noteRef = useRef<HTMLTextAreaElement>(null);
  const { speech, submit } = useDictatedField({
    environmentId: threadRef.environmentId,
    ownerKey: JSON.stringify([
      "follow-up-note",
      threadRef.environmentId,
      threadRef.threadId,
      props.messageId,
      props.quote,
    ]),
    text: note,
    textareaRef: noteRef,
    onTextChange: setNote,
    onSubmit: (text) => void saveFollowUp(text),
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md" initialFocus={titleRef}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>New follow-up</T>
            </DialogTitle>
            <DialogDescription>
              <T>It keeps this passage and links back to the message.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <blockquote className="max-h-40 overflow-y-auto border-s-2 border-current/35 ps-3 text-body whitespace-pre-wrap text-muted-foreground">
                {props.quote}
              </blockquote>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-title`}>
                  <T>Title</T>
                </Label>
                <Input
                  ref={titleRef}
                  id={`${id}-title`}
                  required
                  value={title}
                  placeholder={gt`What to come back to`}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-note`}>
                  <T>Note (optional)</T>
                </Label>
                <DictatedTextarea
                  speech={speech}
                  textareaRef={noteRef}
                  micAbove
                  id={`${id}-note`}
                  rows={3}
                  value={note}
                  onValueChange={setNote}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      event.currentTarget.form?.requestSubmit();
                    }
                  }}
                />
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              disabled={!canSave || saving || speech.preparing || title.trim() === ""}
            >
              {saving ? gt`Saving…` : gt`Save follow-up`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
