import { useAtomValue } from "@effect/atom-react";
import { newThreadWorlds, nextNewThreadWorld } from "@t3tools/client-runtime/state/worlds";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { appAtomRegistry } from "./atom-registry";
import { useProjects } from "./entities";
import { readNewThreadProject } from "./new-thread-project";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { environmentProjects } from "./projects";
import { environmentThreadShells } from "./threads";

export function useNewThreadWorlds(preferredEnvironmentId: EnvironmentId | null) {
  const projects = useProjects();
  const connectedEnvironmentIds = useAtomValue(connectedEnvironmentIdsAtom);
  return newThreadWorlds({
    projects,
    preferredEnvironmentId,
    connectedEnvironmentIds: new Set(connectedEnvironmentIds),
  });
}

export function readNewThreadWorlds(preferredEnvironmentId: EnvironmentId | null) {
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

export function readNextWorldProject(project: EnvironmentProject): EnvironmentProject | null {
  const next = nextNewThreadWorld({
    ...readNewThreadWorlds(project.environmentId),
    currentWorld: project.world,
  });
  return next ? readNewThreadProject(next.project) : null;
}
