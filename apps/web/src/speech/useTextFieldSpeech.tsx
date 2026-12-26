import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useRef, type ReactNode, type RefObject, createContext, use } from "react";
import {
  ComposerDictationLevel,
  ComposerDictationLevelPill,
  ComposerSpeechButton,
} from "~/components/chat/ComposerSpeechButton";
import { VoiceInputSetup } from "~/components/chat/VoiceInputSetup";
import { cn } from "~/lib/utils";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Textarea, type TextareaProps } from "~/components/ui/textarea";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useLayoutPane } from "~/layout/layoutPaneContext";
import { useDictationShortcut } from "./useDictationShortcut";
import {
  useEnvironmentSpeechInput,
  type VoiceInputPersistentDraft,
  useSpeechUnavailableReason,
} from "./useEnvironmentSpeechInput";

/** False around fields that stay mounted in a hidden pane, so the global indicator shows theirs. */
export const TextFieldSpeechPresentedContext = createContext(true);

function usePanePresented() {
  const { visible } = useLayoutPane();
  return use(TextFieldSpeechPresentedContext) && visible;
}

/** Binds dictation to a plain textarea draft; the shortcut targets it only while it has focus. */
export function useTextFieldSpeech(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly ownerKey: string;
  readonly label?: string | null | undefined;
  readonly persistentDraft?: VoiceInputPersistentDraft | undefined;
  readonly text: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly onTextChange: (text: string) => void;
  readonly disabled?: boolean | undefined;
  /** False while the owner renders without its field, so the global indicator shows the recording. */
  readonly presented?: boolean | undefined;
}) {
  const panePresented = usePanePresented();
  const latest = useRef(input);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed field callbacks to the asynchronous recording controller
  useEffect(() => {
    latest.current = input;
  });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const speech = useEnvironmentSpeechInput({
    environmentId: input.environmentId,
    projectId: input.projectId,
    ownerKey: input.ownerKey,
    label: input.label,
    persistentDraft: input.persistentDraft,
    disabled: input.disabled,
    offerSetup: false,
    readsActivity: false,
    presented: panePresented && input.presented !== false,
    readDraft: () => {
      const field = latest.current.textareaRef.current;
      const cursor = field?.selectionStart ?? latest.current.text.length;
      return {
        text: field?.value ?? latest.current.text,
        selection: { start: cursor, end: field?.selectionEnd ?? cursor },
      };
    },
    commitDraft: (text, selection) => {
      latest.current.onTextChange(text);
      window.requestAnimationFrame(() => {
        const field = latest.current.textareaRef.current;
        if (!field || !field.isConnected) return;
        field.focus({ preventScroll: true });
        field.setSelectionRange(selection.start, selection.end);
      });
    },
  });
  const shortcutLabel = useDictationShortcut({
    keybindings,
    speech,
    disabled: input.disabled ?? false,
    terminalOpen: false,
    modelPickerOpen: false,
    targetRef: input.textareaRef,
  });
  const unavailableReason = useSpeechUnavailableReason(speech);
  return { ...speech, ownerKey: input.ownerKey, shortcutLabel, unavailableReason };
}

export type TextFieldSpeech = ReturnType<typeof useTextFieldSpeech>;

export function TextFieldSpeechControls({
  speech,
  disabled = false,
}: {
  speech: TextFieldSpeech;
  disabled?: boolean;
}) {
  const showsMic =
    speech.available || speech.state.phase !== "idle" || speech.unavailableReason !== null;
  return (
    <>
      {showsMic ? (
        <ComposerSpeechButton
          state={speech.state}
          size="compact"
          shortcutLabel={speech.shortcutLabel}
          disabled={disabled}
          unavailableReason={speech.unavailableReason}
          dictation={{
            ownerKey: speech.ownerKey,
            onStop: () => void speech.stop(),
            onCancel: speech.cancel,
            onSkipPostProcessing: speech.skipPostProcessing,
          }}
          onStart={() => void speech.start()}
          onPrewarm={speech.prewarm}
        />
      ) : null}
      <VoiceInputSetup
        environmentId={speech.transcriptionEnvironmentId}
        open={speech.setup.open}
        step={speech.setup.step}
        status={speech.status}
        model={speech.setup.model}
        language={speech.setup.language}
        downloading={speech.setup.downloading}
        error={speech.setup.error}
        onOpenChange={speech.setup.setOpen}
        onRetryCatalog={speech.setup.retryCatalog}
        onDownload={() => void speech.setup.download()}
        onCancelDownload={() => void speech.setup.cancelDownload()}
        onStartRecording={() => void speech.setup.startRecording()}
      />
    </>
  );
}

