import {
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputPhase,
} from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { TextInputRef } from "nitro-ui-renderer";
import { useIsFocused } from "../../lib/screenState.ts";
import { setFocusedTextSelection } from "../../ui/uikit.ts";
import { useDictation, type Dictation } from "../thread/dictation.ts";
import { resolvePendingVoiceSend } from "./voiceInputPresentation.ts";
import { globalVoiceSession } from "./voiceSession.ts";

type Selection = VoiceDraftSnapshot["selection"];

export type DictationDraft = {
  /** Names the draft, not the screen: request and question, issue and field. */
  readonly ownerKey: string;
  readonly environmentId: EnvironmentId;
  /** What the floating pill calls the draft once its screen is left. */
  readonly label: string;
  readonly disabled: boolean;
  /**
   * "screen": the text is component state, so unmounting discards the recording. "stored": the
   * text outlives the component, and `readText` and `writeText` must reach its store directly.
   */
  readonly lifetime: "screen" | "stored";
  readonly maxLength?: number;
  readonly readText: () => string;
  readonly writeText: (text: string, selection: Selection) => void;
};

/** A mounted draft and the native input showing it, if that is on screen. */
type OpenField = {
  draft: DictationDraft;
  input: TextInputRef | null;
};

export type DictationField = {
  readonly ownerKey: string;
  readonly voice: Dictation;
  readonly disabled: boolean;
  /** Tells the draft which native input shows it; the result detaches that input. */
  readonly attachInput: (input: TextInputRef) => () => void;
};

// A stored draft's recording can finish in another mount of the field than the one that started it.
const openFields = new Map<string, OpenField>();
let mounts = 0;

function placeCaret(input: TextInputRef, selection: Selection): void {
  if (input.isFocused) setFocusedTextSelection(selection.start, selection.end);
}

const COMPOSITION_END_MS = 500;

/**
 * Blurs an input whose keyboard is still composing and waits for its final text, which `setText`
 * would otherwise be overwritten by. Bounded, so a keyboard that never settles can't hold a transcript.
 */
async function endComposition(input: TextInputRef, signal: AbortSignal): Promise<void> {
  input.blur();
  const deadline = Date.now() + COMPOSITION_END_MS;
  do {
    // One more turn after the composition ends lets its last change reach the draft.
    await new Promise((resolve) => setTimeout(resolve, 16));
  } while (input.markedTextRange !== undefined && !signal.aborted && Date.now() < deadline);
}

function useFieldDictation(draft: DictationDraft, isFocused: boolean): DictationField {
  const { lifetime } = draft;
  // The same screen can be open twice, each with its own unsaved text.
  const [mount] = useState(() => ++mounts);
  const ownerKey = lifetime === "screen" ? `${draft.ownerKey}#${mount}` : draft.ownerKey;
  const open = useRef<OpenField>({ draft, input: null });
  useLayoutEffect(() => {
    open.current.draft = draft;
  });
  useLayoutEffect(() => {
    const field = open.current;
    openFields.set(ownerKey, field);
    return () => {
      if (openFields.get(ownerKey) === field) openFields.delete(ownerKey);
    };
  }, [ownerKey]);
  useEffect(() => {
    if (lifetime === "stored") return;
    return () => globalVoiceSession.cancel(ownerKey);
  }, [lifetime, ownerKey]);

  const voice = useDictation({
    ownerKey,
    environmentId: draft.environmentId,
    label: draft.label,
    disabled: draft.disabled,
    isFocused,
    recordingHandler: null,
    readDraft: () => {
      const field = openFields.get(ownerKey);
      const current = field?.draft ?? draft;
      // Component state trails the native input until the next render; a store does not.
      const text = lifetime === "screen" && field?.input ? field.input.text : current.readText();
      const range = field?.input?.isFocused === true ? field.input.selectedTextRange : undefined;
      return {
        ownerKey,
        text,
        selection: range
          ? { start: range.start, end: range.end }
          : { start: text.length, end: text.length },
        maxLength: draft.maxLength,
      };
    },
    waitForDraft: (signal) => {
      const input = openFields.get(ownerKey)?.input;
      return input?.markedTextRange === undefined ? undefined : endComposition(input, signal);
    },
    commitDraft: (text, selection) => {
      const field = openFields.get(ownerKey);
      (field?.draft ?? draft).writeText(text, selection);
      const input = field?.input;
      if (!field || !input) return;
      input.setText(text);
      placeCaret(input, selection);
    },
  });

  const attachInput = useCallback((input: TextInputRef) => {
    const field = open.current;
    field.input = input;
    return () => {
      if (field.input === input) field.input = null;
    };
  }, []);
  return { ownerKey, voice, disabled: draft.disabled, attachInput };
}

