import { useAtomValue } from "@effect/atom-react";
import { CommonActions, useRoute } from "@react-navigation/native";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { Atom, AsyncResult } from "effect/reactivity";
import { requireOptionalNativeModule } from "expo";
import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";

import { useAppActive } from "../../lib/appState";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { shellCachesReadAtom } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import { workspaceConnections, workspaceStateAtom } from "../../state/workspace";
import { selectWorkspaceDetail } from "../layout/workspace/workspace-detail-selection";
import { markWorkspaceThreadReopened } from "../layout/workspace/workspace-selection-store";
import {
  INACTIVE_FLOW_KEY,
  newTaskFlowKey,
  newTaskFlowStateAtom,
} from "../threads/new-task-flow-state";
import { voiceInputAtom, voiceInputAvailableAtom } from "./VoiceInputProvider";
import { voiceGrantLoadedAtom } from "./voiceDestination";
import {
  buildVoiceIntentProjectsCatalog,
  canAutoStartVoiceRecording,
  resolveVoiceIntentPressAction,
  resolveVoiceThreadProject,
  type PendingVoiceAutoRecord,
  type VoiceThreadIntentRequest,
} from "./voiceThreadIntentModel";

interface VoiceIntentControls {
  addListener(
    event: "voiceThreadIntent",
    listener: (request: VoiceThreadIntentRequest) => void,
  ): { remove(): void };
  takePendingVoiceThreadIntent(): VoiceThreadIntentRequest | null;
  setVoiceIntentProjects(json: string): void;
}

type Composer = {
  readonly ownerKey: string;
  readonly canSendAfterDictation: boolean;
  readonly sendPending: boolean;
  readonly startRecording: () => void;
  readonly queueSend: () => boolean;
  readonly stopRecording: () => Promise<void>;
};

const composers = new Map<string, Composer>();
const autoRecordAtom = Atom.make<PendingVoiceAutoRecord>({ kind: "idle" }).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:voice-intent:auto-record"),
);
let expiry: ReturnType<typeof setTimeout> | undefined;
let pendingSend: {
  readonly ownerKey: string;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
} | null = null;

function clearPendingSend() {
  if (pendingSend) clearTimeout(pendingSend.timer);
  pendingSend = null;
}

function deliverPendingSend(composer: Composer) {
  if (pendingSend?.ownerKey !== composer.ownerKey) return;
  const { expiresAt } = pendingSend;
  clearPendingSend();
  if (Date.now() >= expiresAt || !composer.queueSend()) void composer.stopRecording();
}

function clearAutoRecord() {
  clearTimeout(expiry);
  appAtomRegistry.set(autoRecordAtom, { kind: "idle" });
}

function cancelAutoRecord(requestId: string | undefined) {
  const current = appAtomRegistry.get(autoRecordAtom);
  if (current.kind === "armed" && current.requestId === requestId) clearAutoRecord();
}

function projectList() {
  return {
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    threads: appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
    serverConfigs: appAtomRegistry.get(environmentServerConfigsAtom),
  };
}

function publishProjects(native: VoiceIntentControls) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: string | undefined;
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!appAtomRegistry.get(shellCachesReadAtom)) return;
      const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
      const json = JSON.stringify(
        buildVoiceIntentProjectsCatalog({
          ...projectList(),
          environmentLabel: (id) => presentations.get(id)?.entry.target.label ?? String(id),
        }),
      );
      if (previous === json) return;
      native.setVoiceIntentProjects(json);
      previous = json;
    }, 500);
  }
  const subscriptions = [
    appAtomRegistry.subscribe(shellCachesReadAtom, schedule),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, schedule),
    appAtomRegistry.subscribe(environmentPresentations.presentationsAtom, schedule),
    appAtomRegistry.subscribe(environmentThreadShells.threadShellsAtom, schedule),
    appAtomRegistry.subscribe(environmentServerConfigsAtom, schedule),
  ];
  schedule();
  return () => {
    clearTimeout(timer);
    for (const unsubscribe of subscriptions) unsubscribe();
  };
}

