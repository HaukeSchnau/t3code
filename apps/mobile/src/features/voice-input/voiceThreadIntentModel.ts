import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";

import { scopedProjectKey } from "../../lib/scopedEntities";

export type VoiceThreadIntentRequest = {
  readonly id: string;
  readonly environmentId?: string;
  readonly projectId?: string;
};

export type PendingVoiceAutoRecord =
  | { readonly kind: "idle" }
  | { readonly kind: "armed"; readonly requestId: string; readonly expiresAt: number };

export type VoiceSecondPressAction =
  | { readonly kind: "queueSend" }
  | { readonly kind: "openAndQueueSend" }
  | { readonly kind: "stop" }
  | { readonly kind: "openAndStop" }
  | { readonly kind: "cancel" }
  | { readonly kind: "startNewThread" }
  | { readonly kind: "noop" };

type ProjectList = {
  readonly projects: readonly EnvironmentProject[];
  readonly threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "projectId" | "updatedAt"
  >[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "scratchWorkspaceRoot">>;
};

function eligibleProjects({ projects, serverConfigs }: ProjectList) {
  return projects.filter(
    (project) =>
      project.archivedAt == null &&
      !isScratchProject(project, serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot),
  );
}

function projectActivity(threads: ProjectList["threads"]) {
  const latest = new Map<string, string>();
  for (const thread of threads) {
    const key = scopedProjectKey(thread.environmentId, thread.projectId);
    if (thread.updatedAt > (latest.get(key) ?? "")) latest.set(key, thread.updatedAt);
  }
  return (project: EnvironmentProject) =>
    latest.get(scopedProjectKey(project.environmentId, project.id)) ?? "";
}

export function resolveVoiceThreadProject(
  input: ProjectList & {
    readonly request: VoiceThreadIntentRequest;
    readonly lastThreadProject:
      | { readonly environmentId: string; readonly projectId: string }
      | undefined;
  },
) {
  const { request, lastThreadProject } = input;
  if (request.environmentId && request.projectId) {
    const matches = input.projects.filter(
      (project) =>
        project.environmentId === request.environmentId && project.id === request.projectId,
    );
    const requested = matches.find((project) => project.archivedAt == null) ?? matches[0];
    if (requested) return requested;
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
  input: ProjectList & {
    readonly environmentLabel: (id: EnvironmentId) => string;
  },
) {
  const activity = projectActivity(input.threads);
  return {
    projects: eligibleProjects(input)
      .sort((a, b) => activity(b).localeCompare(activity(a)) || a.title.localeCompare(b.title))
      .map((project) => ({
        environmentId: project.environmentId,
        projectId: project.id,
        title: project.title,
        environmentLabel: input.environmentLabel(project.environmentId),
      })),
  };
}

export function resolveVoiceIntentPressAction(input: {
  readonly phase: VoiceInputPhase;
  readonly ownerKey: string | null;
  readonly ownerFocused: boolean;
  readonly sendPending?: boolean;
  readonly composer:
    | {
        readonly ownerKey: string;
        readonly canSendAfterDictation: boolean;
        readonly sendPending: boolean;
      }
    | undefined;
}): VoiceSecondPressAction {
  const { phase, ownerKey, ownerFocused, composer } = input;
  switch (phase) {
    case "idle":
    case "error":
      return { kind: "startNewThread" };
    case "preparing":
      return { kind: "cancel" };
    case "recording":
    case "transcribing":
    case "post-processing":
      if (input.sendPending || (composer?.ownerKey === ownerKey && composer.sendPending)) {
        return { kind: "noop" };
      }
      if (composer && composer.ownerKey === ownerKey && composer.canSendAfterDictation) {
        return ownerFocused ? { kind: "queueSend" } : { kind: "openAndQueueSend" };
      }
      if (phase !== "recording") return { kind: "noop" };
      return ownerFocused ? { kind: "stop" } : { kind: "openAndStop" };
  }
}

export function canAutoStartVoiceRecording(input: {
  readonly appActive: boolean;
  readonly ownerFocused: boolean;
  readonly disabled: boolean;
  readonly preferencesLoaded: boolean;
  readonly voiceGrantLoaded: boolean;
  readonly hasRecordingHandler: boolean;
  readonly isTranscriberAvailable: boolean;
}): boolean {
  return (
    input.appActive &&
    input.ownerFocused &&
    !input.disabled &&
    input.preferencesLoaded &&
    input.voiceGrantLoaded &&
    (input.hasRecordingHandler || input.isTranscriberAvailable)
  );
}
