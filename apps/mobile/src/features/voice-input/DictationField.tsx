import { useMessages } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppTextInput, type AppTextInputProps } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
  VoiceWaveform,
} from "./ComposerDictationControl";
import type { useFieldDictation } from "./useFieldDictation";
import { resolveVoiceComposerPresentation } from "./voiceInputPresentation";

const MIC_ROOM = 48;
const LEVEL_HEIGHT = 24;

type FieldInputProps = Omit<
  AppTextInputProps,
  // The limit comes from the dictation, so typing and transcripts share one.
  "defaultValue" | "maxLength" | "readOnly" | "value"
> & {
  readonly value: string;
};

/** The level over a draft that has text: it floats above its parent, so the text stays readable. */
export function DictationLevels(props: {
  readonly dictation: ReturnType<typeof useFieldDictation>;
}) {
  const { audioLevels, draftHadText, state } = props.dictation;
  if (!draftHadText || (state.phase !== "recording" && state.phase !== "transcribing")) return null;
  return (
    <View pointerEvents="none" className="absolute inset-x-0 bottom-full z-10 pb-1">
      <ComposerDictationLevelPill audioLevels={audioLevels} />
    </View>
  );
}

/**
 * A text input with dictation: the mic sits inside its trailing edge and its levels cover an empty
 * draft or float above one with text. Without voice input it is the plain input.
 */
export function DictationField({
  dictation,
  uncontrolled = false,
  fill = false,
  clipped = false,
  containerClassName,
  ...input
}: FieldInputProps & {
  readonly dictation: ReturnType<typeof useFieldDictation>;
  /** Lets the native input own its text while typing; see `NativeOwnedTextInput`. */
  readonly uncontrolled?: boolean;
  /** Takes the height the parent gives instead of the text's. */
  readonly fill?: boolean;
  /** An ancestor clips what floats above the field, so the screen renders `DictationLevels` outside it. */
  readonly clipped?: boolean;
  readonly containerClassName?: string;
}) {
  const m = useMessages();
  const { phase } = dictation.state;
  const covered =
    !dictation.draftHadText &&
    (phase === "recording" || phase === "transcribing" || phase === "post-processing");
  const Input = uncontrolled ? NativeOwnedTextInput : AppTextInput;
  return (
    <View className={containerClassName}>
      {clipped ? null : <DictationLevels dictation={dictation} />}
      <View className={cn("min-w-0", fill && "min-h-0 flex-1")}>
        <Input
          {...input}
          maxLength={dictation.maxLength}
          editable={input.editable !== false && !dictation.freezesEditor}
          selection={dictation.placed ?? input.selection}
          onSelectionChange={(event) => {
            dictation.onSelectionChange(event);
            input.onSelectionChange?.(event);
          }}
          accessibilityElementsHidden={covered}
          importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
          // Hidden by color, since the placeholder's lines can set the input's height.
          {...(covered ? { placeholderTextColorClassName: "accent-transparent" } : null)}
          style={[input.style, dictation.hasMicRoom ? { paddingRight: MIC_ROOM } : null]}
        />
        {covered ? (
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            pointerEvents="none"
            className="absolute left-4 top-0 h-[54px] flex-row items-center"
            style={{ right: MIC_ROOM }}
          >
            <VoiceWaveform audioLevels={dictation.audioLevels} height={LEVEL_HEIGHT} />
          </View>
        ) : null}
        <View
          pointerEvents="box-none"
          className="absolute bottom-[5px] right-1 size-11 items-center justify-center"
        >
          <ComposerDictationButton
            size="large"
            state={dictation.state}
            statusLabel={resolveVoiceComposerPresentation(dictation.state, m).statusLabel}
            isAvailable={dictation.isAvailable}
            disabled={input.editable === false}
            onStart={dictation.start}
            onStop={dictation.stop}
            onCancel={dictation.cancel}
          />
        </View>
      </View>
      <ComposerDictationError
        error={phase === "error" ? dictation.state.error : null}
        code={dictation.state.errorCode}
        onDismiss={dictation.cancel}
      />
    </View>
  );
}

/**
 * An input that owns its text while the user types: a controlled value makes Fabric rebuild the
 * native text on every keystroke, which discards iOS's pending autocorrection. A `value` that did
 * not come from the input is pushed by passing it on until the next native edit or caret move.
 */
function NativeOwnedTextInput({
  value,
  selection,
  onChangeText,
  onSelectionChange,
  ...props
}: FieldInputProps & { readonly maxLength?: number | undefined }) {
  const nativeText = useRef(value);
  const [pushed, setPushed] = useState({ text: value, held: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the native input knows which text it holds, so an outside write shows up by comparing after render
  useLayoutEffect(() => {
    if (value === nativeText.current) return;
    nativeText.current = value;
    setPushed({ text: value, held: true });
  }, [value]);
  const release = () =>
    setPushed((current) => (current.held ? { ...current, held: false } : current));
  return (
    <AppTextInput
      {...props}
      // React Native renders `value ?? defaultValue`, so an older default would undo the push.
      defaultValue={pushed.text}
      value={pushed.held ? pushed.text : undefined}
      // React Native resends the text with a selection, so one without a held push would undo typing.
      selection={pushed.held ? selection : undefined}
      onChangeText={(text) => {
        nativeText.current = text;
        release();
        onChangeText?.(text);
      }}
      onSelectionChange={(event) => {
        release();
        onSelectionChange?.(event);
      }}
    />
  );
}
