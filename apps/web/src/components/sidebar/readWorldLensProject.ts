import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { getClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { readProjects } from "../../state/entities";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { worldLensNewThreadProjectRef } from "./SidebarWorlds.logic";

/** Reads every machine's projects: a world's New thread ignores the sidebar's environment filter. */
export function readWorldLensNewThreadProjectRef(
  lensKey: string | null,
  resolve: MessageResolver,
): ScopedProjectRef | null | undefined {
  if (lensKey === null) return undefined;
  const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  return worldLensNewThreadProjectRef({
    lensKey,
    groups: buildSidebarProjectSnapshots(
      {
        projects: readProjects(),
        groupScratchProjects: true,
        settings: selectProjectGroupingSettings(getClientSettings()),
        primaryEnvironmentId,
        resolveEnvironmentLabel: () => null,
      },
      resolve,
    ),
    primaryEnvironmentId,
  });
}
