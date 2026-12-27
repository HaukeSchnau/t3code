import type { WorldFiling } from "@t3tools/client-runtime/state/worlds";
import { needsYouDeckThreads } from "@t3tools/client-runtime/state/needs-you-triage";
import { buildThreadListItems } from "@t3tools/client-runtime/state/thread-list";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";

import type { ResolvedHomeListOptions } from "../home/home-list-options";
import { buildHomeProjectScopes, resolveHomeProjectFilterScope } from "../home/homeThreadList";

const NO_FILTER = { selectedEnvironmentId: null, selectedProjectKey: null };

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
  readonly now: string;
  readonly worldFiling?: WorldFiling;
  /** Deals every thread that needs the user, whatever the list's filters hide. */
  readonly all?: boolean;
  /** A thread opened from its ask line, dealt while it needs the user, also snoozed or filtered. */
  readonly include?: { readonly environmentId: string; readonly threadId: string };
}) {
  const { threads, projects, now } = input;
  const options = input.all === true ? { ...input.options, ...NO_FILTER } : input.options;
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
  const layout = buildThreadListItems({
    threads,
    environmentId: options.selectedEnvironmentId,
    projectRefs: projectScope?.projectRefs ?? null,
    searchQuery: "",
    now,
    needsYouSection: true,
    // Dealt last, also while the list keeps them folded.
    olderShelfExpanded: true,
  });
  const listed = new Set(
    layout.items
      .slice(0, layout.needsYouCount + layout.listedOlderCount)
      .map((item) => item.thread),
  );
  const included = (thread: EnvironmentThreadShell) =>
    thread.environmentId === input.include?.environmentId && thread.id === input.include.threadId;
  return needsYouDeckThreads(threads, {
    now,
    isListed: (thread) => listed.has(thread) || included(thread),
    honorsSnooze: (thread) => !included(thread),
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
