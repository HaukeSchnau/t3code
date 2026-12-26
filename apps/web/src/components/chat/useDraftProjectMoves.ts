import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { beginDraftMove, moveOpenDraftToProject } from "~/lib/moveDraftToProject";
import { useProject } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";

const draftTargetKey = (draftId: DraftId) => {
  const session = useComposerDraftStore.getState().getDraftSession(draftId);
  return session
    ? `${session.environmentId}:${session.projectId}:${session.logicalProjectKey}`
    : null;
};

export function useDraftProjectMoves(
  draftId: DraftId | null,
  activeProjectRef: ScopedProjectRef | null,
) {
  const openNewThread = useNewThreadHandler();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const activeProject = useProject(activeProjectRef);
  const { openScratchProject, scratchEnvironmentId, scratchWorkspaceRootFor } = useScratchProject();
  const scratchTargetEnvironmentId = scratchEnvironmentId(
    activeProjectRef?.environmentId ?? primaryEnvironmentId,
  );
  const isScratchDraft =
    activeProject !== null &&
    isScratchProject(activeProject, scratchWorkspaceRootFor(activeProject.environmentId));

  const selectProject = async (project: EnvironmentProject) => {
    if (draftId) await moveOpenDraftToProject(draftId, project, openNewThread);
  };
  const startScratch = async (): Promise<boolean> => {
    if (!draftId || scratchTargetEnvironmentId === null || isScratchDraft) return false;
    const isLatestMove = beginDraftMove();
    const requestedTarget = draftTargetKey(draftId);
    const project = await openScratchProject(scratchTargetEnvironmentId);
    if (!project || !isLatestMove() || draftTargetKey(draftId) !== requestedTarget) return false;
    await selectProject(project);
    return true;
  };
  return {
    activeProject,
    isScratchDraft,
    offersScratch: scratchTargetEnvironmentId !== null,
    selectProject,
    startScratch,
  };
}
