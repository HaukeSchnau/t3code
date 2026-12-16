/**
 * Fork: server-managed workspaces in the new-task flow (patches/workspaces.md).
 * jj projects get jj workspaces without a base branch. Git projects and folders without a
 * repository keep upstream's worktree flow.
 */
import { workspaceLabel } from "@t3tools/client-runtime/state/workspaces";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export function managedWorkspaceDisplayLabel(
  input: {
    readonly workspaceMode: "local" | "worktree";
    readonly worktreePath: string | null;
  },
  resolve: MessageResolver = mSource,
): string {
  if (input.workspaceMode === "worktree") return resolve(msg("New workspace"));
  return input.worktreePath === null
    ? resolve(msg("Project checkout"))
    : workspaceLabel(input.worktreePath);
}
