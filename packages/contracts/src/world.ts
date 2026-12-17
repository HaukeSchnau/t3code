import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A world's name in the machine cache, such as `buildlinx` (`/var/lib/worlds/<id>`). */
export const WorldId = TrimmedNonEmptyString.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/));
export type WorldId = typeof WorldId.Type;

export const WorldSettings = Schema.Struct({
  title: TrimmedNonEmptyString,
  /** Where every thread of the world sees it, such as `/home/haukeschnau/Buildlinx`. */
  path: TrimmedNonEmptyString.check(Schema.isPattern(/^\//)),
  /**
   * The world repo, cloned as each thread world's root: instructions, notes, and the layout in
   * its `world.json`. T3 pushes the thread's note changes at the end of each turn.
   */
  repo: Schema.optional(TrimmedNonEmptyString),
  /** Host paths every thread of the world reads at the same path, read-only. */
  mounts: Schema.Array(TrimmedNonEmptyString.check(Schema.isPattern(/^\//))).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** The world's `zoekt-webserver -rpc`, which the Librarian tools search: a base URL with a host. */
  librarianUrl: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isPattern(/^https?:\/\/[^/?#@\s]+(?:\/[^?#\s]*)?$/)),
  ),
  /**
   * Workspace runtime mode (Path C, fu-684d1cb6): `"legacy"` uses per-thread worldfs/agent-exec;
   * `"task"` creates collaborative host directories (`~/worlds/<slug>`) via the `world` CLI.
   */
  mode: Schema.optional(Schema.Literals(["legacy", "task"])),
  /** Read-only catalog mount path for task worlds (defaults to `/catalog` on Linux, `~/catalog` on macOS). */
  catalogPath: Schema.optional(TrimmedNonEmptyString.check(Schema.isPattern(/^\//))),
  /** Host directory holding Task Worlds (defaults to `~/worlds`). */
  worldsDir: Schema.optional(TrimmedNonEmptyString.check(Schema.isPattern(/^\//))),
});
export type WorldSettings = typeof WorldSettings.Type;

/**
 * A repository's namespace, its forge and owner, such as `git.buildlinx.io/buildlinx` for
 * `git.buildlinx.io/buildlinx/cloud/frontend`. Clients file older projects by it.
 */
export function worldRepositoryNamespace(repository: string): string {
  return repository.split("/").slice(0, 2).join("/").toLowerCase();
}

export const WorldRepoBranch = Schema.Struct({
  name: Schema.String,
  /** Commits on the branch that no remote has. */
  commits: NonNegativeInt,
});
export type WorldRepoBranch = typeof WorldRepoBranch.Type;

/** One repo the thread touched, and what it holds that no remote has. */
export const WorldThreadRepo = Schema.Struct({
  repo: Schema.String,
  /** Path inside the world, such as `Repos/cloud/frontend`. */
  dir: Schema.String,
  checkedOut: Schema.Boolean,
  /** Changed, staged or untracked files. */
  dirty: NonNegativeInt,
  /** Git and jj commits only this thread has. */
  commits: NonNegativeInt,
  /** Local branches in the shared mirror with commits no remote has; they survive teardown. */
  branches: Schema.Array(WorldRepoBranch),
  /** Active worker jj worktree names inside this Task World (`.worktrees/<worker>/<dir>`). */
  worktrees: Schema.optional(Schema.Array(Schema.String)),
  /** Removing the thread world now would lose work. */
  lostOnTeardown: Schema.Boolean,
  error: Schema.optional(Schema.String),
});
export type WorldThreadRepo = typeof WorldThreadRepo.Type;

/** A repo a thread checked out in its world, kept on the thread after its world is gone. */
export const ThreadWorldRepo = Schema.Struct({
  /** The world's catalog name, such as `git.buildlinx.io/buildlinx/cloud/frontend`. */
  repo: Schema.String,
  /** Path inside the world, such as `Repos/buildlinx/cloud/frontend`. */
  dir: Schema.String,
  /** It held work no remote has when T3 last looked. */
  work: Schema.Boolean,
});
export type ThreadWorldRepo = typeof ThreadWorldRepo.Type;

/** A write or checkout the cap refused. */
export const WorldRefusal = Schema.Struct({
  at: Schema.String,
  repo: Schema.String,
  /** The process that tried, such as `pnpm` or `claude`. */
  tool: Schema.String,
  reason: Schema.String,
});
export type WorldRefusal = typeof WorldRefusal.Type;

/** A file the thread wrote over the host's home; only the thread sees it until it is kept. */
export const WorldHomeChange = Schema.Struct({
  /** Relative to the home. */
  path: Schema.String,
  kind: Schema.Literals(["added", "changed", "deleted"]),
});
export type WorldHomeChange = typeof WorldHomeChange.Type;

/** What the thread's systemd slice holds: its agent, every command it runs, and its dev servers. */
export const WorldThreadUsage = Schema.Struct({
  memoryCurrentBytes: NonNegativeInt,
  /** Since the slice started, which is when the thread first ran on this machine. */
  memoryPeakBytes: Schema.optional(NonNegativeInt),
  /** Absent when the slice has no limit of its own. */
  memoryMaxBytes: Schema.optional(NonNegativeInt),
  cpuSeconds: Schema.optional(Schema.Number),
});
export type WorldThreadUsage = typeof WorldThreadUsage.Type;

/** One thread currently attached to a Collaborative Task World. */
export const WorldThreadMember = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** Worker worktree name when this thread runs in `.worktrees/<worker>`. */
  worker: Schema.optional(Schema.String),
});
export type WorldThreadMember = typeof WorldThreadMember.Type;

export const WorldThreadStatus = Schema.Struct({
  world: Schema.String,
  /** The world's path inside the thread. */
  path: Schema.String,
  /** Task World slug (e.g. `billing-v2`); present for Path C Task Worlds, absent for legacy worlds. */
  slug: Schema.optional(Schema.String),
  /** Active worker jj worktree name if this thread runs in `.worktrees/<worker>`. */
  worker: Schema.optional(Schema.String),
  /** Collaborating threads currently attached to this Task World. */
  threads: Schema.optional(Schema.Array(WorldThreadMember)),
  repos: Schema.Array(WorldThreadRepo),
  refusals: Schema.Array(WorldRefusal),
  /** False when the daemon could not be asked; `message` then says why. */
  available: Schema.Boolean,
  message: Schema.optional(Schema.String),
  /** The thread's own home files, past its provider state and caches. Absent before it ran. */
  home: Schema.optional(
    Schema.Struct({ changes: Schema.Array(WorldHomeChange), omitted: NonNegativeInt }),
  ),
  /** Absent where the thread has no slice, as before its first launch or off Linux. */
  usage: Schema.optional(WorldThreadUsage),
  /** The host reaches a port the thread listens on at this address, such as `127.92.172.29`. */
  address: Schema.optional(Schema.String),
});
export type WorldThreadStatus = typeof WorldThreadStatus.Type;

export const WorldListInput = Schema.Struct({
  area: WorldId,
});
export type WorldListInput = typeof WorldListInput.Type;

export const WorldListItem = Schema.Struct({
  slug: Schema.String,
  area: WorldId,
  path: Schema.String,
  repos: Schema.Array(Schema.Struct({ name: Schema.String, dir: Schema.String })),
  threadCount: NonNegativeInt,
});
export type WorldListItem = typeof WorldListItem.Type;

export const WorldListResult = Schema.Struct({
  worlds: Schema.Array(WorldListItem),
});
export type WorldListResult = typeof WorldListResult.Type;

export const WorldKeepHomeFileInput = Schema.Struct({
  threadId: ThreadId,
  /** Relative to the home, as `WorldThreadStatus.home.changes` names it. */
  path: TrimmedNonEmptyString,
});
export type WorldKeepHomeFileInput = typeof WorldKeepHomeFileInput.Type;

export class WorldHomeFileError extends Schema.TaggedError<WorldHomeFileError>()(
  "WorldHomeFileError",
  { message: Schema.String },
) {}
