import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { scopedProjectKey } from "../../lib/scopedEntities";

export type VoiceThreadIntentRequest = {
  readonly environmentId?: string;
  readonly projectId?: string;
};

export type PendingVoiceAutoRecord =
  | { readonly kind: "idle" }
  | { readonly kind: "armed"; readonly requestId: string; readonly expiresAt: number };

export type VoiceSecondPressAction =
  | { readonly kind: "queueSend" }
  | { readonly kind: "stop" }
  | { readonly kind: "cancel" }
  | { readonly kind: "startNewThread" }
  | { readonly kind: "noop" };

type ProjectCatalogInput = {
  readonly projects: readonly EnvironmentProject[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "scratchWorkspaceRoot">>;
};

export function isPinnedVoiceThreadRequest(request: VoiceThreadIntentRequest): boolean {
  return Boolean(request.environmentId && request.projectId);
}

function eligibleProjects({ projects, serverConfigs }: ProjectCatalogInput) {
  return projects.filter(
    (project) =>
      project.archivedAt == null &&
      !isScratchProject(project, serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot),
  );
}

function projectActivity(
  threads: readonly Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "updatedAt">[],
) {
  const latest = new Map<string, string>();
  for (const thread of threads) {
    const key = scopedProjectKey(thread.environmentId, thread.projectId);
    if (thread.updatedAt > (latest.get(key) ?? "")) latest.set(key, thread.updatedAt);
  }
  return (project: EnvironmentProject) =>
    latest.get(scopedProjectKey(project.environmentId, project.id)) ?? "";
}

export function resolveVoiceThreadProject(
  input: ProjectCatalogInput & {
    readonly threads: readonly Pick<
      EnvironmentThreadShell,
      "environmentId" | "projectId" | "updatedAt"
    >[];
    readonly request: VoiceThreadIntentRequest;
    readonly lastThreadProject:
      | { readonly environmentId: string; readonly projectId: string }
      | undefined;
  },
) {
  const { request, lastThreadProject } = input;
  if (isPinnedVoiceThreadRequest(request)) {
    const matches = input.projects.filter(
      (project) =>
        project.environmentId === request.environmentId && project.id === request.projectId,
    );
    return matches.find((project) => project.archivedAt == null) ?? matches[0] ?? null;
  }
  const projects = eligibleProjects(input);
  const last = projects.find(
    (project) =>
      project.environmentId === lastThreadProject?.environmentId &&
      project.id === lastThreadProject.projectId,
  );
  if (last) return last;
  const activity = projectActivity(input.threads);
  let latest: EnvironmentProject | null = null;
  for (const project of projects) {
    if (!latest || activity(project) > activity(latest)) latest = project;
  }
  return latest;
}

export function buildVoiceIntentProjectsCatalog(
  input: ProjectCatalogInput & {
    readonly environmentLabel: (id: EnvironmentId) => string;
  },
) {
  return {
    projects: eligibleProjects(input)
      .map((project) => ({
        environmentId: project.environmentId,
        projectId: project.id,
        title: project.title,
        environmentLabel: input.environmentLabel(project.environmentId),
      }))
      .sort(
        (a, b) =>
          a.title.localeCompare(b.title) || a.environmentLabel.localeCompare(b.environmentLabel),
      ),
  };
}

export function resolveVoiceIntentPressAction(input: {
  readonly phase: VoiceInputPhase;
  readonly startPending: boolean;
  readonly sendPending: boolean;
  readonly hasSendHandler: boolean;
}): VoiceSecondPressAction {
  switch (input.phase) {
    case "idle":
    case "error":
      return input.startPending ? { kind: "cancel" } : { kind: "startNewThread" };
    case "preparing":
      return { kind: "cancel" };
    case "recording":
    case "transcribing":
    case "post-processing":
      if (input.sendPending) return { kind: "noop" };
      if (input.hasSendHandler) return { kind: "queueSend" };
      return input.phase === "recording" ? { kind: "stop" } : { kind: "noop" };
  }
}

export function createVoiceIntentHandler(deps: {
  readonly getState: () => {
    readonly phase: VoiceInputPhase;
    readonly ownerKey: string | null;
    readonly ownerFocused: boolean;
    readonly sendPending: boolean;
  };
  readonly isAutoRecordArmed: () => boolean;
  readonly clearAutoRecord: () => void;
  readonly getSendHandler: (ownerKey: string) => (() => boolean) | undefined;
  readonly startNewThread: (request: VoiceThreadIntentRequest, onSettled: () => void) => () => void;
  readonly openDraft: () => void;
  readonly stop: (ownerKey: string | null) => void;
  readonly cancel: (ownerKey: string | null) => void;
}) {
  let cancelStart: (() => void) | undefined;
  return {
    handle(request: VoiceThreadIntentRequest) {
      const { phase, ownerKey, ownerFocused, sendPending } = deps.getState();
      const sendHandler = ownerKey === null ? undefined : deps.getSendHandler(ownerKey);
      const action = resolveVoiceIntentPressAction({
        phase,
        startPending: cancelStart !== undefined || deps.isAutoRecordArmed(),
        sendPending,
        hasSendHandler: sendHandler !== undefined,
      });
      cancelStart?.();
      cancelStart = undefined;
      deps.clearAutoRecord();
      switch (action.kind) {
        case "startNewThread": {
          let settled = false;
          let cancel: (() => void) | undefined;
          cancel = deps.startNewThread(request, () => {
            settled = true;
            if (cancelStart === cancel) cancelStart = undefined;
          });
          if (!settled) cancelStart = cancel;
          break;
        }
        case "queueSend":
          if (!ownerFocused) deps.openDraft();
          if (!sendHandler?.() && phase === "recording") deps.stop(ownerKey);
          break;
        case "stop":
          if (!ownerFocused) deps.openDraft();
          deps.stop(ownerKey);
          break;
        case "cancel":
          deps.cancel(ownerKey);
          break;
        case "noop":
          break;
      }
    },
    dispose() {
      cancelStart?.();
      cancelStart = undefined;
    },
  };
}
