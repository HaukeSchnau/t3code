import { type AgentLoad, freeAgentSlots, memoryPressureNote } from "@t3tools/shared/placement";

// A new thread stays, so it keeps the dependencies it just installed; `moveSettling` keeps one
// that just arrived or failed to move.
const SETTLE_MS = 10 * 60_000;

/**
 * Why a thread must move before its next turn, or undefined when it stays (schnau/t3code#190,
 * 2026-12-04): a move happens only where the turn would otherwise wait. A live provider session
 * costs the host nothing more, so it moves only off a host past its memory-pressure limit or
 * draining for a release.
 */
export function turnMoveReason(input: {
  readonly now: number;
  readonly label: string;
  readonly createdAt: number;
  readonly sessionLive: boolean;
  readonly load: AgentLoad;
}): string | undefined {
  if (input.now - input.createdAt < SETTLE_MS) return undefined;
  if (input.load.updating === true) return `${input.label} is updating`;
  const pressured = memoryPressureNote(input.load.resources);
  if (pressured !== null) return `${input.label} ${pressured}`;
  if (input.sessionLive) return undefined;
  const room = freeAgentSlots(input.load);
  return room.slots >= 1 ? undefined : `${input.label} ${room.note ?? "has no room"}`;
}
