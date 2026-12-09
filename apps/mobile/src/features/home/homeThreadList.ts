import * as HomeProjectScopes from "@t3tools/client-runtime/state/home-project-scopes";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  type WorldFiling,
  worldOfScopeKey,
  worldScopeKey,
} from "@t3tools/client-runtime/state/worlds";
import type { EnvironmentId, SidebarProjectGroupingMode } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export {
  findHomeProjectScope,
  homeProjectIconFallbacksByKey,
  sortHomeProjectScopes,
  type HomeProjectScope,
  type HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";

type HomeProjectScope = HomeProjectScopes.HomeProjectScope;

export function buildHomeProjectScopes(
  input: {
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly environmentId: EnvironmentId | null;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<HomeProjectScope> {
  return HomeProjectScopes.buildHomeProjectScopes(input, resolve);
}

/** The scope the thread list's project filter shows; an archived or unknown key shows all projects. */
export function resolveHomeProjectFilterScope(
  scopes: ReadonlyArray<HomeProjectScope>,
  projects: ReadonlyArray<EnvironmentProject>,
  options: {
    readonly selectedProjectKey: string | null;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
  filing?: WorldFiling,
  resolve: MessageResolver = m,
): HomeProjectScope | null {
  if (filing !== undefined && options.selectedProjectKey !== null) {
    if (worldOfScopeKey(options.selectedProjectKey) !== undefined) {
      return (
        buildHomeWorldScopes(scopes, filing, resolve).find(
          (scope) => scope.key === options.selectedProjectKey,
        ) ?? null
      );
    }
  }
  return HomeProjectScopes.resolveHomeProjectFilterScope(scopes, projects, options);
}

/**
 * A filter scope per world, and one for threads in no world, each merging the project scopes
 * filed there (patches/worlds.md), so the list's project filter can stand for a whole world.
 */
export function buildHomeWorldScopes(
  scopes: ReadonlyArray<HomeProjectScope>,
  filing: WorldFiling,
  resolve: MessageResolver = m,
): ReadonlyArray<HomeProjectScope> {
  if (filing.worlds.length === 0) return [];
  // Each ref by its own filing: a repository's clones can sit in different worlds.
  const worldOf = (environmentId: string, projectId: string) =>
    filing.worldByProjectKey.get(`${environmentId}:${projectId}`) ?? null;
  const live = scopes.filter((scope) => !scope.archived);
  const buckets: ReadonlyArray<{ readonly id: string | null; readonly title: string }> = [
    ...filing.worlds,
    { id: null, title: resolve(msg("Outside worlds")) },
  ];
  return buckets.flatMap(({ id, title }) => {
    const members = live.filter((scope) =>
      scope.projectRefs.some((ref) => worldOf(ref.environmentId, ref.projectId) === id),
    );
    if (members.length === 0) return [];
    const projectRefs = members.flatMap((scope) =>
      scope.projectRefs.filter((ref) => worldOf(ref.environmentId, ref.projectId) === id),
    );
    const projects = members.flatMap((scope) =>
      scope.projects.filter((project) => worldOf(project.environmentId, project.id) === id),
    );
    return [
      {
        key: worldScopeKey(id),
        title,
        representative:
          projects.find((project) => project.world != null) ??
          projects[0] ??
          members[0]!.representative,
        projects,
        projectRefs,
        pinned: false,
        archived: false,
      },
    ];
  });
}