/** Dictation into one draft of a screen. Call it where the draft lives, not in a list cell. */
export function useDictationField(draft: DictationDraft): DictationField {
  return useFieldDictation(draft, useIsFocused());
}

/** `useDictationField` for a sheet in its own `renderRoot`, which has no navigation to ask. */
export function useSheetDictationField(draft: DictationDraft): DictationField {
  return useFieldDictation(draft, true);
}

export type DictatedSubmit<A> = {
  /** The draft being dictated into, among this submit's. */
  readonly activeOwner: string | null;
  /** Whether the button takes a press: `draftReady` when idle, else once a send can queue. */
  readonly allows: (draftReady: boolean) => boolean;
  /** Finishes the recording without submitting. */
  readonly stop: () => void;
  /** Submits now, or stops the recording and submits once its transcript is in the draft. */
  readonly submit: (action: A) => void;
};

/**
 * A form's submit that never leaves a transcript behind. `onSubmit` is the form's own submit with
 * its own checks; after a dictation it runs from the render that has the transcript.
 */
export function useDictatedSubmit<A = void>(
  ownerKeys: ReadonlyArray<string>,
  onSubmit: (action: A) => void,
): DictatedSubmit<A> {
  const ownerOf = (key: string | null | undefined) =>
    key != null && ownerKeys.includes(key) ? key : null;
  const phase = useSyncExternalStore(globalVoiceSession.subscribe, (): VoiceInputPhase => {
    const { ownerKey, state } = globalVoiceSession.getSnapshot();
    return ownerOf(ownerKey) === null ? "idle" : state.phase;
  });
  const owner = useSyncExternalStore(globalVoiceSession.subscribe, () =>
    ownerOf(globalVoiceSession.getSnapshot().ownerKey),
  );
  const pending = useSyncExternalStore(globalVoiceSession.subscribe, () => {
    const { pendingSend, state } = globalVoiceSession.getSnapshot();
    if (pendingSend === null || ownerOf(pendingSend.ownerKey) === null) return "none";
    return resolvePendingVoiceSend(state.phase, pendingSend.committed) === "fire"
      ? "ready"
      : "waiting";
  });
  const queued = useRef<{ readonly action: A } | null>(null);
  const submitQueued = useEffectEvent(() => {
    const key = ownerOf(globalVoiceSession.getSnapshot().pendingSend?.ownerKey);
    if (key === null || !globalVoiceSession.takePendingSend(key)) return;
    const next = queued.current;
    queued.current = null;
    if (next !== null) onSubmit(next.action);
  });
  useEffect(() => {
    if (pending === "ready") submitQueued();
  }, [pending]);

  const active = voiceInputBlocksSubmission({ phase, error: null, errorAction: null });
  return {
    activeOwner: active ? owner : null,
    allows: (draftReady) =>
      active ? phase !== "preparing" && pending === "none" : draftReady && pending === "none",
    stop: () => {
      if (active && owner !== null) globalVoiceSession.stop(owner);
    },
    submit: (action) => {
      const { ownerKey, state } = globalVoiceSession.getSnapshot();
      const key = ownerOf(ownerKey);
      if (key === null || !voiceInputBlocksSubmission(state)) {
        if (pending === "none") onSubmit(action);
      } else if (globalVoiceSession.queueSend(key)) queued.current = { action };
    },
  };
}
