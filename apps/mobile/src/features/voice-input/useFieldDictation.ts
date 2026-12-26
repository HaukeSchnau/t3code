import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useState } from "react";
import type { TextInputSelectionChangeEvent } from "react-native";
import type { ComposerEditorSelection } from "../../native/T3ComposerEditor.types";
import { useSubmitThroughSession } from "./useSubmitThroughSession";
import { useVoiceInputController } from "./useVoiceInputController";
import { useGlobalVoiceInput, voiceInputAtom } from "./VoiceInputProvider";

export type FieldDraft = {
  readonly readText: () => string;
  readonly writeText: (text: string) => void;
};

const NO_RESET = () => 0;

/** One text field's draft, dictated into through the app's single recorder. */
export function useFieldDictation(
  input: FieldDraft & {
    /** Names the draft, such as a request and its question, never just the screen. */
    readonly ownerKey: string;
    readonly environmentId?: EnvironmentId;
    readonly label: string;
    /**
     * "screen": the text is component state, so unmounting discards the recording.
     * "stored": the text outlives the screen and the recording lands there, so `readText` and
     * `writeText` must reach the store itself.
     */
    readonly lifetime: "screen" | "stored";
    readonly disabled?: boolean;
    /** The field is off screen while mounted, so the global pill stands in for it. */
    readonly hidden?: boolean;
    readonly maxLength?: number;
    /** A caret the screen placed itself, such as after a completion. */
    readonly caret?: ComposerEditorSelection | undefined;
    /** Closes suggestions for the text at the caret, which dictation moves. */
    readonly closeSuggestions?: () => void;
    readonly onOpen?: () => void;
    readonly openParams?: object;
  },
) {
  const [selection, setSelection] = useState<ComposerEditorSelection | null>(null);
  // Set only right after a transcript, so the native input keeps its own caret otherwise.
  const [placed, setPlaced] = useState<ComposerEditorSelection | null>(null);
  const [seenCaret, setSeenCaret] = useState(input.caret);
  if (input.caret !== seenCaret) {
    setSeenCaret(input.caret);
    if (input.caret) {
      setSelection(input.caret);
      setPlaced(null);
    }
  }
  const readRendered = useEffectEvent(() => input.readText());
  const voice = useVoiceInputController({
    ownerKey: input.ownerKey,
    ...(input.environmentId ? { environmentId: input.environmentId } : {}),
    label: input.label,
    readDraftMessage: input.lifetime === "screen" ? () => readRendered() : input.readText,
    // Without this the session drops a transcript when the draft's text changed, as it does when a
    // question closes and its typed answer moves to the thread's draft.
    readResetGeneration: NO_RESET,
    selection: selection ?? { start: 0, end: 0 },
    readSelection: () => {
      const { length } = input.readText();
      return {
        start: Math.min(selection?.start ?? length, length),
        end: Math.min(selection?.end ?? length, length),
      };
    },
    disabled: input.disabled === true,
    hidden: input.hidden === true,
    onOpen: input.onOpen,
    openParams: input.openParams,
    maxLength: input.maxLength,
    onChangeDraftMessage: input.writeText,
    onChangeSelection: (caret) => {
      setSelection(caret);
      setPlaced(caret);
      input.closeSuggestions?.();
    },
  });
  useDiscardDictationOnUnmount(input.lifetime === "screen" ? input.ownerKey : null);
  // Another field's recording takes this mic away; its room stays, so the text does not reflow.
  const offered = useGlobalVoiceInput().isAvailable;
  return {
    ...voice,
    ownerKey: input.ownerKey,
    freezesEditor: voice.isBusy,
    maxLength: input.maxLength,
    hasMicRoom: offered || voice.isAvailable,
    placed,
    start: () => {
      input.closeSuggestions?.();
      voice.start();
    },
    onSelectionChange: ({ nativeEvent }: TextInputSelectionChangeEvent) => {
      setSelection(nativeEvent.selection);
      setPlaced(null);
    },
  };
}

/** For drafts that die with the calling component: `owner` is one draft's key or the part its drafts share. */
export function useDiscardDictationOnUnmount(owner: string | null) {
  const { session } = useAtomValue(voiceInputAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the recorder once the text it would write into is gone
  useEffect(() => {
    if (owner === null) return;
    return () => {
      const key = session.ownerKey;
      if (key === owner || key?.startsWith(`${owner}:`)) session.cancel(key);
    };
  }, [owner, session]);
}

/** `useSubmitThroughSession` over the app's recorder. */
export function useDictatedSubmit<Choice = void>(
  ownerKeys: ReadonlyArray<string>,
  submit: (choice: Choice) => void,
) {
  return useSubmitThroughSession(useAtomValue(voiceInputAtom).session, ownerKeys, submit);
}