/**
 * Wraps a dictated textarea. From the start of a recording until its transcript lands, a row of
 * level bars stands in for an empty field, which keeps its place and height underneath. A field
 * that already had text stays readable. The compact citation popup puts its level next to Stop.
 */
export function TextFieldDictationCover({
  speech,
  inset = "field",
  children,
}: {
  speech: TextFieldSpeech | undefined;
  /** `field` lines the bars up with a Textarea's text; `flush` with a bare, unpadded textarea. */
  inset?: "field" | "flush";
  children: ReactNode;
}) {
  const phase = speech?.state.phase;
  const hadText = speech?.draftHadText === true;
  const covers =
    !hadText && (phase === "recording" || phase === "transcribing" || phase === "post-processing");
  const levelFloats =
    inset === "field" && hadText && (phase === "recording" || phase === "transcribing");
  return (
    <div
      className={cn(
        "relative",
        covers &&
          "[&_textarea]:text-transparent [&_textarea]:caret-transparent [&_textarea]:placeholder:text-transparent",
      )}
    >
      {children}
      {speech && covers ? (
        <div
          className={cn(
            "pointer-events-none absolute inset-0 flex items-center",
            inset === "field" ? "px-3" : "px-1",
          )}
        >
          <ComposerDictationLevel ownerKey={speech.ownerKey} live={phase === "recording"} />
        </div>
      ) : null}
      {speech && levelFloats ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-full z-20 mb-1 flex justify-center">
          <ComposerDictationLevelPill ownerKey={speech.ownerKey} live={phase === "recording"} />
        </div>
      ) : null}
    </div>
  );
}

/** Render-prop form for editors that only sometimes have an environment to dictate on. */
export function SpeechTextField({
  children,
  ...input
}: Parameters<typeof useTextFieldSpeech>[0] & {
  children: (speech: TextFieldSpeech) => ReactNode;
}) {
  return children(useTextFieldSpeech(input));
}

/**
 * A dictated draft with its submit action. `submit` waits for a pending transcript, then runs the
 * latest `onSubmit` with the text as it is then, unless the user left the draft meanwhile.
 * `persistentDraft` is for text in a store that outlives the field; without it, unmounting
 * discards the recording.
 */
export function useDictatedField<Action = void>(
  input: Parameters<typeof useTextFieldSpeech>[0] & {
    readonly onSubmit?: ((text: string, action: Action) => void) | undefined;
  },
) {
  const speech = useTextFieldSpeech(input);
  const presented = usePanePresented() && input.presented !== false;
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a persistent recording finishes after its field unmounts, and must not submit then
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const finish = useStableCallback((ownerKey: string, text: string, action: Action) => {
    if (mounted.current && presented && ownerKey === input.ownerKey) input.onSubmit?.(text, action);
  });
  const submit = (action: Action) => {
    const { ownerKey } = input;
    speech.submitAfterDictation((text) => finish(ownerKey, text, action));
  };
  return { speech, submit };
}

/** Render-prop form of `useDictatedField`, for a field that is only sometimes open. */
export function DictatedField({
  children,
  ...input
}: Parameters<typeof useDictatedField<void>>[0] & {
  children: (field: ReturnType<typeof useDictatedField<void>>) => ReactNode;
}) {
  return children(useDictatedField<void>(input));
}

/** The mic of a dictated field. Nothing shows while voice input is off or cannot start here. */
export function DictatedFieldMic({
  speech,
  disabled = false,
}: {
  speech: TextFieldSpeech;
  disabled?: boolean;
}) {
  return speech.available || speech.busyElsewhere || speech.state.phase !== "idle" ? (
    <TextFieldSpeechControls speech={speech} disabled={disabled} />
  ) : null;
}

/** A Textarea with dictation. `micAbove` puts the mic in the label's line, where it takes no room. */
export function DictatedTextarea({
  speech,
  textareaRef,
  onValueChange,
  micAbove = false,
  ...props
}: Omit<TextareaProps, "ref" | "value" | "onChange" | "readOnly"> & {
  readonly speech: TextFieldSpeech;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly value: string;
  readonly onValueChange: (text: string) => void;
  readonly micAbove?: boolean;
}) {
  return (
    <TextFieldDictationCover speech={speech}>
      <div className="flex">
        <Textarea
          {...props}
          ref={textareaRef}
          readOnly={speech.freezesEditor}
          onChange={(event) => onValueChange(event.target.value)}
        />
      </div>
      {micAbove ? (
        <div className="absolute end-0 bottom-full flex">
          <DictatedFieldMic speech={speech} disabled={props.disabled ?? false} />
        </div>
      ) : null}
    </TextFieldDictationCover>
  );
}
