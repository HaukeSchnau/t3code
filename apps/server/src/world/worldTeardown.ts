import type { WorldThreadStatus } from "@t3tools/contracts/world";

/** Past the longest a provider session stays pinned (4 h) plus its idle release (30 min). */
export const WORLD_QUIET_MS = 6 * 60 * 60 * 1000;

export interface WorldThreadUse {
  /** Not settled and not archived, or a run is active. */
  readonly active: boolean;
  /** The last time the thread changed, settled, archived or finished a run. */
  readonly lastActivityMs: number;
}

export type TeardownDecision =
  | { readonly teardown: true }
  | { readonly teardown: false; readonly reason: string };

/** Why a thread world must stay before anything is asked of the daemon, or undefined. */
export function busyReason(input: {
  readonly nowMs: number;
  readonly createdMs: number;
  readonly threads: ReadonlyArray<WorldThreadUse>;
}): string | undefined {
  if (input.threads.some((thread) => thread.active)) return "a thread still uses it";
  const lastMs = Math.max(input.createdMs, ...input.threads.map((t) => t.lastActivityMs));
  return input.nowMs - lastMs < WORLD_QUIET_MS
    ? "its threads were active in the last 6 hours"
    : undefined;
}

/**
 * Whether a thread world can go. It never goes while the daemon reports
 * work no remote has, or can't be asked, or while files outside the world's repos exist,
 * since no remote has those either. Threads that might still resume stay.
 */
export function teardownDecision(input: {
  readonly nowMs: number;
  /** When the thread world's directory was created. */
  readonly createdMs: number;
  /** Threads that name the thread world as their workspace; empty once they were deleted. */
  readonly threads: ReadonlyArray<WorldThreadUse>;
  /** Undefined when the daemon could not be asked. */
  readonly status: WorldThreadStatus | undefined;
  readonly looseFiles: ReadonlyArray<string>;
}): TeardownDecision {
  const busy = busyReason(input);
  if (busy !== undefined) return { teardown: false, reason: busy };
  if (input.status === undefined || !input.status.available) {
    return { teardown: false, reason: "the worldfs daemon could not be asked" };
  }
  const held = input.status.repos.filter((repo) => repo.lostOnTeardown);
  if (held.length > 0) {
    return {
      teardown: false,
      reason: `work no remote has in ${held.map((repo) => repo.repo).join(", ")}`,
    };
  }
  if (input.looseFiles.length > 0) {
    return {
      teardown: false,
      reason: `files outside the world's repos: ${input.looseFiles.slice(0, 3).join(", ")}`,
    };
  }
  return { teardown: true };
}

/**
 * How long a settled or archived thread keeps what a resume picks up. The shelf packs a world
 * untouched this long, and a torn-down world's private state goes after it: its home layer,
 * `/tmp` and provider sessions, with any home file the thread wrote that nobody kept on the host.
 */
export const SETTLED_STATE_KEPT_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Whether a torn-down world's private state can go: no thread that names it is active or was
 * in the last three days. Deleted threads don't name it. A thread that resumes after that starts
 * a fresh provider session from T3's summary handoff.
 */
export function stateExpired(nowMs: number, threads: ReadonlyArray<WorldThreadUse>): boolean {
  return (
    !threads.some((thread) => thread.active) &&
    nowMs - Math.max(0, ...threads.map((thread) => thread.lastActivityMs)) >= SETTLED_STATE_KEPT_MS
  );
}

/** The thread world roots whose private state goes now: still there, the root gone, and expired. */
export function rootsToForget(input: {
  readonly nowMs: number;
  /** Deleted threads' roots, the roots threads name, and the roots this sweep tore down. */
  readonly candidates: Iterable<string>;
  /** The threads that aren't deleted, archived ones included, by the root they name. */
  readonly users: ReadonlyMap<string, ReadonlyArray<WorldThreadUse>>;
  /** Whether agent-exec still keeps private state for the root. */
  readonly hasState: (root: string) => boolean;
  readonly onDisk: (root: string) => boolean;
}): ReadonlyArray<string> {
  return [...new Set(input.candidates)].filter(
    (root) =>
      input.hasState(root) &&
      !input.onDisk(root) &&
      stateExpired(input.nowMs, input.users.get(root) ?? []),
  );
}
