import {
  newThreadWorlds,
  nextNewThreadWorld,
  resolveNewThreadTarget,
  worldOfScopeKey,
} from "@t3tools/client-runtime/state/worlds";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readProjects, readThreadShells, useProjects } from "../state/entities";
import { useConnectedEnvironmentIds } from "../state/environments";
import { environmentSummaries } from "../state/presentation";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readNewThreadProject } from "./newThreadProject";

export function useNewThreadWorlds(preferredEnvironmentId: EnvironmentId | null) {
  const projects = useProjects();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  return newThreadWorlds({
    projects,
    preferredEnvironmentId,
    connectedEnvironmentIds: new Set(connectedEnvironmentIds),
  });
}

function readNewThreadWorlds(preferredEnvironmentId: EnvironmentId | null) {
  const projects = readProjects();
  return {
    projects,
    threads: readThreadShells(),
    worlds: newThreadWorlds({
      projects,
      preferredEnvironmentId,
      connectedEnvironmentIds: new Set(
        appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
      ),
    }),
  };
}

export function readNewThreadTarget(filter: {
  readonly worldLensKey: string | null;
  readonly project: ScopedProjectRef | null;
}): ScopedProjectRef | "pick" | null {
  return resolveNewThreadTarget({
    ...readNewThreadWorlds(appAtomRegistry.get(primaryEnvironmentIdAtom)),
    filteredWorld: filter.worldLensKey === null ? undefined : worldOfScopeKey(filter.worldLensKey),
    filteredProject: filter.project,
  });
}

export function readNextWorldProject(draftId: DraftId): EnvironmentProject | null {
  const { getComposerDraft, getDraftSession } = useComposerDraftStore.getState();
  const session = getDraftSession(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    isTriagePrompt(getComposerDraft(draftId)?.prompt ?? "")
  ) {
    return null;
  }
  const next = nextNewThreadWorld({
    ...readNewThreadWorlds(session.environmentId),
    currentWorld: readProject(scopeProjectRef(session.environmentId, session.projectId))?.world,
  });
  return next ? readNewThreadProject(next.project) : null;
}
