import { useAtomValue } from "@effect/atom-react";
import {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  getSpeechModelDownloadOutcome,
  prewarmEnvironmentSpeech,
  selectEnvironmentSpeechModel,
  speechModelDownloadErrorDetail,
  VoiceTranscriptionError,
  voiceInputBlocksSubmission,
} from "@t3tools/client-runtime/voice-input";
import type {
  EnvironmentPresentation as BaseEnvironmentPresentation,
  PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  CLOUD_SPEECH_LABELS,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechStatus,
  type SpeechBenchmarkTier,
  type SpeechPostProcessingIntent,
} from "@t3tools/contracts/speech";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { chooseSetupSpeechModel, encodeSpeechWav } from "@t3tools/shared/speech";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import {
  type AttachmentAddition,
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import { useMessages, msg, useGT, type M } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { toastManager } from "../components/ui/toast";
import {
  getClientSettings,
  readEnvironmentSettings,
  useClientSettingsHydrated,
} from "../hooks/useSettings";
import { useIsClientHostEnvironment } from "../state/clientHostEnvironment";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { useEnvironmentScope, usePreparedConnection } from "../state/session";
import { useAppleSpeechLocales } from "./appleSpeech";
import { preferredSpeechLanguages } from "./preferredSpeechLanguages";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import {
  bindAudioGrant,
  chooseAudioDestination,
  useAudioChoice,
  useRawAudioChoice,
  readCleanupGrant,
} from "./voiceConsent";
import {
  IDLE_VOICE_STATE,
  presentVoiceOwner,
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
  type VoiceInputSessionActivity,
  type VoiceInputTarget,
} from "./voiceInputSession";
import { publishRecording } from "./activeRecording";

/** A product name, shown untranslated. */
export const APPLE_SPEECH_LABEL = "Apple Speech";

const NULL_PRESENTATION_ATOM = Atom.make<BaseEnvironmentPresentation | null>(null);

const INITIAL_SETUP = {
  open: false,
  step: 0,
  model: null as EnvironmentSpeechModel | null,
  language: null as string | null,
  downloading: false,
  /** The download runs without the dialog and reports its progress beside the mic. */
  inline: false,
  catalogFailed: false,
  error: null as string | null,
};

// Every mounted editor shares one status probe per destination; starting a recording refreshes it.
const statusProbes = new WeakMap<PreparedConnection, Promise<EnvironmentSpeechStatus>>();
function probeSpeechStatus(prepared: PreparedConnection, refresh = false) {
  const cached = refresh ? undefined : statusProbes.get(prepared);
  if (cached) return cached;
  const probe = runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared));
  statusProbes.set(prepared, probe);
  probe.catch(() => {
    if (statusProbes.get(prepared) === probe) statusProbes.delete(prepared);
  });
  return probe;
}

// A mic press that granted the local destination is dropped if recording cannot start this soon.
const GRANT_RESUME_WINDOW_MS = 5_000;

export type DraftInput = {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
};

export type VoiceInputPersistentDraft = {
  readonly readStoredText: () => string | null;
  readonly commitStoredText: (text: string) => void;
  readonly open: () => void;
};

type HookInput = {
  /** Model support gates starting a recording. The same draft can still finish it after a switch. */
  readonly acceptsAudio?: boolean;
  readonly attachAudio?:
    | ((wav: Uint8Array<ArrayBuffer>, addition: AttachmentAddition) => Promise<void>)
    | undefined;
  /** The draft's own environment. Optional transcript cleanup runs there, never on the audio destination. */
  readonly environmentId: EnvironmentId;
  /** The draft's project: its vocabulary on that environment and its name become recognition hints. */
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | null | undefined;
  readonly ownerKey: string;
  readonly disabled?: boolean | undefined;
  /**
   * Until a destination is chosen, voice input is offered and its first gesture opens Voice
   * settings. False hides it instead, for editors whose draft would not survive the navigation.
   */
  readonly offerSetup?: boolean | undefined;
  /** The editor shows a first-use model download beside its mic, so setup skips the dialog. */
  readonly inlineSetup?: boolean | undefined;
  /** False for editors that do not show live text, sparing them its updates and the stream's partial text. */
  readonly readsActivity?: boolean | undefined;
  readonly allowDraftEdits?: boolean;
  /** True for editors that draw the microphone level from this hook; each level re-renders them. */
  readonly readsLevel?: boolean | undefined;
  /** A child like ComposerVoicePreview can read live text directly from the session. */
  readonly partialText?: boolean | undefined;
  /** False keeps the transcript off the cleanup provider even when cleanup is on; the model test uses it. */
  readonly cleanup?: boolean | undefined;
  readonly waitForDraft?: VoiceInputTarget["waitForDraft"];
  readonly waitForSubmission?: VoiceInputTarget["waitForSubmission"];
  readonly readDraft: () => DraftInput;
  readonly commitDraft: (
    text: string,
    selection: { readonly start: number; readonly end: number },
  ) => void;
  /** Supplies cleanup's context when the text lands outside this draft, such as in another app. */
  readonly prepareCleanup?: (intent: SpeechPostProcessingIntent) => Promise<{
    readonly draft: DraftInput | null;
    readonly targetApp: string | null;
  }>;
  /** Reports why a spoken command produced no text; defaults to a toast. */
  readonly onCommandFailure?: (message: string) => void;
  /** Names the draft in the indicator shown while a recording's editor is off screen. */
  readonly label?: string | null | undefined;
  /** False while the editor stays mounted out of sight, so the indicator still shows. */
  readonly presented?: boolean | undefined;
  /**
   * A draft that is stored outside its editor keeps recording when the editor shows another
   * owner or unmounts; the transcript lands in the stored draft instead.
   */
  readonly persistentDraft?: VoiceInputPersistentDraft | undefined;
};

