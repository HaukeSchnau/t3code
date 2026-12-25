// Fork (patches/capsules.md): a world thread moves to another host between turns, or is shelved
// on its own host, carried in a capsule (schnau/t3code#301).
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { WorldId } from "./world.ts";

export const ThreadMoveStep = Schema.Literals(["stop", "pack", "copy", "unpack", "flip"]);
export type ThreadMoveStep = typeof ThreadMoveStep.Type;

/**
 * `moving` until the flip, then `moved` on the source; `arrived` on the target once it runs the
 * thread; `failed` on the source after an abort; `shelved` while the thread world is packed away.
 */
export const ThreadMoveState = Schema.Literals(["moving", "moved", "failed", "arrived", "shelved"]);
export type ThreadMoveState = typeof ThreadMoveState.Type;

export const ThreadMove = Schema.Struct({
  state: ThreadMoveState,
  moveId: TrimmedNonEmptyString,
  /** The other host: the target while moving, after the move or a failure; the source on arrival. */
  environmentId: Schema.optional(EnvironmentId),
  label: Schema.optional(TrimmedNonEmptyString),
  step: Schema.optional(ThreadMoveStep),
  bytes: Schema.optional(NonNegativeInt),
  /** Why, such as "srv-2 had no room" or "moved by you". */
  reason: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  /** What the agent reads at the start of its first turn after arriving: what stayed behind. */
  note: Schema.optional(Schema.String),
  at: IsoDateTime,
});
export type ThreadMove = typeof ThreadMove.Type;

export const ThreadMoveInput = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
});
export type ThreadMoveInput = typeof ThreadMoveInput.Type;

export const ThreadMoveResult = Schema.Struct({ moveId: TrimmedNonEmptyString });
export type ThreadMoveResult = typeof ThreadMoveResult.Type;

export const ThreadMoveTargetsInput = Schema.Struct({ threadId: ThreadId });
export type ThreadMoveTargetsInput = typeof ThreadMoveTargetsInput.Type;

export const ThreadMoveTarget = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  admissible: Schema.Boolean,
  /** Why the host can or can't take the thread, such as "memory pressure 34%". */
  note: Schema.NullOr(Schema.String),
});
export type ThreadMoveTarget = typeof ThreadMoveTarget.Type;

export const ThreadMoveTargetsResult = Schema.Struct({
  /** Null when the thread can move now; otherwise why it can't. */
  blocked: Schema.NullOr(Schema.String),
  targets: Schema.Array(ThreadMoveTarget),
});
export type ThreadMoveTargetsResult = typeof ThreadMoveTargetsResult.Type;

export class ThreadMoveError extends Schema.TaggedError<ThreadMoveError>()("ThreadMoveError", {
  message: Schema.String,
}) {}

/** A legacy world's repo a capsule would carry, and the branches it would bring (worldfs). */
export const CapsuleCarriedRepo = Schema.Struct({
  repo: TrimmedNonEmptyString,
  branches: Schema.Array(
    Schema.Struct({ name: TrimmedNonEmptyString, commit: TrimmedNonEmptyString }),
  ),
});
export type CapsuleCarriedRepo = typeof CapsuleCarriedRepo.Type;

/** What started a thread move. */
export const ThreadMoveTrigger = Schema.Literals(["user", "agent", "rebalance", "waiting"]);

/** The source asks whether the target takes a thread world of this size, before packing. */
export const CapsuleOfferRequest = Schema.Struct({
  moveId: TrimmedNonEmptyString,
  threadId: ThreadId,
  /** Collaborating threads moving atomically with this Task World (includes `threadId`). */
  threadIds: Schema.optional(Schema.Array(ThreadId)),
  /** `"task"` for Slim Capsules (Task Worlds); omitted or `"worldfs"` for legacy worlds. */
  kind: Schema.optional(Schema.Literals(["worldfs", "task"])),
  /** Task World slug (used by the target to map `<targetWorldsRoot>/<slug>` across OSes). */
  slug: Schema.optional(TrimmedNonEmptyString),
  world: WorldId,
  /** The thread world's host directory (exact match for legacy; canonical source root for Task Worlds). */
  root: TrimmedNonEmptyString,
  /** Optional unresolved alias of `root` on the source host when `worldsDir` crosses a symlink. */
  sourceAltRoot: Schema.optional(TrimmedNonEmptyString),
  /** Where the thread sees its world, such as `/home/haukeschnau/Schnau`. */
  worldPath: TrimmedNonEmptyString,
  /**
   * Legacy worlds: what the capsule would carry, so the target refuses a branch clash before the
   * source stops the thread. A target that ignores it refuses at import instead.
   */
  carried: Schema.optional(Schema.Array(CapsuleCarriedRepo)),
  source: Schema.Struct({ environmentId: EnvironmentId, label: TrimmedNonEmptyString }),
  reason: Schema.optional(Schema.String),
  trigger: Schema.optional(ThreadMoveTrigger),
  /**
   * A turn that waited for room moves here to start: refuse it without room, and count it against
   * the room until it arrives.
   */
  needsRoom: Schema.optional(Schema.Boolean),
});
export type CapsuleOfferRequest = typeof CapsuleOfferRequest.Type;

export const CapsuleOfferResult = Schema.Struct({
  accepted: Schema.Boolean,
  reason: Schema.optional(Schema.String),
  /** Refused only for lack of room (`needsRoom`), so another try can land. */
  full: Schema.optional(Schema.Boolean),
});
export type CapsuleOfferResult = typeof CapsuleOfferResult.Type;

export const CapsuleMoveRequest = Schema.Struct({ moveId: TrimmedNonEmptyString });
export type CapsuleMoveRequest = typeof CapsuleMoveRequest.Type;

/** After the upload: the hash the source computed while sending, checked against the received. */
export const CapsuleUnpackRequest = Schema.Struct({
  moveId: TrimmedNonEmptyString,
  sha256: TrimmedNonEmptyString,
  bytes: NonNegativeInt,
});
export type CapsuleUnpackRequest = typeof CapsuleUnpackRequest.Type;

export const CapsuleStepResult = Schema.Struct({
  state: Schema.Literals(["pending", "ready", "done", "failed"]),
  error: Schema.optional(Schema.String),
});
export type CapsuleStepResult = typeof CapsuleStepResult.Type;
