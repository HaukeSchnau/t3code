import { graphemePrefix } from "@t3tools/shared/graphemes";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { part, plural, T, useGT, Var } from "gt-react";
import { PlusIcon, SearchIcon, FolderGit2Icon, ServerIcon, SettingsIcon } from "lucide-react";
import { openCommandPalette } from "../../commandPaletteBus";
import { Button } from "../ui/button";
import { PullRequestListGhost } from "./PullRequestGhosts";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { PageEmptyState, PageEmptyTile, PageEmptyTiles } from "../PageEmptyState";
import { PullRequestGlyph } from "./pullRequestIcons";
/**
 *
 * A list narrowed to nothing (search, filters) wears the design's small notice: one glyph, a
 * title, a sentence and the buttons that change the answer. A list with nothing to narrow (no
 * projects, signed out, nothing open) wears the app's page empty state instead: the list's own
 * ghost, a title, a sentence and hint tiles saying how rows get here.
 *
 */
import { Link } from "@tanstack/react-router";
import type { ElementType, ReactNode } from "react";

function shortQuery(query: string): string {
  return query.length <= 48 ? query : `${graphemePrefix(query, 48).trimEnd()}…`;
}

/** The list's one notice shape, shared with the page's unavailable and sign-in states. */
export function PullRequestListNotice({
  icon: Icon,
  title,
  description,
  children,
}: {
  icon: ElementType<{ className?: string; "aria-hidden"?: boolean }>;
  title: ReactNode;
  description: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Empty size="compact">
      <Icon aria-hidden className="size-5.5 text-dim-foreground" />
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {children ? <div className="flex flex-wrap justify-center gap-2">{children}</div> : null}
    </Empty>
  );
}

/** The page empty state with the list's own rows as its ghost. */
function PullRequestPageEmpty({
  title,
  description,
  actions,
  children,
}: {
  title: ReactNode;
  description: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <PageEmptyState
      fill
      ghost={<PullRequestListGhost idle rows={3} />}
      title={title}
      description={description}
    >
      {actions ? <div className="-mt-3 flex flex-wrap justify-center gap-2">{actions}</div> : null}
      <PageEmptyTiles narrow>{children}</PageEmptyTiles>
    </PageEmptyState>
  );
}