/** Why a spoken command can't run on the draft's environment, or null when it can. */
function commandBlocker(
  environment: {
    readonly supported: boolean;
    readonly reachable: boolean;
    readonly label: string | undefined;
  },
  m: M,
): string | null {
  const name = environment.label;
  if (!readCleanupGrant())
    return m(msg("Spoken commands use transcript cleanup. Turn it on in Voice settings."));
  if (!environment.supported)
    return name === undefined
      ? m(msg("This environment runs a T3 server without spoken commands. Update it to use them."))
      : m(msg`${{ name }} runs a T3 server without spoken commands. Update it to use them.`);
  if (!environment.reachable)
    return name === undefined
      ? m(msg("This environment isn't available for transcript cleanup right now."))
      : m(msg`${{ name }} isn't available for transcript cleanup right now.`);
  return null;
}

/**
 * Dictation audio leaves this device only for the environment the person chose, and the
 * recording is abandoned the moment that choice changes or its connection drops. Apple Speech
 * ("device") and `localDefaultEnvironmentId`, the environment on this same machine, keep audio
 * on the device; the latter becomes a grant only on a mic press.
 */
export function useVoiceTranscriptionDestination() {
  const gt = useGT();
  const hydrated = useClientSettingsHydrated();
  const choice = useAudioChoice();
  const grant = choice === "off" ? null : choice;
  const appleSpeechAvailable = useAppleSpeechLocales().length > 0;
  const device = hydrated && grant?.destination.kind === "device";
  const environmentId =
    hydrated && grant && grant.destination.kind !== "device"
      ? grant.destination.environmentId
      : null;
  const environmentPresentationAtom =
    environmentId === null
      ? NULL_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId);
  const environmentLabel = useAtomValue(
    environmentPresentationAtom,
    (presentation) => presentation?.entry.target.label ?? null,
  );
  const clientHost = useIsClientHostEnvironment(environmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryIsClientHost = useIsClientHostEnvironment(primaryEnvironmentId);
  const primaryTranscribes = useAtomValue(
    primaryEnvironmentId === null
      ? NULL_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(primaryEnvironmentId),
    (presentation) =>
      presentation?.serverConfig?.environment.capabilities.voiceTranscription === true,
  );
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const canDictate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const cloud = grant?.destination.kind === "cloud" ? grant.destination : undefined;
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
  const supported = useAtomValue(
    environmentPresentationAtom,
    (presentation) =>
      presentation?.serverConfig?.environment.capabilities[
        provider ? "cloudVoiceTranscription" : "voiceTranscription"
      ] === true,
  );
  return {
    ...(hydrated && choice === null ? { offerFirstRunSetup: true } : {}),
    ...(hydrated && choice === null && primaryIsClientHost && primaryTranscribes
      ? { localDefaultEnvironmentId: primaryEnvironmentId }
      : {}),
    // The chosen environment runs on this machine.
    ...(clientHost ? { clientHost: true } : {}),
    environmentId,
    ...(device ? { device: true, onDevice: appleSpeechAvailable } : {}),
    ...(provider ? { cloudProvider: provider } : {}),
    ...(model ? { cloudModel: model } : {}),
    grantId: grant?.id ?? null,
    label: device
      ? APPLE_SPEECH_LABEL
      : provider && environmentLabel !== null
        ? gt`${{ provider: CLOUD_SPEECH_LABELS[provider] }} via ${{ environment: environmentLabel }}`
        : environmentLabel,
    prepared: supported && canDictate ? connection : null,
  };
}

