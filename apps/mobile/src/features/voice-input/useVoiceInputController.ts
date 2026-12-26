import {
  StackActions,
  useFocusEffect,
  useRoute,
  NavigationContext,
} from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect, useRef, use } from "react";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComposerEditorSelection } from "../../native/T3ComposerEditor.types";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { isNewTaskDraftKey } from "../../state/new-task-draft-key";
import { selectedIssueKeyOf } from "../issues/issueParams";
import { appAtomRegistry } from "../../state/atom-registry";
import { useGlobalVoiceInput, voiceInputAvailableAtom } from "./VoiceInputProvider";
import {
  prewarmVoiceDestination,
  voicePrewarmConnectionAtom,
  chooseVoiceDestination,
} from "./voiceDestination";
import { createVoiceInputTarget, type VoiceInputTarget } from "./voiceInputSession";
import * as Dialog from "../../components/ui/Dialog";
import { useGT } from "gt-react-native";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export function useVoiceInputController(input: {
  readonly ownerKey: string | null;
  readonly environmentId?: EnvironmentId;
  readonly label: string;
  readonly readDraftMessage: () => string | null;
  readonly waitForDraft?: VoiceInputTarget["waitForDraft"];
  readonly readResetGeneration?: () => number;
  readonly selection: ComposerEditorSelection;
  readonly readSelection?: () => ComposerEditorSelection;
  readonly maxLength?: number | undefined;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly recordingHandler?: VoiceInputTarget["recordingHandler"];
  /** Shows the draft again on a route that is still open, such as in a collapsed card. */
  readonly onOpen?: (() => void) | undefined;
  /** Reopens the draft's route once it is gone; its own params otherwise. */
  readonly openParams?: object | undefined;
  readonly onChangeDraftMessage: (value: string, selection: ComposerEditorSelection) => void;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
}) {
  const gt = useGT();
  const navigation = use(NavigationContext);
  const global = useGlobalVoiceInput();
  const { session, isTranscriberAvailable, serverVoiceOptions } = global;
  const route = useRoute();
  const latestInput = useRef(input);
  // oxlint-disable-next-line react/refs -- Transcription finishes asynchronously and must reach the composer's current selection setter, not the one captured at start.
  latestInput.current = input;
  const latestVoiceAvailability = useRef({ isTranscriberAvailable, serverVoiceOptions });
  // oxlint-disable-next-line react/refs -- Keep start callback stable while reading current server transcription options when pressed.
  latestVoiceAvailability.current = { isTranscriberAvailable, serverVoiceOptions };
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount so async transcription results skip a composer that has unmounted
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useFocusEffect(
    useCallback(() => {
      const ownerKey = input.ownerKey;
      if (!ownerKey || input.hidden) return;
      session.setOwnerFocused(ownerKey, true);
      return () => session.setOwnerFocused(ownerKey, false);
    }, [input.hidden, input.ownerKey, session]),
  );

  const start = useCallback(() => {
    const captured = latestInput.current;
    const { ownerKey } = captured;
    if (
      !mounted.current ||
      !ownerKey ||
      ownerKey !== input.ownerKey ||
      captured.disabled ||
      captured.hidden ||
      !session.getSnapshot().focusedOwners.has(ownerKey)
    )
      return;
    const ownsDraft = () => mounted.current && latestInput.current.ownerKey === ownerKey;
    const startSession = () => {
      const latest = latestInput.current;
      if (latest.ownerKey !== ownerKey || latest.disabled) return;
      void session.start({
        ...createVoiceInputTarget(
          ownerKey,
          latest.readDraftMessage,
          (text, selection) => {
            latest.onChangeDraftMessage(text, selection);
            if (ownsDraft()) {
              latestInput.current.onChangeSelection(selection);
            }
          },
          () => (ownsDraft() ? latestInput.current : latest).readSelection?.() ?? latest.selection,
          latest.maxLength,
        ),
        readResetGeneration: latest.readResetGeneration,
        waitForDraft: latest.waitForDraft,
        label: latest.label,
        recordingHandler: latest.recordingHandler ?? null,
        open: () => {
          // The inspector's private stack can still report its thread after the pane closes.
          const root = rootNavigationRef.getRootState();
          if (!root) return;
          const { routes, index } = root;
          // Reopening a recording creates a new route key. Sidebar selection can also reuse
          // the old key for another thread, so match the draft before popping to it.
          const at = routes.findLastIndex((entry) => {
            if (entry.key === route.key && (entry.params === route.params || ownsDraft()))
              return true;
            if (entry.name === "Issue" && route.name === "Issue") {
              const key = selectedIssueKeyOf(route.params);
              return key !== null && selectedIssueKeyOf(entry.params) === key;
            }
            if (entry.name !== "Thread" || route.name !== "Thread") return false;
            const current = entry.params as ReactNavigation.RootParamList["Thread"];
            const original = route.params as ReactNavigation.RootParamList["Thread"];
            if (isNewTaskDraftKey(ownerKey)) return current?.draft?.draftId === ownerKey;
            return (
              original?.threadId !== undefined &&
              current?.threadId === original.threadId &&
              current.environmentId === original.environmentId
            );
          });
          if (at !== -1) {
            (ownsDraft() ? latestInput.current : latest).onOpen?.();
            if (at !== index) rootNavigationRef.dispatch(StackActions.pop(index - at));
            return;
          }
          // Project picker routes create a new draft unless we reopen the one they created.
          const params =
            route.name === "Thread" && isNewTaskDraftKey(ownerKey)
              ? { draft: { draftId: ownerKey } }
              : (latest.openParams ?? route.params);
          rootNavigationRef.dispatch(StackActions.push(route.name, params));
        },
      });
    };
    const availability = latestVoiceAvailability.current;
    // Raw audio goes to the model, so it needs no transcriber.
    if (availability.isTranscriberAvailable || captured.recordingHandler) {
      startSession();
      return;
    }
    const preferred =
      availability.serverVoiceOptions.find(
        (option) => option.environmentId === captured.environmentId && option.supportsLocal,
      ) ?? availability.serverVoiceOptions.find((option) => option.supportsLocal);
    if (preferred) {
      Dialog.confirm({
        title: gt`Send microphone audio to ${{ environment: preferred.label }}?`,
        message: gt`Finished recordings will be sent to ${{ destination: preferred.displayUrl ?? preferred.label }} for transcription. You can switch back to This device at any time.`,
        confirmText: gt`Use environment`,
        onConfirm: () => {
          try {
            chooseVoiceDestination(preferred.environmentId);
          } catch {
            Dialog.alert(
              gt`Could not save transcription choice`,
              gt`Dictation on an environment is off for this session. Save again before closing the app, or your previous choice may return when it restarts.`,
            );
            return;
          }
          startSession();
        },
      });
      return;
    }
    if (availability.serverVoiceOptions.length > 0) {
      navigation?.navigate("SettingsVoice" as never);
    }
  }, [gt, input.ownerKey, navigation, route.key, route.name, route.params, session]);
  const owns = global.ownerKey === input.ownerKey;
  const globalNote = !global.ownerFocused && global.state.errorCode === "no-speech";
  const state = owns && !globalNote ? global.state : IDLE_STATE;
  const isBusy = voiceInputBlocksSubmission(state);
  const sendPending =
    global.pendingSendOwnerKey !== null && global.pendingSendOwnerKey === input.ownerKey;
  const isAvailable =
    isBusy || ((global.isAvailable || !!input.recordingHandler) && !global.isBusy);
  const micVisible =
    isAvailable && !isBusy && input.ownerKey !== null && !input.hidden && !input.recordingHandler;
  const discard = useCallback(() => session.cancel(input.ownerKey), [session, input.ownerKey]);
  const prewarmConnection = useAtomValue(voicePrewarmConnectionAtom);
  useFocusEffect(
    useCallback(() => {
      if (micVisible && prewarmConnection) {
        prewarmVoiceDestination(prewarmConnection, () =>
          appAtomRegistry.get(voiceInputAvailableAtom),
        );
      }
    }, [micVisible, prewarmConnection]),
  );
  return {
    dictationEdit: session.dictationEditFor(input.ownerKey),
    isAvailable,
    state,
    audioLevels: global.audioLevels,
    elapsedSeconds: global.elapsedSeconds,
    draftHadText: owns && global.draftHadText,
    rawAudio: owns && global.rawAudio,
    isBusy,
    freezesEditor: isBusy && (!input.readResetGeneration || sendPending),
    canApplySuggestion: () =>
      !latestInput.current.disabled &&
      latestInput.current.ownerKey === input.ownerKey &&
      session.getSnapshot().pendingSendOwnerKey !== input.ownerKey,
    blocksSubmission: isBusy,
    start,
    stop: () => session.stop(input.ownerKey),
    // Only the owner dismisses through the global guard; anyone else cancels just its own take.
    cancel: owns ? global.cancel : discard,
    discard,
    sendPending,
    /** Finishes dictation and calls `send` once the transcript is in the draft. */
    queueSend: (send: () => void) =>
      input.ownerKey !== null && session.queueSend(input.ownerKey, send),
  };
}
