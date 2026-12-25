import { type ComposerThreadTarget, useComposerDraftStore } from "../composerDraftStore";

export function joinTaskWorld(target: ComposerThreadTarget, worktreePath: string | null): void {
  const store = useComposerDraftStore.getState();
  store.setDraftThreadContext(target, {
    worktreePath,
    branch: null,
    envMode: "local",
    environmentSelection: store.getDraftThread(target)?.environmentSelection ?? "auto",
  });
}
