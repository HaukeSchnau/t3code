import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { ThreadId, WorldThreadStatus } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { CapsuleResidue } from "./ThreadWorldLauncher.ts";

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
  /** A turn in `cwd` ended: push the thread world's notes in the background. */
  readonly turnEnded: (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
  }) => Effect.Effect<void>;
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
    turnEnded: () => Effect.void,
    claudePreToolUse: () => Effect.undefined,
    keepHomeFile: () => Effect.fail("This server runs no thread worlds."),
    followRelease: () => Effect.void,
  }),
});
