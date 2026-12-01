/**
 * Server-managed workspaces in the composer (patches/workspaces.md).
 * jj projects get jj workspaces without a base branch. Git projects and folders without a
 * repository keep upstream's worktree flow.
 */
import { useAtomValue } from "@effect/atom-react";
import { managedWorkspacesForProject } from "@t3tools/client-runtime/state/workspaces";
import type { EnvironmentId, ManagedWorkspacesCapability, VcsDriverKind } from "@t3tools/contracts";

import { serverEnvironment } from "../state/server";

export function useManagedWorkspaces(
  environmentId: EnvironmentId | null,
  projectRoot: string | null | undefined,
  vcsKind: VcsDriverKind | undefined,
  world?: string | null,
): ManagedWorkspacesCapability | null {
  return managedWorkspacesForProject({
    config: useAtomValue(serverEnvironment.configValueAtom(environmentId)),
    projectRoot,
    vcsKind,
    world,
  });
}

/** The bootstrap field for a new managed workspace, or undefined for upstream's worktree flow. */
export function managedWorkspaceBootstrap(input: {
  readonly capability: ManagedWorkspacesCapability | null;
  readonly baseBranch: string | null;
  readonly startFromOrigin: boolean;
}) {
  if (input.capability === null) return undefined;
  return {
    ...(input.baseBranch === null ? {} : { baseRef: input.baseBranch }),
    ...(input.startFromOrigin ? { startFromOrigin: true } : {}),
  };
}
