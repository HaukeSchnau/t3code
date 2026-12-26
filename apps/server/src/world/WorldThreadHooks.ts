import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorldId, WorldListItem, WorldThreadStatus } from "@t3tools/contracts/world";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { CapsuleResidue } from "./ThreadWorldLauncher.ts";
import type { WorldCheckout } from "./worldStatus.ts";

/**
 * What the rest of the server asks about thread worlds (patches/worlds.md). The defaults do
 * nothing, so hosts and tests without worlds never notice.
 */
export const WorldThreadHooks = Context.Reference<{
  /** Recreates a torn-down thread world before a provider process starts in `cwd`. */
  readonly ensure: (input: {
    readonly threadId: ThreadId;
    readonly cwd: string | null;
  }) => Effect.Effect<void, string>;
  /** Whether `cwd` is a world's project or lies in one, configured or not. */
  readonly inWorld: (cwd: string) => Effect.Effect<boolean>;
  /** The state of the thread world containing `cwd`, or undefined outside worlds. */
  readonly status: (cwd: string) => Effect.Effect<WorldThreadStatus | undefined>;
  /**
   * The repos checked out in the thread world containing `cwd`, empty outside thread worlds.
   * Fails when the daemon can't say, since none is not the same as unknown.
   */
  readonly checkouts: (cwd: string) => Effect.Effect<ReadonlyArray<WorldCheckout>, string>;
  /** Each branch of the repos checked out in the thread world containing `cwd`. */
  readonly checkoutBranches: (
    cwd: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly cwd: string; readonly branch: string }>>;
  /**
   * A folder for reading `repository`'s pull requests (`host/owner/name`) when no project has it:
   * one whose `.git` names the world's mirror of it, which every thread's checkout shares.
   */
  readonly repositoryFolder: (input: {
    readonly world: WorldId;
    readonly repository: string;
  }) => Effect.Effect<string | undefined>;
  /**
   * Where Git reads a repository scope's checkpoints for a diff: its folder, or for a world
   * checkout, a folder that names the mirror holding them, which outlives the checkout.
   */
  readonly checkpointCwd: (scope: {
    readonly cwd: string;
    readonly repositoryPath?: string | null | undefined;
  }) => Effect.Effect<string>;
  /**
   * Run `ordinal` in `cwd` ended, before its checkpoint: a repo checked out since `requestedAt`
   * gets the commit worldfs checked out as its baseline, and the notes push in the background.
   */
  readonly turnEnded: (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly ordinal: number;
    readonly requestedAt: DateTime.Utc;
  }) => Effect.Effect<void>;
  /**
   * Before a rewind to the end of run `ordinal`, checks out again each repo a later run changed
   * that worldfs has closed since. Fails with a readable reason.
   */
  readonly prepareRewind: (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly ordinal: number;
  }) => Effect.Effect<void, string>;
  /**
   * A rewind restored the checkouts to the end of run `ordinal`: the thread's jj changes from
   * later turns go from each, so the next turn's seal holds only that turn's files.
   */
  readonly rewound: (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly ordinal: number;
  }) => Effect.Effect<void>;
  /**
   * Runs `retire` on the thread world at `root`, then deletes the checkpoint refs its threads
   * left in the world's mirrors, which outlive the thread world.
   */
  readonly tearDown: <E>(root: string, retire: Effect.Effect<void, E>) => Effect.Effect<void, E>;
  /** Claude's PreToolUse hook for Bash, for a session whose host cwd is `cwd`. */
  readonly claudePreToolUse: (cwd: string | null) => Effect.Effect<HookCallback | undefined>;
  /**
   * Copies the thread's own version of a home file or folder, relative to the home, into the
   * host's home for the thread world containing `cwd`. Fails with a readable reason.
   */
  readonly keepHomeFile: (input: {
    readonly cwd: string;
    readonly path: string;
  }) => Effect.Effect<void, string>;
  /** Runtime instructions for an agent working inside a Collaborative Task World, or undefined. */
  readonly instructions: (cwd: string | null) => Effect.Effect<string | undefined>;
  /** The catalog area ID of the non-legacy Collaborative Task World containing `cwd`, or undefined. */
  readonly taskWorldArea: (cwd: string | null) => Effect.Effect<WorldId | undefined>;
  /** Env/XDG overrides for a Collaborative Task World (empty for legacy or non-world cwds). */
  readonly environment: (cwd: string | null) => Effect.Effect<Readonly<Record<string, string>>>;
  /**
   * Prepares an isolated `jj` worker workspace inside a Collaborative Task World (`.worktrees/<worker>`),
   * returning its host path, or undefined when `cwd` is not in a Task World.
   */
  readonly prepareWorkerWorkspace: (input: {
    readonly cwd: string | null;
    readonly worker: string;
    readonly rev?: string | undefined;
  }) => Effect.Effect<string | undefined, string>;
  /** Lists existing Collaborative Task Worlds on this host for `area`. */
  readonly listTaskWorlds: (area: WorldId) => Effect.Effect<ReadonlyArray<WorldListItem>>;
  /** Rolls back or removes a worker workspace `<worldDir>/.worktrees/<worker>`. */
  readonly discardWorkerWorkspace: (workerPath: string) => Effect.Effect<void, string>;
  /**
   * At a forced release restart, before any turn starts again: stops the thread worlds the worldfs
   * daemon's pending upgrade waits on, so it follows its release (patches/worldfs.md). Gives
   * `record` what ran, by the thread it ran for, as each world stops.
   */
  readonly followRelease: (
    record: (threadId: ThreadId, residue: ReadonlyArray<CapsuleResidue>) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}>("t3/world/WorldThreadHooks", {
  defaultValue: () => ({
    ensure: () => Effect.void,
    inWorld: () => Effect.succeed(false),
    status: () => Effect.undefined,
    checkouts: () => Effect.succeed([]),
    checkpointCwd: (scope) => Effect.succeed(scope.cwd),
    checkoutBranches: () => Effect.succeed([]),
    repositoryFolder: () => Effect.undefined,
    turnEnded: () => Effect.void,
    prepareRewind: () => Effect.void,
    rewound: () => Effect.void,
    tearDown: (_root, retire) => retire,
    claudePreToolUse: () => Effect.undefined,
    keepHomeFile: () => Effect.fail("This server runs no thread worlds."),
    instructions: () => Effect.undefined,
    taskWorldArea: () => Effect.undefined,
    environment: () => Effect.succeed({}),
    prepareWorkerWorkspace: () => Effect.undefined,
    listTaskWorlds: () => Effect.succeed([]),
    discardWorkerWorkspace: () => Effect.void,
    followRelease: () => Effect.void,
  }),
});
