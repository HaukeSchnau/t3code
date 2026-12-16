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
  isPinnedVoiceThreadRequest,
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
  setVoiceIntentProjects(json: string): void;
}

const sendHandlers = new Map<string, () => boolean>();
const autoRecordAtom = Atom.make<PendingVoiceAutoRecord>({ kind: "idle" }).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:voice-intent:auto-record"),
);
let expiry: ReturnType<typeof setTimeout> | undefined;

function clearAutoRecord() {
  clearTimeout(expiry);
  appAtomRegistry.set(autoRecordAtom, { kind: "idle" });
}

function cancelAutoRecord(requestId: string | undefined) {
  const current = appAtomRegistry.get(autoRecordAtom);
  if (current.kind === "armed" && current.requestId === requestId) clearAutoRecord();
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
          projects: appAtomRegistry.get(environmentProjects.projectsAtom),
          serverConfigs: appAtomRegistry.get(environmentServerConfigsAtom),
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
    appAtomRegistry.subscribe(environmentServerConfigsAtom, schedule),
  ];
  schedule();
  return () => {
    clearTimeout(timer);
    for (const unsubscribe of subscriptions) unsubscribe();
  };
}

function makeReadinessAtom(request: VoiceThreadIntentRequest) {
  return Atom.make((get) => {
    if (!get(shellCachesReadAtom) || AsyncResult.isInitial(get(mobilePreferencesAtom)))
      return "hydrating";
    const projects = get(environmentProjects.projectsAtom);
    const workspace = get(workspaceStateAtom);
    if (isPinnedVoiceThreadRequest(request)) {
      const found = projects.some(
        (project) =>
          project.environmentId === request.environmentId && project.id === request.projectId,
      );
      if (found) return "ready";
      const environment = get(workspaceConnections.environmentsAtom).find(
        (candidate) => candidate.environmentId === request.environmentId,
      );
      if (
        workspace.isLoadingConnections ||
        workspace.hasPendingShellSnapshot ||
        environment?.connectionState === "connecting" ||
        workspace.hasSyncingConnectedEnvironment
      ) {
        return "connecting";
      }
      return "ready";
    }
    if (projects.length > 0) return "ready";
    return workspace.hasConnectingEnvironment || workspace.hasSyncingConnectedEnvironment
      ? "connecting"
      : "ready";
  });
}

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

function startNewThread(request: VoiceThreadIntentRequest, onSettled: () => void) {
  clearAutoRecord();
  let cancelled = false;
  let opened = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const readinessAtom = makeReadinessAtom(request);
  const unsubscribe = appAtomRegistry.subscribe(readinessAtom, check);
  function stopWaiting() {
    unsubscribe();
    clearTimeout(timeout);
  }
  async function open() {
    if (opened || cancelled) return;
    opened = true;
    stopWaiting();
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    const resolved = resolveVoiceThreadProject({
      projects: appAtomRegistry.get(environmentProjects.projectsAtom),
      threads: appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
      serverConfigs: appAtomRegistry.get(environmentServerConfigsAtom),
      request,
      lastThreadProject: AsyncResult.isSuccess(preferences)
        ? preferences.value.lastThreadProject
        : undefined,
    });
    const project = resolved ?? (isPinnedVoiceThreadRequest(request) ? null : await openScratch());
    whenRootNavigationReady(() => {
      if (cancelled) return;
      onSettled();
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
  if (!native?.setVoiceIntentProjects || !native.addListener) return () => {};
  const disposeProjects = publishProjects(native);
  const { session } = appAtomRegistry.get(voiceInputAtom);
  let cancelStart: (() => void) | undefined;
  function handleIntent(request: VoiceThreadIntentRequest) {
    const { state, ownerKey, focusedOwners, pendingSendOwnerKey } = session.getSnapshot();
    const ownerFocused = ownerKey !== null && focusedOwners.has(ownerKey);
    const sendHandler = ownerKey === null ? undefined : sendHandlers.get(ownerKey);
    const startPending =
      cancelStart !== undefined || appAtomRegistry.get(autoRecordAtom).kind === "armed";
    const action = resolveVoiceIntentPressAction({
      phase: state.phase,
      startPending,
      sendPending: pendingSendOwnerKey !== null && pendingSendOwnerKey === ownerKey,
      hasSendHandler: sendHandler !== undefined,
    });
    cancelStart?.();
    cancelStart = undefined;
    clearAutoRecord();
    switch (action.kind) {
      case "startNewThread": {
        let settled = false;
        let cancel: (() => void) | undefined;
        cancel = startNewThread(request, () => {
          settled = true;
          if (cancelStart === cancel) cancelStart = undefined;
        });
        if (!settled) cancelStart = cancel;
        break;
      }
      case "queueSend":
        if (!ownerFocused) session.openDraft();
        if (!sendHandler?.() && state.phase === "recording") void session.stop(ownerKey);
        break;
      case "stop":
        if (!ownerFocused) session.openDraft();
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
  return () => {
    subscription.remove();
    cancelStart?.();
    disposeProjects();
  };
}

export function useVoiceThreadIntentComposer(composer: {
  readonly ownerKey: string;
  readonly disabled: boolean;
  readonly hasRecordingHandler: boolean;
  readonly hasText: boolean;
  readonly startRecording: () => void;
  readonly queueSend: () => boolean;
}) {
  const route = useRoute();
  const routeDraftRequestId = (route.params as { draft?: { requestId?: string } } | undefined)
    ?.draft?.requestId;
  const boundDraftKey = useAtomValue(
    newTaskFlowStateAtom(newTaskFlowKey(route) ?? INACTIVE_FLOW_KEY),
  ).draftKey;
  const draftRequestId = boundDraftKey === composer.ownerKey ? routeDraftRequestId : undefined;
  const appActive = useAppActive();
  const voiceGrantLoaded = useAtomValue(voiceGrantLoadedAtom);
  const { ownerKey, queueSend } = composer;
  const autoRecord = useAtomValue(autoRecordAtom);
  const { session } = useAtomValue(voiceInputAtom);
  const isTranscriberAvailable = useAtomValue(voiceInputAvailableAtom);
  const ownerFocused = useSyncExternalStore(session.subscribe, () =>
    session.getSnapshot().focusedOwners.has(ownerKey),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expose the current draft's send handler to the native intent between React commits
  useLayoutEffect(() => {
    if (Platform.OS !== "ios") return;
    sendHandlers.set(ownerKey, queueSend);
    return () => {
      if (sendHandlers.get(ownerKey) === queueSend) sendHandlers.delete(ownerKey);
    };
  }, [ownerKey, queueSend]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a draft that loses focus must not start recording on return
  useEffect(() => {
    if (ownerFocused) return () => cancelAutoRecord(draftRequestId);
  }, [ownerFocused, draftRequestId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- start voice recording once the armed draft and its audio destination are ready
  useEffect(() => {
    if (autoRecord.kind !== "armed" || autoRecord.requestId !== draftRequestId) return;
    if (composer.hasText || Date.now() >= autoRecord.expiresAt) {
      clearAutoRecord();
      return;
    }
    if (
      appActive &&
      ownerFocused &&
      !composer.disabled &&
      voiceGrantLoaded &&
      (composer.hasRecordingHandler || isTranscriberAvailable)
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
    voiceGrantLoaded,
  ]);

  return () => cancelAutoRecord(draftRequestId);
}
