// oxlint-disable effecttsgo/node-builtin-import -- repo paths are shown relative to the world.
import * as NodePath from "node:path";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadWorldRepo, WorldThreadStatus } from "@t3tools/contracts/world";
import * as Schema from "effect/Schema";

// Go marshals empty slices as null, so every list accepts it.
const List = <S extends Schema.Top>(item: S) => Schema.NullOr(Schema.Array(item));

/** The daemon's `status` response: `repoStatus` and `refusal` in native/worldfs/ctl.go. */
export const DaemonThreadStatus = Schema.Struct({
  world: Schema.String,
  path: Schema.String,
  repos: List(
    Schema.Struct({
      repo: Schema.String,
      dir: Schema.String,
      state: Schema.String,
      dirty: Schema.Number,
      commits: Schema.Number,
      jjCommits: Schema.Number,
      branches: Schema.optional(
        List(Schema.Struct({ name: Schema.String, commits: Schema.Number })),
      ),
      lostOnTeardown: Schema.Boolean,
      error: Schema.optional(Schema.String),
    }),
  ),
  refusals: List(
    Schema.Struct({
      at: Schema.String,
      repo: Schema.String,
      process: Schema.String,
      reason: Schema.String,
    }),
  ),
});
export type DaemonThreadStatus = typeof DaemonThreadStatus.Type;

export const decodeDaemonThreadStatus = Schema.decodeUnknownEffect(DaemonThreadStatus);

/** The daemon's `status` with `brief`: the repos a thread touched, without their work. */
export const DaemonThreadRepos = Schema.Struct({
  path: Schema.String,
  repos: List(
    Schema.Struct({
      repo: Schema.String,
      dir: Schema.String,
      state: Schema.String,
      version: Schema.String,
      // A daemon from before it reported the time leaves it out.
      checkedOutAt: Schema.optional(Schema.String),
    }),
  ),
});
export type DaemonThreadRepos = typeof DaemonThreadRepos.Type;

export const decodeDaemonThreadRepos = Schema.decodeUnknownEffect(DaemonThreadRepos);

/**
 * What the thread shows: repos it touched, the work only it holds, and the cap's refusals.
 * The daemon names the caller as `<comm>[<pid>]`; a checkout from `serverPid` came from
 * Claude's hook, which runs in this server.
 */
export function toWorldThreadStatus(
  status: DaemonThreadStatus,
  serverPid: number,
): WorldThreadStatus {
  return {
    world: status.world,
    path: status.path,
    available: true,
    repos: (status.repos ?? []).map((repo) => ({
      repo: repo.repo,
      dir: NodePath.relative(status.path, repo.dir) || ".",
      checkedOut: repo.state === "checked-out",
      dirty: repo.dirty,
      commits: repo.commits + repo.jjCommits,
      branches: (repo.branches ?? []).filter((branch) => branch.commits > 0),
      lostOnTeardown: repo.lostOnTeardown,
      ...(repo.error === undefined ? {} : { error: repo.error }),
    })),
    refusals: (status.refusals ?? [])
      .map((refusal) => ({
        at: refusal.at,
        repo: refusal.repo,
        tool: refusal.process.endsWith(`[${serverPid}]`)
          ? "Claude's Bash hook"
          : refusal.process.replace(/\[\d+\]$/, ""),
        reason: refusal.reason,
      }))
      .toReversed(),
  };
}

/** A repo checked out in a thread world. */
export interface WorldCheckout {
  /** Where the host finds it: `<thread world root>/<dir>`. */
  readonly path: string;
  /** Where the thread sees it, `<world path>/<dir>`: the same on every host, so it names the repo. */
  readonly worldPath: string;
  /** Relative to the world, such as `Code/hopwatch`. */
  readonly dir: string;
  /** The commit worldfs checked out. */
  readonly version: string;
  /** Epoch milliseconds, or null from a daemon that doesn't report it. */
  readonly checkedOutAt: number | null;
}

/** The repos checked out in the thread world whose host directory is `root`, the world repo aside. */
export function worldCheckouts(
  status: DaemonThreadRepos,
  root: string,
): ReadonlyArray<WorldCheckout> {
  return (status.repos ?? []).flatMap((repo) => {
    const dir = NodePath.relative(status.path, repo.dir);
    if (repo.state !== "checked-out" || dir === "" || dir.startsWith("..")) return [];
    const checkedOutAt = repo.checkedOutAt === undefined ? NaN : Date.parse(repo.checkedOutAt);
    return [
      {
        path: NodePath.join(root, dir),
        worldPath: repo.dir,
        dir,
        version: repo.version,
        checkedOutAt: Number.isNaN(checkedOutAt) ? null : checkedOutAt,
      },
    ];
  });
}

/**
 * The world paths a rewind to the end of run `ordinal` has to check out again: repos a later run
 * changed, which worldfs has closed since. A run's own checkpoint says it changed the repo.
 */
export function reposToReopen(input: {
  readonly worldPath: string;
  readonly checkedOut: ReadonlySet<string>;
  readonly scopes: ReadonlyArray<
    Pick<OrchestrationV2CheckpointScope, "id"> & { readonly repositoryPath?: string | null }
  >;
  readonly checkpoints: ReadonlyArray<
    Pick<OrchestrationV2Checkpoint, "scopeId" | "ordinalWithinScope" | "runId" | "status">
  >;
  readonly ordinal: number;
}): ReadonlyArray<string> {
  // A stale checkpoint is a run an earlier rewind already undid.
  const changed = new Set(
    input.checkpoints.flatMap((checkpoint) =>
      checkpoint.runId !== null &&
      checkpoint.status !== "stale" &&
      checkpoint.ordinalWithinScope > input.ordinal
        ? [checkpoint.scopeId]
        : [],
    ),
  );
  return [
    ...new Set(
      input.scopes.flatMap((scope) => {
        const path = scope.repositoryPath;
        if (path == null || !changed.has(scope.id) || input.checkedOut.has(path)) return [];
        const dir = NodePath.relative(input.worldPath, path);
        return dir === "" || dir.startsWith("..") || NodePath.isAbsolute(dir) ? [] : [path];
      }),
    ),
  ];
}

/** A thread world the daemon has no record of: never launched, or already torn down. */
export function emptyWorldThreadStatus(world: string, path: string): WorldThreadStatus {
  return { world, path, available: true, repos: [], refusals: [] };
}

/**
 * The repos a thread checked out, as its thread records them. Undefined when there is nothing to
 * record: the daemon didn't answer, or it reports none, as after teardown, which must not erase
 * what the thread touched. The world repo at the root (`.`) is every thread's, so it is left out.
 */
export function threadWorldRepos(
  status: WorldThreadStatus,
): ReadonlyArray<ThreadWorldRepo> | undefined {
  if (!status.available) return undefined;
  const repos = status.repos
    .filter((repo) => repo.checkedOut && repo.dir !== ".")
    .map((repo) => ({
      repo: repo.repo,
      dir: repo.dir,
      work: repo.dirty > 0 || repo.commits > 0 || repo.branches.length > 0,
    }));
  return repos.length === 0 ? undefined : repos;
}

/** Equal for the same repos in the same order, so a sync can skip what the thread already has. */
export function threadWorldReposKey(repos: ReadonlyArray<ThreadWorldRepo>): string {
  return repos.map((repo) => `${repo.repo}\0${repo.dir}\0${repo.work}`).join("\n");
}