function reportCommandFailure(message: string, m: M) {
  toastManager.add({ type: "warning", title: m(msg("Spoken command")), description: message });
}

const selectPreview = (activity: VoiceInputSessionActivity) => activity.preview;
const selectLevel = (activity: VoiceInputSessionActivity) => activity.level;

/**
 * Why the composer mic cannot start yet, or null when it can or should not show at all
 * (a browser that cannot capture audio has nothing to turn on).
 */
export function useSpeechUnavailableReason(speech: {
  readonly available: boolean;
  readonly busyElsewhere: boolean;
  readonly status: EnvironmentSpeechStatus | null;
}) {
  const gt = useGT();
  const hydrated = useClientSettingsHydrated();
  const choice = useAudioChoice();
  const grant = choice === "off" ? null : choice;
  const destination = useVoiceTranscriptionDestination();
  const environment = useEnvironment(destination.environmentId);
  const connection = Option.getOrNull(usePreparedConnection(destination.environmentId));
  const canCapture =
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof AudioWorkletNode !== "undefined";
  if (!canCapture || speech.available) return null;
  if (speech.busyElsewhere) return gt`Another voice recording is already active.`;
  if (destination.device && !destination.onDevice) return gt`Apple Speech (unavailable)`;
  const where = destination.label;
  if (destination.prepared) {
    return speech.status?.supported === false ? speech.status.reason : gt`Checking voice input.`;
  }
  if (!hydrated) return gt`Loading voice settings.`;
  if (!grant) return gt`Voice input is off. Turn it on in Settings > Voice.`;
  if (!connection || !environment?.serverConfig) {
    return where
      ? gt`${{ destination: where }} is not connected. Check Settings > Voice.`
      : gt`The voice destination is not connected. Check Settings > Voice.`;
  }
  if (environment.serverConfig.environment.capabilities.voiceTranscription !== true) {
    return where
      ? gt`${{ destination: where }} can't transcribe voice. Pick another destination in Settings > Voice.`
      : gt`The voice destination can't transcribe voice. Pick another destination in Settings > Voice.`;
  }
  return where
    ? gt`Voice input is not ready on ${{ destination: where }}. Check Settings > Voice.`
    : gt`Voice input is not ready on the voice destination. Check Settings > Voice.`;
}