const readinessAtom = Atom.make((get) => {
  if (!get(shellCachesReadAtom) || AsyncResult.isInitial(get(mobilePreferencesAtom)))
    return "hydrating";
  if (get(environmentProjects.projectsAtom).length > 0) return "ready";
  const workspace = get(workspaceStateAtom);
  return workspace.hasConnectingEnvironment || workspace.hasSyncingConnectedEnvironment
    ? "connecting"
    : "ready";
});

async function openScratch() {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const environment = appAtomRegistry
    .get(workspaceConnections.environmentsAtom)
    .find(
      (candidate) =>
        availableScratchWorkspaceRoot(
          candidate.connectionState,
          configs.get(candidate.environmentId),
        ) !== null,
    );
  if (!environment) return null;
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId: environment.environmentId, input: {} },
    { reportFailure: false },
  );
  return result._tag === "Success" ? result.value : null;
}

function startNewThread(request: VoiceThreadIntentRequest) {
  clearAutoRecord();
  let cancelled = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = appAtomRegistry.subscribe(readinessAtom, check);
  function stopWaiting() {
    unsubscribe();
    clearTimeout(timeout);
  }
  async function open() {
    stopWaiting();
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    const project =
      resolveVoiceThreadProject({
        ...projectList(),
        request,
        lastThreadProject: AsyncResult.isSuccess(preferences)
          ? preferences.value.lastThreadProject
          : undefined,
      }) ?? (await openScratch());
    whenRootNavigationReady(() => {
      if (cancelled) return;
      if (!project) {
        rootNavigationRef.dispatch(CommonActions.navigate("NewTaskProject"));
        return;
      }
      const requestId = uuidv4();
      markWorkspaceThreadReopened(undefined);
      appAtomRegistry.set(autoRecordAtom, {
        kind: "armed",
        requestId,
        expiresAt: Date.now() + 10_000,
      });
      expiry = setTimeout(() => cancelAutoRecord(requestId), 10_000);
      rootNavigationRef.dispatch(
        selectWorkspaceDetail({
          name: "Thread",
          params: {
            draft: {
              requestId,
              environmentId: String(project.environmentId),
              projectId: String(project.id),
            },
          },
        }),
      );
    });
  }
  function check() {
    const readiness = appAtomRegistry.get(readinessAtom);
    if (readiness === "ready") void open();
    else if (readiness === "connecting") timeout ??= setTimeout(() => void open(), 5_000);
  }
  check();
  return () => {
    cancelled = true;
    stopWaiting();
    clearAutoRecord();
  };
}

export function installVoiceThreadIntent(): () => void {
  const native =
    Platform.OS === "ios"
      ? requireOptionalNativeModule<VoiceIntentControls>("T3NativeControls")
      : null;
  if (
    !native?.takePendingVoiceThreadIntent ||
    !native.setVoiceIntentProjects ||
    !native.addListener
  )
    return () => {};
  const disposeProjects = publishProjects(native);
  const { session } = appAtomRegistry.get(voiceInputAtom);
  let cancelStart: (() => void) | undefined;
  const unsubscribe = session.subscribe(() => {
    if (!pendingSend) return;
    const { state, ownerKey } = session.getSnapshot();
    if (
      ownerKey !== pendingSend.ownerKey ||
      state.phase === "idle" ||
      state.phase === "error" ||
      state.phase === "preparing"
    ) {
      clearPendingSend();
    }
  });
  function handleIntent(request: VoiceThreadIntentRequest) {
    const { state, ownerKey, focusedOwners, pendingSendOwnerKey } = session.getSnapshot();
    const composer = ownerKey === null ? undefined : composers.get(ownerKey);
    const action = resolveVoiceIntentPressAction({
      phase: state.phase,
      ownerKey,
      ownerFocused: ownerKey !== null && focusedOwners.has(ownerKey),
      sendPending: pendingSendOwnerKey !== null && pendingSendOwnerKey === ownerKey,
      composer,
    });
    cancelStart?.();
    cancelStart = undefined;
    clearPendingSend();
    switch (action.kind) {
      case "startNewThread":
        cancelStart = startNewThread(request);
        break;
      case "queueSend":
        if (!composer?.queueSend()) void session.stop(ownerKey);
        break;
      case "openAndQueueSend":
        if (ownerKey !== null) {
          const timer = setTimeout(() => {
            clearPendingSend();
            void session.stop(ownerKey);
          }, 5_000);
          pendingSend = { ownerKey, expiresAt: Date.now() + 5_000, timer };
        }
        session.openDraft();
        break;
      case "openAndStop":
        session.openDraft();
        void session.stop(ownerKey);
        break;
      case "stop":
        void session.stop(ownerKey);
        break;
      case "cancel":
        session.cancel(ownerKey);
        break;
      case "noop":
        break;
    }
  }
  const subscription = native.addListener("voiceThreadIntent", handleIntent);
  const pending = native.takePendingVoiceThreadIntent();
  if (pending) handleIntent(pending);
  return () => {
    subscription.remove();
    cancelStart?.();
    clearPendingSend();
    unsubscribe();
    disposeProjects();
  };
}

