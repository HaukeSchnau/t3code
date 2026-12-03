import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import {
  chooseVoiceDestination,
  prewarmVoiceDestination,
  voicePrewarmConnectionAtom,
} from "../../state/voice.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { resolvePendingVoiceSend } from "../voice/voiceInputPresentation.ts";
import {
  globalVoiceSession,
  useGlobalVoiceInput,
  type VoiceInputTarget,
} from "../voice/voiceSession.ts";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const EMPTY_LEVELS: ReadonlyArray<number> = [];

export type Dictation = {
  readonly state: VoiceInputState;
  readonly isAvailable: boolean;
  readonly rawAudio: boolean;
  readonly levels: ReadonlyArray<number>;
  readonly start: () => void;
  readonly stop: () => void;
  readonly cancel: () => void;
  /** A send tapped while dictating waits for the transcript. */
  readonly sendQueued: boolean;
  /** The queued send's transcript is in the draft; claim it with `takeQueuedSend`. */
  readonly sendReady: boolean;
  /** Stops recording and sends once the transcript is committed; false when it cannot queue. */
  readonly queueSend: () => boolean;
  readonly takeQueuedSend: () => boolean;
};

/**
 * Dictation into one draft, backed by the app-wide GlobalVoiceSession so recording and
 * transcription keep running if the user navigates away (with GlobalVoiceInputControl showing
 * the floating edge pill).
 */
export function useDictation(
  draft: VoiceInputTarget & {
    readonly disabled: boolean;
    readonly environmentId?: EnvironmentId;
  },
): Dictation {
  const m = useMessages();
  const global = useGlobalVoiceInput();
  const isFocused = useIsFocused();
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  });

  useEffect(() => {
    if (!isFocused) return;
    globalVoiceSession.setOwnerFocused(draft.ownerKey, true);
    return () => globalVoiceSession.setOwnerFocused(draft.ownerKey, false);
  }, [draft.ownerKey, isFocused]);

  const isOwner = global.ownerKey === draft.ownerKey;
  const state = isOwner ? global.state : IDLE_STATE;
  const isAvailable = global.isBusy ? isOwner : global.isAvailable || !!draft.recordingHandler;
  const micVisible = global.isAvailable && isFocused && !draft.recordingHandler;
  const prewarmConnection = useAtomValue(voicePrewarmConnectionAtom);
  useEffect(() => {
    if (micVisible && prewarmConnection) prewarmVoiceDestination(prewarmConnection);
  }, [micVisible, prewarmConnection]);
  const pendingSend = global.pendingSend?.ownerKey === draft.ownerKey ? global.pendingSend : null;

  return {
    state,
    isAvailable,
    rawAudio: isOwner && global.rawAudio,
    levels: isOwner ? global.levels : EMPTY_LEVELS,
    start: () => {
      const captured = draftRef.current;
      const snapshot = globalVoiceSession.getSnapshot();
      if (
        captured.disabled ||
        captured.ownerKey !== draft.ownerKey ||
        !snapshot.focusedOwners.has(captured.ownerKey) ||
        voiceInputBlocksSubmission(snapshot.state)
      )
        return;
      const startSession = () => {
        const current = draftRef.current;
        if (current.disabled || voiceInputBlocksSubmission(globalVoiceSession.getSnapshot().state))
          return;
        void globalVoiceSession.start(current);
      };
      if (captured.recordingHandler || global.isTranscriberAvailable) {
        startSession();
        return;
      }
      const preferred =
        global.serverVoiceOptions.find(
          (option) => option.environmentId === captured.environmentId && option.supportsLocal,
        ) ?? global.serverVoiceOptions.find((option) => option.supportsLocal);
      if (preferred) {
        void confirmAlert({
          title: m(msg`Send microphone audio to ${{ environment: preferred.label }}?`),
          message: m(
            msg`Finished recordings will be sent to ${{ destination: preferred.displayUrl ?? preferred.label }} for transcription. You can switch back to This device at any time.`,
          ),
          confirmTitle: m(msg("Use environment")),
        }).then(async (confirmed) => {
          if (!confirmed) return;
          try {
            await chooseVoiceDestination(preferred.environmentId);
          } catch {
            alert(
              m(msg("Could not save transcription choice")),
              m(
                msg(
                  "Dictation on an environment is off for this session. Save again before closing the app, or your previous choice may return when it restarts.",
                ),
              ),
            );
            return;
          }
          startSession();
        });
        return;
      }
      if (global.serverVoiceOptions.length > 0) {
        alert(
          m(msg("Voice")),
          m(msg("Choose a transcription provider in Settings → Voice to dictate on this device.")),
        );
      }
    },
    stop: () => globalVoiceSession.stop(draft.ownerKey),
    cancel: () => globalVoiceSession.cancel(draft.ownerKey),
    sendQueued: pendingSend !== null,
    sendReady:
      pendingSend !== null &&
      resolvePendingVoiceSend(state.phase, pendingSend.committed) === "fire",
    queueSend: () => globalVoiceSession.queueSend(draft.ownerKey),
    takeQueuedSend: () => globalVoiceSession.takePendingSend(draft.ownerKey),
  };
}