export function useEnvironmentSpeechInput(input: HookInput) {
  const m = useStableCallback(useMessages());
  const navigate = useNavigate();
  const [rawAudioChoice, setRawAudioChoice] = useRawAudioChoice();
  const destination = useVoiceTranscriptionDestination();
  const prepared = destination.prepared;
  const onDevice = destination.onDevice === true;
  const grantId = destination.grantId;
  const cloudProvider = destination.cloudProvider;
  const cloudModel = destination.cloudModel;
  const draftPresentationAtom = environmentPresentations.presentationAtom(input.environmentId);
  const draftSupportsCleanup = useAtomValue(draftPresentationAtom, (presentation) => {
    const capabilities = presentation?.serverConfig?.environment.capabilities;
    return Boolean(capabilities?.voiceTranscription || capabilities?.cloudVoiceTranscription);
  });
  const draftSupportsCommands = useAtomValue(
    draftPresentationAtom,
    (presentation) => presentation?.serverConfig?.environment.capabilities.voiceCommands === true,
  );
  const draftEnvironmentLabel = useAtomValue(
    draftPresentationAtom,
    (presentation) => presentation?.entry.target.label,
  );
  const originatingConnection = Option.getOrNull(usePreparedConnection(input.environmentId));
  const canCleanUp = useEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope);
  const cleanupPrepared = canCleanUp && draftSupportsCleanup ? originatingConnection : null;
  const [status, setStatus] = useState<{
    readonly prepared: PreparedConnection;
    readonly value: EnvironmentSpeechStatus | null;
  } | null>(null);
  const [setup, setSetup] = useState(INITIAL_SETUP);
  const [previousDestination, setPreviousDestination] = useState({ prepared, grantId });
  const [previousOwner, setPreviousOwner] = useState({
    key: input.ownerKey,
    disabled: input.disabled,
  });
  if (previousDestination.prepared !== prepared || previousDestination.grantId !== grantId) {
    setPreviousDestination({ prepared, grantId });
    setSetup(INITIAL_SETUP);
  }
  if (previousOwner.key !== input.ownerKey || previousOwner.disabled !== input.disabled) {
    setPreviousOwner({ key: input.ownerKey, disabled: input.disabled });
    setSetup(INITIAL_SETUP);
  }

  const { session, destinationSession } = useRetainedVoiceInputSession({
    prepared,
    grantId,
    onDevice,
    cloudProvider,
    cloudModel,
  });
  const snapshot = useVoiceInputSessionSnapshot(session);
  const owns = snapshot.target?.ownerKey === input.ownerKey;
  const preview = useVoiceInputSessionActivity(
    input.readsActivity === false ? null : session,
    input.ownerKey,
    selectPreview,
  );
  const level = useVoiceInputSessionActivity(
    input.readsLevel ? session : null,
    input.ownerKey,
    selectLevel,
  );
  const state = owns ? snapshot.state : IDLE_VOICE_STATE;
  const retryingDictation =
    state.phase === "error" &&
    state.errorCode === "transcription-failed" &&
    !snapshot.target?.attachRecording;
  const rawAudio = voiceInputBlocksSubmission(state)
    ? Boolean(snapshot.target?.attachRecording)
    : !retryingDictation && rawAudioChoice === true && input.acceptsAudio === true;
  // One microphone: another draft's recording leaves this editor without voice input until it ends.
  const busyElsewhere = !owns && voiceInputBlocksSubmission(snapshot.state);

  const intentRef = useRef<SpeechPostProcessingIntent>("dictate");
  const [recordingIntent, setRecordingIntent] = useState<SpeechPostProcessingIntent>("dictate");
  const startRequestRef = useRef(0);
  const grantedPressRef = useRef<{ readonly owner: string; readonly settle: () => void } | null>(
    null,
  );
  // Ends a granted press that will not start, so whoever awaits `start()` stops waiting.
  const dropGrantedPress = (owner?: string) => {
    const press = grantedPressRef.current;
    if (!press || (owner !== undefined && press.owner !== owner)) return;
    grantedPressRef.current = null;
    press.settle();
  };
  const latestSetupRef = useRef(setup);
  const commandEnvironment = {
    supported: draftSupportsCommands,
    reachable: cleanupPrepared !== null,
    label: draftEnvironmentLabel,
  };
  const latest = {
    input,
    cleanupPrepared,
    commandEnvironment,
    session,
    destinationSession,
    rawAudio,
  };
  const latestRef = useRef(latest);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed props before an async completion can read them through the session
  useLayoutEffect(() => {
    // Let a download or an already open setup dialog finish loading in the background.
    if (rawAudio && !latestRef.current.rawAudio && !setup.downloading && !setup.open)
      startRequestRef.current += 1;
    latestRef.current = latest;
    latestSetupRef.current = setup;
  });
  const mountedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate setup requests when their transcription destination changes or the editor unmounts
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startRequestRef.current += 1;
    };
  }, [destinationSession]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release a recording that cannot outlive its editor, even when it belongs to a previous destination
  useEffect(() => () => session?.ownerChanged(latestRef.current.input.ownerKey), [session]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the global indicator this draft is on screen
  useEffect(
    () => (input.presented === false ? undefined : presentVoiceOwner(input.ownerKey)),
    [input.ownerKey, input.presented],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes the chosen environment's speech status once its connection is available
  useEffect(() => {
    if (rawAudio || !prepared || cloudProvider) return;
    let disposed = false;
    void probeSpeechStatus(prepared)
      .then((value) => {
        if (!disposed) setStatus({ prepared, value });
      })
      .catch(() => {
        if (!disposed) setStatus({ prepared, value: null });
      });
    return () => {
      disposed = true;
    };
  }, [prepared, cloudProvider, rawAudio]);
  const currentStatus = !cloudProvider && status?.prepared === prepared ? status.value : null;
  const setupModelId = setup.model?.id;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls download progress while setup owns an active model download
  useEffect(() => {
    if (!(setup.open || setup.inline) || !setup.downloading || !prepared || !setupModelId) return;
    let disposed = false;
    let refreshing = false;
    const timer = window.setInterval(() => {
      if (refreshing) return;
      refreshing = true;
      void runEnvironmentSpeech(getEnvironmentSpeechModels(prepared))
        .then((result) => {
          if (disposed) return;
          const model = result.models.find((candidate) => candidate.id === setupModelId) ?? null;
          if (model)
            setSetup((current) => ({
              ...current,
              model: { ...model, recommended: current.model?.recommended ?? false },
            }));
        })
        .catch(() => undefined)
        .finally(() => {
          refreshing = false;
        });
    }, 1_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [prepared, setup.downloading, setup.inline, setup.open, setupModelId]);

  const previousOwnerRef = useRef(input.ownerKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abandons a recording that cannot outlive its editor when the draft's owner changes
  useEffect(() => {
    const previous = previousOwnerRef.current;
    if (previous === input.ownerKey && !input.disabled) return;
    previousOwnerRef.current = input.ownerKey;
    startRequestRef.current += 1;
    if (previous !== input.ownerKey) session?.ownerChanged(previous);
    else if (session?.ownerKey === input.ownerKey) session.cancel();
  }, [input.ownerKey, input.disabled, session]);

  const submitAfterDictation = useStableCallback((submit: (text: string) => void) => {
    if (latestRef.current.input.disabled || state.phase === "preparing") return;
    if (!session || !voiceInputBlocksSubmission(state)) {
      submit(latestRef.current.input.readDraft().text);
      return;
    }
    session.queueSubmission(latestRef.current.input.ownerKey, submit);
  });

  const createTarget = useStableCallback((): VoiceInputTarget => {
    const owner = latestRef.current.input.ownerKey;
    const readContext = () => {
      const current = latestRef.current;
      return {
        environmentId: current.input.environmentId,
        projectName: current.input.projectName ?? null,
        projectWords: resolveProjectSettings(
          readEnvironmentSettings(current.input.environmentId),
          current.input.projectId ?? null,
        ).settings.speechProjectCustomWords,
        clientSettings: getClientSettings(),
        cleanup: current.input.cleanup !== false,
        cleanupPrepared: current.cleanupPrepared,
        partialText: current.input.partialText ?? current.input.readsActivity !== false,
      };
    };
    // Once this editor shows another draft, its environment and cleanup must not see this one.
    const startContext = readContext();
    const persistent = latestRef.current.input.persistentDraft ?? null;
    // While this editor shows the owner, the live editor is the draft; otherwise the stored one.
    const live = () => mountedRef.current && latestRef.current.input.ownerKey === owner;
    return {
      ownerKey: owner,
      attachRecording: rawAudio
        ? (uri, { signal }) => {
            // The recording has ended: what joins the draft while it is read goes behind it.
            const addition = beginAttachmentAddition();
            const attach = async () => {
              const response = await fetch(uri, { signal });
              const samples = new Float32Array(await response.arrayBuffer());
              signal.throwIfAborted();
              const current = latestRef.current.input;
              if (!live() || current.disabled || !current.attachAudio) {
                throw new VoiceTranscriptionError({
                  code: "unavailable",
                  ...translatableMessage(msg("This draft is no longer available.")),
                });
              }
              await current.attachAudio(encodeSpeechWav(samples), addition);
            };
            return attach().finally(() => endAttachmentAddition(addition));
          }
        : null,
      label: latestRef.current.input.label ?? null,
      persistent: persistent !== null,
      open: persistent?.open ?? null,
      waitForSubmission: latestRef.current.input.waitForSubmission,
      waitForDraft: (signal) =>
        live() ? latestRef.current.input.waitForDraft?.(signal) : undefined,
      readDraft: () => {
        if (live()) return latestRef.current.input.readDraft();
        const text = persistent?.readStoredText();
        return text == null ? null : { text, selection: { start: text.length, end: text.length } };
      },
      commitDraft: (text, selection) => {
        if (!live()) {
          persistent?.commitStoredText(text);
          return;
        }
        if (latestRef.current.input.disabled) return;
        latestRef.current.input.commitDraft(text, selection);
      },
      readContext: () => (live() ? readContext() : startContext),
      postProcessing: {
        intent: () => intentRef.current,
        prepareCleanup: (intent) =>
          latestRef.current.input.prepareCleanup?.(intent) ?? Promise.resolve(null),
        commandBlocker: () => commandBlocker(latestRef.current.commandEnvironment, m),
        onCommandFailure: (message) =>
          latestRef.current.input.onCommandFailure
            ? latestRef.current.input.onCommandFailure(message)
            : reportCommandFailure(message, m),
      },
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a remounted editor takes over its draft's running recording so a queued Send still sees the transcript
  useEffect(() => {
    if (session?.ownerKey === input.ownerKey && voiceInputBlocksSubmission(session.state))
      session.adopt(createTarget());
  }, [session, input.ownerKey, createTarget]);
  // `modelId` is passed when setup has only just chosen the model and state has not caught up.
  const downloadSetupModel = useStableCallback(async (chosenModelId?: string) => {
    const modelId = chosenModelId ?? setupModelId;
    if (!prepared || !modelId || setup.downloading) return;
    const request = ++startRequestRef.current;
    setSetup((current) => ({ ...current, downloading: true, error: null }));
    try {
      const downloaded = await runEnvironmentSpeech(
        downloadEnvironmentSpeechModel(prepared, modelId),
      );
      if (request !== startRequestRef.current) return;
      const outcome = getSpeechModelDownloadOutcome(downloaded, modelId);
      if (outcome === "needs-selection") {
        try {
          await runEnvironmentSpeech(selectEnvironmentSpeechModel(prepared, modelId));
        } catch {
          if (request !== startRequestRef.current) return;
          setSetup((current) => ({
            ...current,
            open: true,
            inline: false,
            downloading: false,
            error: m(
              msg("The model downloaded, but this environment could not select it. Try again."),
            ),
          }));
          return;
        }
      }
      if (request !== startRequestRef.current) return;
      const next = await probeSpeechStatus(prepared, true);
      if (request !== startRequestRef.current) return;
      setStatus({ prepared, value: next });
      const ready =
        outcome !== "incomplete" &&
        next.supported &&
        next.modelId === modelId &&
        next.state !== "missing-model";
      if (ready && latestSetupRef.current.inline) {
        setSetup(INITIAL_SETUP);
        toastManager.add({
          type: "success",
          title: m(msg("Voice input is ready")),
          description: m(msg("Press the microphone to start dictating.")),
        });
        return;
      }
      // A failed inline download opens the dialog, which explains it and offers the retry.
      setSetup((current) => ({
        ...current,
        open: true,
        inline: false,
        downloading: false,
        step: ready ? 1 : current.step,
        error: ready ? null : m(msg("The model is not ready. Try downloading it again.")),
      }));
    } catch (error) {
      if (request !== startRequestRef.current) return;
      setSetup((current) => ({
        ...current,
        open: true,
        inline: false,
        downloading: false,
        error:
          speechModelDownloadErrorDetail(error) ??
          m(
            msg("Could not download the model. Check this environment's connection and try again."),
          ),
      }));
    }
  });

  const cancelSetupDownload = useStableCallback(async () => {
    if (!prepared || !setupModelId) return;
    startRequestRef.current += 1;
    setSetup((current) => ({ ...current, open: false, inline: false, downloading: false }));
    try {
      await runEnvironmentSpeech(cancelEnvironmentSpeechModelDownload(prepared, setupModelId));
    } catch (error) {
      setSetup((current) => ({
        ...current,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  });

  const loadSetupCatalog = useStableCallback(
    async (
      connection: PreparedConnection,
      selectedModelId: string,
      benchmarkTier: SpeechBenchmarkTier,
      request: number,
    ) => {
      // On this machine the recommended model downloads straight away, beside the mic.
      const inline =
        destination.clientHost === true && latestRef.current.input.inlineSetup === true;
      setSetup({ ...INITIAL_SETUP, open: !inline, inline });
      const catalog = await runEnvironmentSpeech(
        getEnvironmentSpeechModels(connection, true),
      ).catch(() => null);
      if (request !== startRequestRef.current) return;
      const choice = chooseSetupSpeechModel(catalog?.models ?? [], {
        selectedModelId,
        intent: getClientSettings().speechLanguage,
        preferred: preferredSpeechLanguages(),
        benchmarkTier,
      });
      setSetup((current) => ({
        ...current,
        // Without a model to download there is a choice to make, which needs the dialog.
        open: current.open || !choice,
        inline: current.inline && choice !== null,
        model: choice ? { ...choice.model, recommended: choice.recommended } : null,
        language: choice?.language ?? null,
        catalogFailed: catalog === null,
        error: choice
          ? null
          : catalog
            ? m(
                msg(
                  "No model matches your language. Choose a model or change the language in Voice settings.",
                ),
              )
            : m(msg("Could not load transcription models. Check the connection and try again.")),
      }));
      if (inline && choice) await downloadSetupModel(choice.model.id);
    },
  );

  const start = useStableCallback(
    async (options?: { readonly intent?: SpeechPostProcessingIntent }) => {
      if (
        latestRef.current.input.disabled ||
        (session && voiceInputBlocksSubmission(session.state))
      )
        return;
      const intent = options?.intent ?? "dictate";
      const blocked = intent === "command" ? commandBlocker(commandEnvironment, m) : null;
      if (blocked) {
        if (latestRef.current.input.onCommandFailure)
          latestRef.current.input.onCommandFailure(blocked);
        else reportCommandFailure(blocked, m);
        return;
      }
      intentRef.current = intent;
      setRecordingIntent(intent);
      if (session !== destinationSession && session?.state.phase === "error") session.cancel();
      // A spoken command needs its words, so it never records raw audio (patches/global-dictation.md).
      if (rawAudio && intent !== "command") {
        if (destinationSession) await destinationSession.start(createTarget());
        return;
      }
      if (setup.downloading) {
        // An inline download already reports beside the mic.
        if (!setup.inline) setSetup((current) => ({ ...current, open: true }));
        return;
      }
      if (!grantId) {
        if (destination.localDefaultEnvironmentId) {
          // This press is the consent: the audio stays on this machine. Recording starts once the
          // grant's session exists, and the returned promise waits for it so a held shortcut's
          // release still lands after preparation.
          const environmentId = destination.localDefaultEnvironmentId;
          dropGrantedPress();
          await new Promise<void>((settle) => {
            const press = { owner: latestRef.current.input.ownerKey, settle };
            grantedPressRef.current = press;
            window.setTimeout(() => {
              if (grantedPressRef.current === press) dropGrantedPress();
            }, GRANT_RESUME_WINDOW_MS);
            chooseAudioDestination({ kind: "environment", environmentId });
          });
          return;
        }
        if (destination.offerFirstRunSetup && latestRef.current.input.offerSetup !== false)
          await navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
        return;
      }
      if (!destinationSession) return;
      if (rawAudioChoice === null && input.acceptsAudio) {
        setRawAudioChoice(false);
        toastManager.add({
          type: "info",
          title: m(msg("This model accepts audio. You can turn on raw audio in Voice settings.")),
          timeout: 8000,
          actionProps: {
            children: m(msg("Voice settings")),
            onClick: () => void navigate({ to: "/settings/voice", hash: "voice-raw-audio" }),
          },
        });
      }
      const request = ++startRequestRef.current;
      const owner = latestRef.current.input.ownerKey;
      if (onDevice || cloudProvider) {
        await destinationSession.start(createTarget());
        return;
      }
      if (!prepared) return;
      setSetup(INITIAL_SETUP);
      const stillCurrent = () =>
        request === startRequestRef.current &&
        latestRef.current.destinationSession === destinationSession &&
        latestRef.current.input.ownerKey === owner &&
        !latestRef.current.input.disabled;
      const handleStatus = async (latestStatus: EnvironmentSpeechStatus) => {
        if (!stillCurrent()) return;
        setStatus({ prepared, value: latestStatus });
        if (!latestStatus.supported) {
          destinationSession.cancel();
          toastManager.add({
            type: "error",
            title: m(msg("Voice input is not available")),
            description: latestStatus.reason,
          });
        } else if (latestStatus.state === "missing-model") {
          destinationSession.cancel();
          await loadSetupCatalog(
            prepared,
            latestStatus.modelId,
            latestStatus.benchmarkTier,
            request,
          );
        }
      };

      if (currentStatus?.supported && currentStatus.state === "missing-model") {
        // Setup must remain usable without opening the microphone.
        const target = destinationSession.getSnapshot().target;
        const probeCurrent = () =>
          stillCurrent() && destinationSession.getSnapshot().target === target;
        const latestStatus = await probeSpeechStatus(prepared, true).catch((error: unknown) => {
          if (probeCurrent()) {
            toastManager.add({
              type: "error",
              title: m(msg("Could not start voice input")),
              description: error instanceof Error ? error.message : String(error),
            });
          }
          return null;
        });
        if (!probeCurrent() || !latestStatus) return;
        await handleStatus(latestStatus);
        if (!latestStatus.supported || latestStatus.state === "missing-model" || !probeCurrent())
          return;
      }

      await destinationSession.start(
        createTarget(),
        (latestStatus) => void handleStatus(latestStatus),
      );
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- continues the mic press that granted this machine as the destination once that grant's session and connection exist
  useEffect(() => {
    const press = grantedPressRef.current;
    if (!press) return;
    const canResume = press.owner === input.ownerKey && !input.disabled && !rawAudio;
    // The status probe decides between recording and the model download, so the press waits for it.
    if (
      canResume &&
      (!grantId || !destinationSession || !prepared || status?.prepared !== prepared)
    )
      return;
    grantedPressRef.current = null;
    // The press that granted this machine keeps its gesture, so a spoken command stays one.
    if (canResume) void start({ intent: intentRef.current }).finally(press.settle);
    else press.settle();
  }, [
    grantId,
    destinationSession,
    prepared,
    status,
    input.ownerKey,
    input.disabled,
    rawAudio,
    start,
  ]);

  const ownerKey = input.ownerKey;
  const recordingActive = voiceInputBlocksSubmission(state);
  const phase = state.phase;
  const gesture = recordingIntent === "command" ? "command" : "dictate";
  // Reads the level outside render, so a composer that draws none does not re-render for each one.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors this editor's recording into the store the desktop pill reads, outside React
  useEffect(() => {
    if (!recordingActive || !owns || session === null) {
      publishRecording(ownerKey, null);
      return;
    }
    const publish = () => {
      const activity = session.getActivity();
      publishRecording(ownerKey, {
        ownerKey,
        phase,
        gesture,
        level: Math.round(activity.level * 10) / 10,
        preview:
          activity.preview && (phase === "recording" || phase === "transcribing")
            ? `${activity.preview.committed}${activity.preview.tentative}`
            : null,
      });
    };
    publish();
    return session.subscribeActivity(publish);
  }, [ownerKey, recordingActive, owns, session, phase, gesture]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an editor that unmounts mid-recording leaves no stale entry behind
  useEffect(() => () => publishRecording(ownerKey, null), [ownerKey]);

  const destinationReady =
    grantId === null
      ? Boolean(destination.localDefaultEnvironmentId) ||
        (Boolean(destination.offerFirstRunSetup) && input.offerSetup !== false)
      : onDevice ||
        (prepared !== null &&
          (cloudProvider !== undefined ||
            (status?.prepared === prepared && status.value?.supported !== false)));
  const { inline: inlineSetup, ...setupState } = setup;
  return {
    available:
      (rawAudio || destinationReady) &&
      !busyElsewhere &&
      typeof navigator !== "undefined" &&
      Boolean(navigator.mediaDevices?.getUserMedia) &&
      typeof AudioWorkletNode !== "undefined",
    status: currentStatus,
    transcriptionEnvironmentId: destination.environmentId,
    transcriptionEnvironmentLabel: destination.label,
    setup: {
      ...setupState,
      open: setup.open && !rawAudio,
      setOpen: (open: boolean) => setSetup((current) => ({ ...current, open })),
      retryCatalog:
        setup.open && setup.catalogFailed && prepared && currentStatus?.supported
          ? () =>
              loadSetupCatalog(
                prepared,
                currentStatus.modelId,
                currentStatus.benchmarkTier,
                ++startRequestRef.current,
              )
          : null,
      download: downloadSetupModel,
      cancelDownload: cancelSetupDownload,
      startRecording: async () => {
        setSetup((current) => ({ ...current, open: false }));
        // A spoken command that waited for its model must still run as a command.
        await start({ intent: intentRef.current });
      },
    },
    // Progress of a model download that runs beside the mic rather than in the dialog.
    ...(inlineSetup && setup.downloading
      ? {
          download: {
            downloaded: setup.model?.downloaded ?? 0,
            total: setup.model?.size ?? 0,
          },
        }
      : {}),
    state,
    preview: state.phase === "recording" || state.phase === "transcribing" ? preview : null,
    level,
    recordingStartedAt: owns ? snapshot.recordingStartedAt : null,
    draftHadText: owns && snapshot.draftHadText,
    preparing: state.phase === "preparing",
    busyElsewhere,
    blocksSubmission: voiceInputBlocksSubmission(state),
    freezesEditor:
      voiceInputBlocksSubmission(state) && (!input.allowDraftEdits || snapshot.sendPending),
    start,
    /** Changes what a running recording becomes, for a modifier added during a held key. */
    retarget: useStableCallback((intent: SpeechPostProcessingIntent) => {
      intentRef.current = intent;
      setRecordingIntent(intent);
    }),
    rawAudio,
    prewarm: useStableCallback(() => {
      if (rawAudio || !grantId || !prepared || cloudProvider || onDevice || state.phase !== "idle")
        return;
      // A cached missing-model status can predate a model selection; the environment decides.
      if (currentStatus?.supported === false) return;
      prewarmEnvironmentSpeech(prepared, runEnvironmentSpeech, bindAudioGrant(grantId));
    }),
    submitAfterDictation,
    stop: useStableCallback(() => (owns && session ? session.stop() : Promise.resolve())),
    /** Controls this draft's recording later, even once the editor shows another draft. */
    bindRecording: useStableCallback(() => {
      const owner = latestRef.current.input.ownerKey;
      // Read late: a first press that grants this machine gets its session a moment after binding.
      const bound = () => {
        dropGrantedPress(owner);
        const current = latestRef.current.session;
        const target = current?.getSnapshot().target;
        return target?.ownerKey === owner && Boolean(target.attachRecording) === rawAudio
          ? current
          : null;
      };
      return {
        stop: () => bound()?.stop() ?? Promise.resolve(),
        cancel: () => bound()?.cancel(),
      };
    }),
    cancel: useStableCallback(() => {
      dropGrantedPress();
      if (!rawAudio) {
        startRequestRef.current += 1;
        setSetup(INITIAL_SETUP);
      }
      if (owns) session?.cancel();
    }),
    // A command's raw transcript is the instruction itself, so skipping its cleanup discards it.
    skipPostProcessing: useStableCallback(() => {
      if (!owns) return;
      if (intentRef.current === "command") session?.cancel();
      else session?.skipPostProcessing();
    }),
  };
}