function CheckAgainButton({
  refreshing,
  onRefresh,
}: {
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const gt = useGT();
  return (
    <Button size="sm" variant="ghost" disabled={refreshing} onClick={onRefresh}>
      <RefreshIcon size="sm" refreshing={refreshing} />
      {refreshing ? gt`Checking...` : gt`Check again`}
    </Button>
  );
}

export function PullRequestListEmptyState({
  query,
  filtered,
  filterSummary,
  searching,
  listErrors,
  hasProjects,
  signIn,
  canLoadMore,
  loadingMore,
  refreshing,
  onClearQuery,
  onClearFilters,
  onShowAll,
  onLoadMore,
  onRefresh,
}: {
  query: string;
  filtered: boolean;
  /** The active filters as one sentence, said where the list would be. */
  filterSummary: string | null;
  searching: boolean;
  listErrors: ReadonlyArray<{ readonly message: string }>;
  hasProjects: boolean;
  /**
   * Every host the projects live on is signed out or missing its CLI, so the empty list is not
   * an answer. Carries the host's own name and the server's words for the fix.
   */
  signIn: {
    hostLabel: string;
    changeRequestPlural: string;
    detail: string | null;
    Icon: ElementType;
  } | null;
  canLoadMore: boolean;
  loadingMore: boolean;
  refreshing: boolean;
  onClearQuery: () => void;
  /** Puts every filter back to its default: open, all involvement, nothing narrowed. */
  onClearFilters: () => void;
  /** Widens the state filter from open to every pull request. */
  onShowAll: () => void;
  onLoadMore: () => void;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const shownQuery = shortQuery(query);
  const loadMoreButton = canLoadMore ? (
    <Button size="sm" variant="secondary" disabled={loadingMore} onClick={onLoadMore}>
      {loadingMore ? gt`Loading...` : gt`Load more pull requests`}
    </Button>
  ) : null;
  if (!hasProjects) {
    return (
      <PullRequestPageEmpty
        title={<T>No projects in this workspace</T>}
        description={<T>Add a project, and the pull requests from its repository appear here.</T>}
        actions={
          <Button
            size="sm"
            variant="secondary"
            onClick={() => openCommandPalette({ open: "add-project" })}
          >
            <PlusIcon className="size-3.5" />
            <T>Add project</T>
          </Button>
        }
      >
        <PageEmptyTile
          icon={<FolderGit2Icon />}
          title={<T>From its remote</T>}
          description={<T>Read from each project's GitHub or GitLab repository.</T>}
        />
        <PageEmptyTile
          icon={<ServerIcon />}
          title={<T context="where the host sign-in lives">On this server</T>}
          description={<T>Uses the host's sign-in where T3 Code runs.</T>}
        />
      </PullRequestPageEmpty>
    );
  }

  // Ahead of the filters too: nothing they narrow was read.
  if (signIn) {
    return (
      <PullRequestPageEmpty
        title={gt`Sign in to ${{ host: signIn.hostLabel }}`}
        description={
          signIn.detail ??
          gt`Sign in to ${{ host: signIn.hostLabel }} on this server to see ${{ changeRequests: signIn.changeRequestPlural }}.`
        }
        actions={<CheckAgainButton refreshing={refreshing} onRefresh={onRefresh} />}
      >
        <PageEmptyTile
          icon={<ServerIcon />}
          title={<T context="where the host sign-in lives">On this server</T>}
          description={<T>Sign in where T3 Code runs, not in this browser.</T>}
        />
        <PageEmptyTile
          icon={<SettingsIcon />}
          title={<T>Source control</T>}
          description={<T>Each host's sign-in, in settings.</T>}
        >
          <Button
            size="xs"
            variant="ghost"
            className="-ml-2 mt-1"
            render={<Link to="/settings/source-control" />}
          >
            <T>Open settings</T>
          </Button>
        </PageEmptyTile>
      </PullRequestPageEmpty>
    );
  }

  if (searching) {
    return (
      <PullRequestListGhost
        rows={5}
        caption={gt`Searching every host for “${{ query: shownQuery }}”`}
      />
    );
  }

  const listError = listErrors[0];
  const otherErrorCount = listErrors.length - 1;
  const errorDetail =
    listError === undefined || otherErrorCount === 0
      ? listError?.message
      : gt`${{ error: listError.message }} ${plural(
          { count: otherErrorCount },
          {
            one: part`${{ count: otherErrorCount }} more project could not be searched.`,
            other: part`${{ count: otherErrorCount }} more projects could not be searched.`,
          },
        )}`;

  if (query.length > 0) {
    return (
      <PullRequestListNotice
        icon={SearchIcon}
        title={
          listError ? (
            <T>
              Could not finish searching for “<Var>{shownQuery}</Var>”
            </T>
          ) : (
            <T>
              Nothing matches “<Var>{shownQuery}</Var>”
            </T>
          )
        }
        description={
          listError ? (
            errorDetail
          ) : canLoadMore ? (
            <T>
              Nothing loaded so far matches it. Load more pull requests to search older ones, or try
              fewer words.
            </T>
          ) : (
            <T>
              The hosts were searched for it. Try fewer words, or search by number, author or
              branch.
            </T>
          )
        }
      >
        {loadMoreButton}
        <Button size="sm" variant="secondary" onClick={onClearQuery}>
          <T>Clear search</T>
        </Button>
        <CheckAgainButton refreshing={refreshing} onRefresh={onRefresh} />
      </PullRequestListNotice>
    );
  }

  if (listError) {
    return (
      <PullRequestListNotice
        icon={PullRequestGlyph.closed}
        title={<T>Could not load pull requests</T>}
        description={errorDetail}
      >
        {loadMoreButton}
        <CheckAgainButton refreshing={refreshing} onRefresh={onRefresh} />
      </PullRequestListNotice>
    );
  }

  if (filtered) {
    return (
      <PullRequestListNotice
        icon={PullRequestGlyph.closed}
        title={<T>No pull requests match</T>}
        description={filterSummary ?? <T>Widen the filters to see more.</T>}
      >
        <Button size="sm" variant="secondary" onClick={onClearFilters}>
          <T>Clear filters</T>
        </Button>
        {/* The filters were only applied to the pages read so far. */}
        {loadMoreButton}
      </PullRequestListNotice>
    );
  }

  return (
    <PullRequestPageEmpty
      title={<T>No open pull requests</T>}
      description={<T>Open pull requests from every project in this workspace appear here.</T>}
      actions={
        <>
          {loadMoreButton}
          <CheckAgainButton refreshing={refreshing} onRefresh={onRefresh} />
        </>
      }
    >
      <PageEmptyTile
        icon={<PullRequestGlyph.pullRequest />}
        title={<T>From a thread</T>}
        description={<T>Create PR in a thread's git menu, and it lands here.</T>}
      />
      <PageEmptyTile
        icon={<PullRequestGlyph.merged />}
        title={<T>Closed and merged</T>}
        description={<T>Every pull request, not only open ones.</T>}
      >
        <Button size="xs" variant="ghost" className="-ml-2 mt-1" onClick={onShowAll}>
          <T>Show all</T>
        </Button>
      </PageEmptyTile>
    </PullRequestPageEmpty>
  );
}
