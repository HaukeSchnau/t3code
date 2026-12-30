import { T, useGT } from "gt-react";
import { useState, useRef } from "react";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { cn } from "~/lib/utils";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import type { VoiceInputPersistentDraft } from "~/speech/useEnvironmentSpeechInput";
import {
  DictatedFieldMic,
  TextFieldDictationCover,
  useDictatedField,
} from "~/speech/useTextFieldSpeech";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import {
  PullRequestMarkdownTextarea,
  type PullRequestCompletionScope,
} from "./PullRequestMarkdownTextarea";

export function PullRequestMarkdownEditor({
  value,
  cwd,
  environmentId,
  projectId,
  ownerKey,
  persistentDraft,
  completionScope,
  threadRef = null,
  placeholder,
  label,
  saving,
  allowEmpty = false,
  className,
  onSave,
  onCancel,
  onDraftChange,
}: {
  readonly value: string;
  readonly cwd: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** Names the edited text's dictation session; one per body or comment. */
  readonly ownerKey: string;
  /** Where `onDraftChange` keeps the text, when that outlives the editor. */
  readonly persistentDraft?: VoiceInputPersistentDraft | undefined;
  readonly completionScope: PullRequestCompletionScope | null;
  readonly threadRef?: ScopedThreadRef | null;
  readonly placeholder?: string | undefined;
  readonly label: string;
  readonly saving: boolean;
  readonly allowEmpty?: boolean;
  readonly className?: string | undefined;
  readonly onSave: (next: string) => void;
  readonly onCancel: () => void;
  readonly onDraftChange?: (next: string) => void;
}) {
  const gt = useGT();
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const [draft, setDraft] = useState(value);
  const [preview, setPreview] = useState(false);
  const [seed, setSeed] = useState(value);
  if (seed !== value) {
    setSeed(value);
    // Each issue or comment mounts its own editor, so a new value is a refresh: keep typed text.
    if (draft === seed) setDraft(value);
  }
  const empty = draft.trim().length === 0;
  const updateDraft = (next: string) => {
    setDraft(next);
    onDraftChange?.(next);
  };
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Held here, not beside the textarea: Preview unmounts that, and a recording goes on under it.
  const { speech, submit } = useDictatedField({
    environmentId,
    projectId,
    ownerKey,
    label,
    persistentDraft,
    text: draft,
    textareaRef,
    onTextChange: updateDraft,
    onSubmit: (text) => {
      if (
        !saving &&
        (allowEmpty || text.trim().length > 0) &&
        readEnvironmentScope(environmentId, AuthSourceControlWriteScope)
      )
        onSave(text);
    },
    disabled: saving,
  });
  const saveDisabled =
    !canWriteSourceControl ||
    saving ||
    speech.preparing ||
    (empty && !allowEmpty && !speech.blocksSubmission);

  return (
    <div
      className={cn("space-y-2", className)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (
          event.key === "Enter" &&
          (event.metaKey || event.ctrlKey) &&
          !event.shiftKey &&
          !event.altKey
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (!saveDisabled && !event.repeat) submit();
          return;
        }
        if (event.key !== "Escape" || saving) return;
        event.preventDefault();
        event.stopPropagation();
        if (speech.state.phase !== "idle") speech.cancel();
        else onCancel();
      }}
    >
      <ToggleGroup
        aria-label={gt`Markdown editor mode`}
        variant="segmented"
        value={[preview ? "preview" : "write"]}
        disabled={saving}
        onValueChange={(next) => {
          const mode = next[0];
          if (mode === "write" || mode === "preview") setPreview(mode === "preview");
        }}
      >
        <Toggle value="write">
          <T context="verb, markdown editor mode">Write</T>
        </Toggle>
        <Toggle value="preview">
          <T context="markdown editor mode">Preview</T>
        </Toggle>
      </ToggleGroup>
      {preview ? (
        <div className="rounded-lg border border-border/60 px-3 py-2">
          {empty ? (
            <p className="text-xs text-muted-foreground">
              <T>Nothing to preview.</T>
            </p>
          ) : (
            <PullRequestMarkdown
              text={draft}
              cwd={cwd}
              environmentId={environmentId}
              threadRef={threadRef}
            />
          )}
        </div>
      ) : (
        <TextFieldDictationCover speech={speech}>
          <PullRequestMarkdownTextarea
            ref={textareaRef}
            autoFocus
            disabled={saving}
            readOnly={speech.freezesEditor}
            completionScope={completionScope}
            value={draft}
            rows={6}
            placeholder={placeholder}
            aria-label={label}
            onValueChange={updateDraft}
          />
        </TextFieldDictationCover>
      )}
      <div className="flex justify-end gap-2">
        <DictatedFieldMic speech={speech} disabled={saving} />
        <Button size="xs" variant="ghost" disabled={saving} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" variant="outline" disabled={saveDisabled} onClick={() => submit()}>
          {saving ? gt`Saving...` : gt`Save`}
        </Button>
      </div>
    </div>
  );
}
