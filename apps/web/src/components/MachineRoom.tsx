import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PlacementCandidate } from "@t3tools/contracts/placement";
import { useGT } from "gt-react";

/** The memory a machine has left for agents, where it reports a limit. */
export function MachineRoom({ candidate }: { candidate: PlacementCandidate | undefined }) {
  const gt = useGT();
  const memory = candidate?.agentMemory;
  if (memory === undefined) return null;
  return (
    <span className="shrink-0 text-muted-foreground tabular-nums">
      {gt({
        context: "memory a machine has left for agents",
      })`${{ free: (Math.max(0, memory.limitBytes - memory.usedBytes) / 1024 ** 3).toFixed(1) }} GiB free`}
    </span>
  );
}

/** Room left for agents, and why Auto would pass the machine over now (the server's words). */
export function MachineCapacity({
  candidates,
  environmentId,
}: {
  candidates: readonly PlacementCandidate[] | undefined;
  environmentId: EnvironmentId;
}) {
  const candidate = candidates?.find((each) => each.environmentId === environmentId);
  if (candidate === undefined) return null;
  return (
    <>
      <MachineRoom candidate={candidate} />
      {candidate.admissible || candidate.note === null ? null : (
        <span className="min-w-0 truncate text-muted-foreground">{candidate.note}</span>
      )}
    </>
  );
}
