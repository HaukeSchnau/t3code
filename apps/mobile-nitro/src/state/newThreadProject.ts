import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  buildHomeProjectScopes,
  resolveHomeProjectFilterScope,
  selectOpenProjectScopeMember,
} from "@t3tools/client-runtime/state/home-project-scopes";
import {
  lastNewThreadWorld,
  newThreadWorlds,
  nextNewThreadWorld,
} from "@t3tools/client-runtime/state/worlds";
import { environmentCatalog } from "./environments.ts";
import { readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentOperateScopesAtom,
  environmentServerConfigsAtom,
  workspaceConnections,
} from "./threadList.ts";
import { environmentProjects, environmentThreadShells } from "./threads.ts";

/** Where a new thread opens when the user named `project` but not a machine. */
export function readNewThreadProject(project: EnvironmentProject): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  const operateScopes = appAtomRegistry.get(environmentOperateScopesAtom);
  return resolveNewThreadProject({
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: {
      sidebarProjectGroupingMode: readPreferences().projectGroupingMode,
      sidebarProjectGroupingOverrides: {},
    },
    hasReadyProvider: ({ environmentId, id }) =>
      projectHasReadyProvider(
        connectedIds.includes(environmentId) &&
          operateScopes.get(environmentId)?.canOperate === true,
        configs.get(environmentId),
        id,
      ),
  });
}

/**
 * The project a draft without one opens on, from its environment's `projects`: the one with the
 * latest thread, else the first listed. Without `useLastProject`, only a sole project.
 */
export function newChatFallbackProject(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly useLastProject: boolean;
}): EnvironmentProject | null {
  const { environmentId, projects, threads, useLastProject } = input;
  if (environmentId === null) return null;
  if (!useLastProject) return projects.length === 1 ? (projects[0] ?? null) : null;
  const latest = threads
    .filter((thread) => thread.environmentId === environmentId && thread.archivedAt === null)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  return projects.find((project) => project.id === latest?.projectId) ?? projects[0] ?? null;
}

interface NewChatSeed {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: EnvironmentProject["id"] | null;
}

/** `seed`, moved to another machine when the project the draft would open on has no provider. */
export function readNewChatSeed(seed: NewChatSeed): NewChatSeed {
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  const environmentId =
    seed.environmentId ??
    [...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.keys()].find((id) =>
      connectedIds.includes(id),
    ) ??
    null;
  const scratchRoot =
    environmentId === null
      ? undefined
      : appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.scratchWorkspaceRoot;
  const project =
    projects.find(
      (entry) => entry.environmentId === seed.environmentId && entry.id === seed.projectId,
    ) ??
    newChatFallbackProject({
      environmentId,
      projects: projects.filter(
        (entry) => entry.environmentId === environmentId && !isScratchProject(entry, scratchRoot),
      ),
      threads: appAtomRegistry.get(environmentThreadShells.navigationThreadShellsAtom),
      useLastProject: readPreferences().useLastProjectForNewThreads,
    });
  if (project === null) return seed;
  const target = readNewThreadProject(project);
  return target === project ? seed : { environmentId: target.environmentId, projectId: target.id };
}

function readNewThreadWorlds(preferredEnvironmentId: EnvironmentId | null) {
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  return {
    projects,
    threads: appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
    worlds: newThreadWorlds({
      projects,
      preferredEnvironmentId,
      connectedEnvironmentIds: new Set(appAtomRegistry.get(connectedEnvironmentIdsAtom)),
    }),
  };
}

export function readNewChatWorldSeed(): EnvironmentProject | null {
  const worlds = readNewThreadWorlds(null);
  const last = lastNewThreadWorld(worlds);
  if (last === undefined) return null;
  const { lastThreadProject, projectGroupingMode, threadListFilters } = readPreferences();
  const environmentId =
    appAtomRegistry
      .get(workspaceConnections.environmentsAtom)
      .find((entry) => entry.isEnabled && entry.environmentId === threadListFilters.environmentId)
      ?.environmentId ?? null;
  const filtered = resolveHomeProjectFilterScope(
    buildHomeProjectScopes({ projects: worlds.projects, environmentId, projectGroupingMode }),
    worlds.projects,
    { selectedProjectKey: threadListFilters.projectKey, projectGroupingMode },
  );
  const connectedIds = new Set(appAtomRegistry.get(connectedEnvironmentIdsAtom));
  const remembered = [...connectedIds].some((id) => id === lastThreadProject?.environmentId);
  const project =
    filtered &&
    selectOpenProjectScopeMember(
      filtered,
      environmentId,
      connectedIds,
      remembered ? (lastThreadProject ?? undefined) : undefined,
    );
  return readNewThreadProject(project ?? last.project);
}

export function readNextWorldProject(draft: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
}): EnvironmentProject | null {
  const worlds = readNewThreadWorlds(draft.environmentId);
  const current = worlds.projects.find(
    (entry) => entry.environmentId === draft.environmentId && entry.id === draft.projectId,
  );
  const next = nextNewThreadWorld({ ...worlds, currentWorld: current?.world });
  return next ? readNewThreadProject(next.project) : null;
}