export function useVoiceThreadIntentComposer(
  composer: Composer & {
    readonly disabled: boolean;
    readonly hasRecordingHandler: boolean;
    readonly hasText: boolean;
  },
) {
  const route = useRoute();
  const requestId = (route.params as { draft?: { requestId?: string } } | undefined)?.draft
    ?.requestId;
  // A reused Thread screen can still show the previous composer while the new draft binds.
  const flow = useAtomValue(newTaskFlowStateAtom(newTaskFlowKey(route) ?? INACTIVE_FLOW_KEY));
  const draftRequestId = flow.draftKey === composer.ownerKey ? requestId : undefined;
  const appActive = useAppActive();
  const preferencesLoaded = !AsyncResult.isInitial(useAtomValue(mobilePreferencesAtom));
  const voiceGrantLoaded = useAtomValue(voiceGrantLoadedAtom);
  const { ownerKey } = composer;
  const autoRecord = useAtomValue(autoRecordAtom);
  const { session } = useAtomValue(voiceInputAtom);
  const isTranscriberAvailable = useAtomValue(voiceInputAvailableAtom);
  const ownerFocused = useSyncExternalStore(session.subscribe, () =>
    session.getSnapshot().focusedOwners.has(ownerKey),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expose the current draft's send guards to the native intent between React commits
  useLayoutEffect(() => {
    if (Platform.OS !== "ios") return;
    composers.set(ownerKey, composer);
    return () => {
      if (composers.get(ownerKey) === composer) composers.delete(ownerKey);
    };
  }, [composer, ownerKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a draft that loses focus must not start recording on return
  useEffect(() => {
    if (ownerFocused) return () => cancelAutoRecord(draftRequestId);
  }, [ownerFocused, draftRequestId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- deliver native requests when the microphone owner and its recording destination are ready
  useEffect(() => {
    if (ownerFocused) deliverPendingSend(composer);
    if (autoRecord.kind !== "armed" || autoRecord.requestId !== draftRequestId) return;
    if (composer.hasText || Date.now() >= autoRecord.expiresAt) {
      clearAutoRecord();
      return;
    }
    if (
      canAutoStartVoiceRecording({
        ...composer,
        appActive,
        ownerFocused,
        isTranscriberAvailable,
        preferencesLoaded,
        voiceGrantLoaded,
      })
    ) {
      clearAutoRecord();
      composer.startRecording();
    }
  }, [
    appActive,
    autoRecord,
    composer,
    draftRequestId,
    ownerFocused,
    isTranscriberAvailable,
    preferencesLoaded,
    voiceGrantLoaded,
  ]);

  return () => cancelAutoRecord(draftRequestId);
}
