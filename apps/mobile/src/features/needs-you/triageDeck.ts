import type { WorldFiling } from "@t3tools/client-runtime/state/worlds";
import { needsYouDeckThreads } from "@t3tools/client-runtime/state/needs-you-triage";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";

import type { ResolvedHomeListOptions } from "../home/home-list-options";
import { buildHomeProjectScopes, resolveHomeProjectFilterScope } from "../home/homeThreadList";
import { buildThreadListV2Items } from "../threads/threadListV2";

/**
 * The thread list's Needs you section under the list's environment and project filters, taken
 * from the list's own layout. The list hides the section while it searches, so no search applies.
 */
export function triageDeckThreads(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly options: Pick<
    ResolvedHomeListOptions,
    "selectedEnvironmentId" | "selectedProjectKey" | "projectGroupingMode"
  >;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly now: string;
  readonly worldFiling?: WorldFiling;
  /** A thread opened from its ask line, dealt while it needs the user, also snoozed or filtered. */
  readonly include?: { readonly environmentId: string; readonly threadId: string };
}) {
  const { threads, projects, options, snoozeEnvironmentIds, now } = input;
  const projectScope = resolveHomeProjectFilterScope(
    buildHomeProjectScopes({
      projects,
      environmentId: options.selectedEnvironmentId,
      projectGroupingMode: options.projectGroupingMode,
    }),
    projects,
    options,
    input.worldFiling,
  );
  const layout = buildThreadListV2Items({
    threads,
    environmentId: options.selectedEnvironmentId,
    projectRefs: projectScope?.projectRefs ?? null,
    searchQuery: "",
    settlementEnvironmentIds: input.settlementEnvironmentIds,
    snoozeEnvironmentIds,
    now,
  });
  const listed = new Set(layout.items.slice(0, layout.needsYouCount).map((item) => item.thread));
  const included = (thread: EnvironmentThreadShell) =>
    thread.environmentId === input.include?.environmentId && thread.id === input.include.threadId;
  return needsYouDeckThreads(threads, {
    now,
    isListed: (thread) => listed.has(thread) || included(thread),
    honorsSnooze: (thread) => !included(thread) && snoozeEnvironmentIds.has(thread.environmentId),
  });
}

/** A card's page: the version picked (undefined follows the newest) and each version's height. */
export interface TriagePageView {
  readonly renderId: string | null;
  readonly selected: number | undefined;
  readonly heights: ReadonlyMap<string, number>;
}

/** The view for the card's page now. Another page starts at its newest version, unmeasured. */
export function triagePageView(view: TriagePageView, renderId: string | null): TriagePageView {
  return view.renderId === renderId ? view : { renderId, selected: undefined, heights: new Map() };
}
