import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { DictatedFieldMic, DictatedTextarea, useDictatedField } from "~/speech/useTextFieldSpeech";
import { buildThreadRouteParams } from "~/threadRoutes";
import { triageReplySends } from "../needsYou/triageKeys";

/** The question dialog's own answer field, for a dialog whose composer is not the answer box. */
export function OwnAnswerField(props: {
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId | null;
  readonly label: string;
  /** Names the question, so a recording lands on the one it was spoken for. */
  readonly ownerKey: string;
  readonly text: string;
  readonly readText: () => string;
  readonly onTextChange: (text: string) => void;
  readonly onDictatingChange: (dictating: boolean) => void;
  readonly onSubmit: () => void;
  readonly disabled: boolean;
}) {
  const { threadRef, disabled, onDictatingChange } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const ref = useRef<HTMLTextAreaElement>(null);
  const { speech, submit } = useDictatedField({
    environmentId: threadRef.environmentId,
    projectId: props.projectId,
    ownerKey: props.ownerKey,
    label: props.label,
    persistentDraft: {
      readStoredText: props.readText,
      commitStoredText: props.onTextChange,
      open: () =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }),
    },
    text: props.text,
    textareaRef: ref,
    onTextChange: props.onTextChange,
    onSubmit: props.onSubmit,
    disabled,
  });
  const dictating = speech.blocksSubmission;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the recorder is outside React's tree, and the dialog's options wait while it runs
  useEffect(() => {
    onDictatingChange(dictating);
    return () => onDictatingChange(false);
  }, [dictating, onDictatingChange]);
  return (
    <div className="flex items-end gap-1.5">
      <div className="min-w-0 flex-1">
        <DictatedTextarea
          speech={speech}
          textareaRef={ref}
          rows={1}
          aria-label={gt`Your answer`}
          placeholder={gt`Or write your answer`}
          value={props.text}
          disabled={disabled}
          onValueChange={props.onTextChange}
          onKeyDown={(event) => {
            if (!triageReplySends(event.nativeEvent)) return;
            event.preventDefault();
            submit();
          }}
        />
      </div>
      <DictatedFieldMic speech={speech} disabled={disabled} />
    </div>
  );
}
