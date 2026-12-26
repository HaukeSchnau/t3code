import {
  type RepositoryIdentity,
  type ScopedProjectRef,
  repositoryGroupingKeyOf,
} from "@t3tools/contracts/environment";
import {
  type ThreadWorldRepo,
  type WorldHomeChange,
  type WorldRefusal,
  type WorldThreadRepo,
  type WorldThreadStatus,
  type WorldThreadUsage,
  worldRepositoryNamespace,
} from "@t3tools/contracts/world";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { isPickableProjectMember } from "./projectGrouping.ts";

/** What a repo holds that no remote has, or null when every remote has it. */
export function worldRepoWork(repo: WorldThreadRepo, resolve: M = mSource): string | null {
  const parts = [
    repo.dirty > 0
      ? resolve(
          msg`${plural({ count: repo.dirty }, { one: part`${{ count: repo.dirty }} changed file`, other: part`${{ count: repo.dirty }} changed files` })}`,
        )
      : null,
    repo.commits > 0
      ? resolve(
          msg`${plural({ count: repo.commits }, { one: part`${{ count: repo.commits }} unpushed commit`, other: part`${{ count: repo.commits }} unpushed commits` })}`,
        )
      : null,
    ...repo.branches.map((branch) =>
      resolve(
        msg`${plural({ count: branch.commits }, { one: part`${{ branch: branch.name }}: ${{ count: branch.commits }} commit unpushed`, other: part`${{ branch: branch.name }}: ${{ count: branch.commits }} commits unpushed` })}`,
      ),
    ),
    repo.error === undefined ? null : resolve(msg`unreadable: ${{ error: repo.error }}`),
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

const lastSegment = (path: string) =>
  path
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .at(-1);

/** The repo's last path segment, which is how people name it; the world's root goes by its repo. */
export function worldRepoName(
  repo: Pick<WorldThreadRepo | ThreadWorldRepo, "dir" | "repo">,
): string {
  return lastSegment(repo.dir) ?? lastSegment(repo.repo) ?? repo.repo;
}

export function worldRefusalLabel(refusal: WorldRefusal, resolve: M = mSource): string {
  return resolve(
    msg`${{ tool: refusal.tool }} in ${{ repo: refusal.repo.split("/").at(-1) ?? refusal.repo }}: ${{ reason: refusal.reason }}`,
  );
}

const SAFE_SHELL_ARG = /^[A-Za-z0-9._/@:+][A-Za-z0-9._/@:+-]*$/;

/** Shell command to enter a Collaborative Task World on its host (accepts path or slug). */
export const worldEnterCommand = (target: string): string => {
  const quoted = SAFE_SHELL_ARG.test(target) ? target : `'${target.replaceAll("'", "'\\''")}'`;
  return `world enter ${quoted}`;
};

/** Concise label for active worker jj worktrees inside a Task World repo. */
export function worldRepoWorktreesLabel(
  worktrees: ReadonlyArray<string> | undefined,
  resolve: M = mSource,
): string | null {
  if (worktrees === undefined || worktrees.length === 0) return null;
  return resolve(
    msg`${plural({ count: worktrees.length }, { one: part`${{ count: worktrees.length }} worktree`, other: part`${{ count: worktrees.length }} worktrees` })}`,
  );
}

/** One line for the world: checkouts, collaborating threads, and unpushed work. */
export function worldSummary(status: WorldThreadStatus, resolve: M = mSource): string {
  if (!status.available) {
    return (
      status.message ??
      (status.slug !== undefined
        ? resolve(msg("Task World status is unavailable"))
        : resolve(msg("The worldfs daemon is not answering")))
    );
  }
  const checkedOut = status.repos.filter((repo) => repo.checkedOut).length;
  const withWork = status.repos.filter((repo) => worldRepoWork(repo) !== null).length;
  const threadCount = status.threads?.length ?? 0;
  return [
    checkedOut === 0
      ? resolve(msg("Nothing checked out"))
      : resolve(
          msg`${plural({ count: checkedOut }, { one: part`${{ count: checkedOut }} repo checked out`, other: part`${{ count: checkedOut }} repos checked out` })}`,
        ),
    threadCount > 1 ? resolve(msg`${{ count: threadCount }} threads`) : null,
    withWork === 0 ? null : resolve(msg`${{ count: withWork }} with unpushed work`),
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

/**
 * The thread's slice: memory now (and its limit) for a title, its peak and CPU time for a detail.
 * Each app passes the byte format it shows elsewhere.
 */
export function worldUsageLabels(
  usage: WorldThreadUsage,
  formatBytes: (bytes: number) => string,
  resolve: M = mSource,
): { readonly memory: string; readonly detail: string | null } {
  const memory = formatBytes(usage.memoryCurrentBytes);
  const detail = [
    usage.memoryPeakBytes === undefined
      ? null
      : resolve(msg`peak ${{ memory: formatBytes(usage.memoryPeakBytes) }}`),
    usage.cpuSeconds === undefined
      ? null
      : resolve(msg`${{ duration: formatDuration(usage.cpuSeconds * 1_000, resolve) }} CPU time`),
  ].filter((part) => part !== null);
  return {
    memory:
      usage.memoryMaxBytes === undefined
        ? resolve(msg`${{ memory }} memory`)
        : resolve(msg`${{ memory }} of ${{ limit: formatBytes(usage.memoryMaxBytes) }} memory`),
    detail: detail.length === 0 ? null : detail.join(" · "),
  };
}

/** Where the host reaches the thread's dev servers. */
export function worldServersLabel(address: string, resolve: M = mSource): string {
  return resolve(
    msg({
      context: "where the host reaches a thread's dev servers; port stands for each server's port",
    })`Servers at ${{ address }}:port`,
  );
}

export function worldHomeChangeKindLabel(
  kind: WorldHomeChange["kind"],
  resolve: M = mSource,
): string {
  switch (kind) {
    case "added":
      return resolve(msg({ context: "a file only this thread has in its home" })`Added`);
    case "changed":
      return resolve(msg({ context: "a home file this thread changed" })`Changed`);
    case "deleted":
      return resolve(msg({ context: "a home file this thread deleted" })`Deleted`);
  }
}

/** A home change's path as people write it, such as `~/.npmrc`. */
export const worldHomePath = (path: string) => `~/${path}`;

/** Only the thread's own version of a file can go to the host; a deletion has none. */
export const worldHomeChangeKeepable = (change: WorldHomeChange) => change.kind !== "deleted";

/** The repos as a thread list names them: the first two, then how many more. */
export function threadWorldReposLabel(repos: ReadonlyArray<ThreadWorldRepo>): string {
  const names = repos.slice(0, 2).map(worldRepoName).join(", ");
  return repos.length > 2 ? `${names} +${repos.length - 2}` : names;
}

/** A world's name where worlds sit side by side: "BuildlinX" for "BuildlinX World". */
export function worldShortTitle(title: string): string {
  return title.replace(/\s+world$/i, "");
}

export interface FiledWorld {
  readonly id: string;
  /** The world project's title, such as "BuildlinX World". */
  readonly title: string;
}

/**
 * Which world each project belongs to: a world project to its world, and an older project to the
 * world whose path holds it or whose catalog holds its repository's namespace (patches/worlds.md).
 */
export interface WorldFiling {
  readonly worlds: ReadonlyArray<FiledWorld>;
  /** `environmentId:projectId` → world id. A project missing from it belongs to no world. */
  readonly worldByProjectKey: ReadonlyMap<string, string>;
}

interface FilingProject {
  readonly environmentId: string;
  readonly id: string;
  readonly title: string;
  readonly world?: string | null | undefined;
  readonly workspaceRoot: string;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

const isUnder = (path: string, root: string) =>
  path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

function worldsOfProjects(
  projects: ReadonlyArray<Pick<FilingProject, "title" | "world">>,
): ReadonlyArray<FiledWorld> {
  const titles = new Map<string, string>();
  for (const { title, world } of projects) {
    if (world != null && !titles.has(world)) titles.set(world, title);
  }
  return [...titles]
    .map(([id, title]) => ({ id, title }))
    .sort((left, right) => left.title.localeCompare(right.title));
}

/**
 * Files projects into worlds. An umbrella such as `~/Buildlinx` joins its world by the world's
 * path, without a remote; another project by its repository's namespace, when one world's catalog
 * holds it and no other's does.
 */
export function fileProjectsIntoWorlds(input: {
  readonly projects: ReadonlyArray<FilingProject>;
  readonly worlds: DeclaredWorlds;
}): WorldFiling {
  const worldByProjectKey = new Map<string, string>();
  const worlds = worldsOfProjects(input.projects);
  if (worlds.length === 0) return { worlds, worldByProjectKey };
  for (const project of input.projects) {
    if (project.world != null) {
      worldByProjectKey.set(`${project.environmentId}:${project.id}`, project.world);
    }
  }

  for (const project of input.projects) {
    if (project.world != null) continue;
    const paths =
      input.worlds.pathsByEnvironment.get(project.environmentId) ?? input.worlds.anyPaths;
    // When world paths nest, the innermost one that holds the project wins.
    let world = worlds
      .map(({ id }) => id)
      .filter((id) => {
        const path = paths.get(id);
        return path !== undefined && isUnder(project.workspaceRoot, path);
      })
      .sort((left, right) => paths.get(right)!.length - paths.get(left)!.length)[0];
    if (world === undefined && project.repositoryIdentity) {
      const namespace = worldRepositoryNamespace(
        repositoryGroupingKeyOf(project.repositoryIdentity),
      );
      const claims = [...(input.worlds.worldsByNamespace.get(namespace) ?? [])];
      if (claims.length === 1 && worlds.some(({ id }) => id === claims[0])) world = claims[0];
    }
    if (world !== undefined) worldByProjectKey.set(`${project.environmentId}:${project.id}`, world);
  }
  return { worlds, worldByProjectKey };
}

/** What the servers declare about their worlds. */
export interface DeclaredWorlds {
  /** World id → path, for each server that declares worlds. */
  readonly pathsByEnvironment: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /**
   * The first path any server declares for each world, for a server that declares none, such as
   * one not yet set up for worlds.
   */
  readonly anyPaths: ReadonlyMap<string, string>;
  /** Repository namespace → the worlds whose catalogs hold it, on any server. */
  readonly worldsByNamespace: ReadonlyMap<string, ReadonlySet<string>>;
}

export function declaredWorldsFromConfigs(
  configs: ReadonlyMap<
    string,
    {
      readonly settings?: {
        readonly worlds?: Readonly<Record<string, { readonly path: string }>>;
      };
      readonly worldNamespaces?: Readonly<Record<string, ReadonlyArray<string>>>;
    }
  >,
): DeclaredWorlds {
  const pathsByEnvironment = new Map<string, ReadonlyMap<string, string>>();
  const anyPaths = new Map<string, string>();
  const worldsByNamespace = new Map<string, Set<string>>();
  for (const [environmentId, config] of configs) {
    const paths = new Map<string, string>();
    for (const [id, world] of Object.entries(config.settings?.worlds ?? {})) {
      const path = world.path.replace(/\/+$/, "") || "/";
      paths.set(id, path);
      if (!anyPaths.has(id)) anyPaths.set(id, path);
    }
    if (paths.size > 0) pathsByEnvironment.set(environmentId, paths);
    for (const [id, namespaces] of Object.entries(config.worldNamespaces ?? {})) {
      for (const namespace of namespaces) {
        const worlds = worldsByNamespace.get(namespace) ?? new Set();
        worlds.add(id);
        worldsByNamespace.set(namespace, worlds);
      }
    }
  }
  return { pathsByEnvironment, anyPaths, worldsByNamespace };
}

const WORLD_SCOPE_PREFIX = "\0world:";

/**
 * A project scope key standing for every project filed under `world`, or under none for null.
 * A NUL keeps it apart from repository and path keys, as the scratch key does.
 */
export function worldScopeKey(world: string | null): string {
  return `${WORLD_SCOPE_PREFIX}${world ?? ""}`;
}

/** The world a scope key stands for: an id, null for "no world", undefined for other keys. */
export function worldOfScopeKey(key: string): string | null | undefined {
  if (!key.startsWith(WORLD_SCOPE_PREFIX)) return undefined;
  const world = key.slice(WORLD_SCOPE_PREFIX.length);
  return world === "" ? null : world;
}

type WorldProject = Pick<
  EnvironmentProject,
  "archivedAt" | "environmentId" | "id" | "title" | "world"
>;

export interface NewThreadWorld<TProject> extends FiledWorld {
  readonly label: string;
  readonly project: TProject;
}

export function newThreadWorlds<TProject extends WorldProject>(input: {
  readonly projects: ReadonlyArray<TProject>;
  readonly preferredEnvironmentId: string | null;
  readonly connectedEnvironmentIds: ReadonlySet<string>;
}): ReadonlyArray<NewThreadWorld<TProject>> {
  const { connectedEnvironmentIds, preferredEnvironmentId, projects } = input;
  return worldsOfProjects(projects).flatMap((world) => {
    const open = projects.filter(
      (project) => project.world === world.id && isPickableProjectMember(project),
    );
    const connected = open.filter((project) => connectedEnvironmentIds.has(project.environmentId));
    const reachable = connected.length > 0 ? connected : open;
    const project =
      reachable.find((candidate) => candidate.environmentId === preferredEnvironmentId) ??
      reachable[0];
    return project ? [{ ...world, label: worldShortTitle(world.title), project }] : [];
  });
}

interface NewThreadWorldsInput<TProject> {
  readonly worlds: ReadonlyArray<NewThreadWorld<TProject>>;
  /** Every machine's projects: a thread counts for its world whichever copy it is in. */
  readonly projects: ReadonlyArray<WorldProject>;
  readonly threads: ReadonlyArray<
    Pick<
      EnvironmentThreadShell,
      "createdAt" | "delegatedFrom" | "environmentId" | "lineage" | "projectId"
    > & { readonly source: Pick<EnvironmentThreadShell["source"], "creationSource"> }
  >;
}

function isStartedByUser(thread: NewThreadWorldsInput<unknown>["threads"][number]): boolean {
  // Not `createdBy`: placement launches a user's thread on another machine as an agent's.
  const { creationSource } = thread.source;
  return (
    (creationSource === "web" || creationSource === "mobile") &&
    thread.delegatedFrom == null &&
    isListedThreadLineage(thread.lineage)
  );
}

export function lastNewThreadWorld<TProject>(
  input: NewThreadWorldsInput<TProject>,
): NewThreadWorld<TProject> | undefined {
  const { projects, threads, worlds } = input;
  const worldByProjectKey = new Map(
    projects.flatMap((project) => {
      const world = worlds.find(({ id }) => id === project.world);
      return world ? [[`${project.environmentId}:${project.id}`, world] as const] : [];
    }),
  );
  let last: { readonly createdAt: string; readonly world: NewThreadWorld<TProject> } | undefined;
  for (const thread of threads) {
    if (!isStartedByUser(thread)) continue;
    const world = worldByProjectKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (world && (last === undefined || thread.createdAt > last.createdAt)) {
      last = { createdAt: thread.createdAt, world };
    }
  }
  return last?.world ?? worlds[0];
}

/**
 * Where New opens: the world the list is filtered to, else the project it is filtered to, else the
 * last world. "pick" asks for a project, since no machine has the filtered world's. Null leaves it
 * to the client, as without worlds.
 */
export function resolveNewThreadTarget<TProject extends Pick<WorldProject, "environmentId" | "id">>(
  input: NewThreadWorldsInput<TProject> & {
    /** An id, null for the threads outside every world, undefined without such a filter. */
    readonly filteredWorld: string | null | undefined;
    readonly filteredProject: ScopedProjectRef | null | undefined;
  },
): ScopedProjectRef | "pick" | null {
  const { filteredProject, filteredWorld, worlds } = input;
  const inWorld = (world: NewThreadWorld<TProject>): ScopedProjectRef => ({
    environmentId: world.project.environmentId,
    projectId: world.project.id,
  });
  if (typeof filteredWorld === "string") {
    const world = worlds.find(({ id }) => id === filteredWorld);
    return world ? inWorld(world) : "pick";
  }
  if (filteredProject) return filteredProject;
  const last = lastNewThreadWorld(input);
  return last ? inWorld(last) : null;
}

/**
 * The world New moves an open draft to: the one after the draft's, or the last world for a draft
 * outside them. Undefined when there is no other world.
 */
export function nextNewThreadWorld<TProject>(
  input: NewThreadWorldsInput<TProject> & { readonly currentWorld: string | null | undefined },
): NewThreadWorld<TProject> | undefined {
  const { currentWorld, worlds } = input;
  const index = worlds.findIndex(({ id }) => id === currentWorld);
  if (index === -1) return lastNewThreadWorld(input);
  return worlds.length > 1 ? worlds[(index + 1) % worlds.length] : undefined;
}

export function namesNewThreadMachine(input: {
  readonly environmentId: string;
  readonly defaultEnvironmentId: string | undefined;
  readonly connected: boolean;
  readonly automatic: boolean;
  readonly offersAutomatic: boolean;
}): boolean {
  if (!input.connected) return true;
  if (input.automatic) return false;
  return input.offersAutomatic || input.environmentId !== input.defaultEnvironmentId;
}
