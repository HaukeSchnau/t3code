// Fork (patches/capsules.md): a world thread moves to another host between turns, or is shelved on
// its own host (schnau/t3code#301).
import {
  type EnvironmentId,
  type ThreadId,
  type ThreadMove,
  type ThreadMoveState,
  type ThreadMoveStep,
  WS_METHODS,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { resolveLinkedThreadOpen } from "../linkedThread.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createThreadMoveAtoms<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  return {
    // Asked again each time the picker opens: a host's room and reach change by the minute.
    targets: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:thread-move:targets",
      tag: WS_METHODS.threadMoveTargets,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    // The thread's shell reports each step of the move.
    move: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-move:move",
      tag: WS_METHODS.threadMove,
    }),
  };
}

/** A thread that moved to another host lives there now; this host keeps its rows read-only. */
export function threadMovedAway(thread: {
  readonly move?: ThreadMove | null | undefined;
}): boolean {
  return thread.move?.state === "moved";
}

export interface ThreadMoveLine {
  readonly state: ThreadMoveState;
  /** One sentence, such as "Moving to srv-1…" or "Move to srv-1 failed: …". */
  readonly text: string;
  /** The step while moving; why it moved once it has. */
  readonly detail: string | null;
}

function moveStepLabel(
  step: ThreadMoveStep | undefined,
  size: string | null,
  resolve: MFunctionType,
): string | null {
  switch (step) {
    case "stop":
      return resolve(msg("Stopping its processes"));
    case "pack":
      return resolve(msg("Packing", { $context: "step of moving a thread to another machine" }));
    case "copy":
      return size === null
        ? resolve(msg("Copying", { $context: "step of moving a thread to another machine" }))
        : resolve(msg("Copying {size}", { size }));
    case "unpack":
      return resolve(msg("Unpacking", { $context: "step of moving a thread to another machine" }));
    case "flip":
      return resolve(
        msg("Handing over", { $context: "step of moving a thread to another machine" }),
      );
    case undefined:
      return null;
  }
}

/** What a thread's header says about its move or shelve, or null when there is none. */
export function threadMoveLine(
  move: ThreadMove | null | undefined,
  formatBytes: (bytes: number) => string,
  resolve: MFunctionType = mFallback,
): ThreadMoveLine | null {
  if (move == null) return null;
  // The server names the other host on every state but shelved.
  const label = move.label ?? move.environmentId ?? "";
  const reason = move.reason?.trim() || null;
  switch (move.state) {
    case "moving":
      return {
        state: move.state,
        text: resolve(msg("Moving to {label}…", { label })),
        detail: moveStepLabel(
          move.step,
          move.bytes === undefined ? null : formatBytes(move.bytes),
          resolve,
        ),
      };
    case "moved":
      return {
        state: move.state,
        text: resolve(msg("Moved to {label}", { label })),
        detail: reason,
      };
    case "failed":
      return {
        state: move.state,
        text: move.error
          ? resolve(msg("Move to {label} failed: {error}", { label, error: move.error }))
          : resolve(msg("Move to {label} failed", { label })),
        detail: null,
      };
    case "arrived":
      return {
        state: move.state,
        text: resolve(msg("Moved here from {label}", { label })),
        detail: reason,
      };
    case "shelved":
      return {
        state: move.state,
        text: resolve(msg("Shelved. It unpacks when you send a message.")),
        detail: null,
      };
  }
}

export type MovedThreadFollow =
  | { readonly kind: "direct"; readonly environmentId: EnvironmentId; readonly threadId: ThreadId }
  | {
      readonly kind: "linked";
      readonly viaEnvironmentId: EnvironmentId;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly label: string;
    };

/**
 * Where an open thread goes once it moved to another host, or null to stay. A connection of the
 * client's own opens it there once that host lists it: the source flips before the target takes
 * the thread, and a route opened in between finds nothing. Without one, the source reads it over
 * its link, as `resolveLinkedThreadOpen` decides for any thread link.
 */
export function movedThreadFollow(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly move: ThreadMove | null | undefined;
  /** The client's own saved connection to the move's target, when it has one. */
  readonly own: { readonly connected: boolean } | undefined;
  /** Whether the thread's environment holds a link to the target. */
  readonly linked: boolean;
  /** Whether the target's shell lists the thread. */
  readonly listedThere: boolean;
}): MovedThreadFollow | null {
  const { move } = input;
  if (move?.state !== "moved" || move.environmentId === undefined) return null;
  const target = move.environmentId;
  if (target === input.environmentId) return null;
  const open = resolveLinkedThreadOpen({
    environmentId: target,
    viaEnvironmentId: input.environmentId,
    own: input.own,
    linked: input.linked,
  });
  if (open === "linked") {
    return {
      kind: "linked",
      viaEnvironmentId: input.environmentId,
      environmentId: target,
      threadId: input.threadId,
      label: move.label ?? target,
    };
  }
  // An offline saved connection would open an empty route; the thread stays readable here.
  return open === "direct" && input.own?.connected === true && input.listedThere
    ? { kind: "direct", environmentId: target, threadId: input.threadId }
    : null;
}
