import type { ThreadPlacement } from "@t3tools/contracts/placement";
import { useGT } from "gt-react";
import { MachineRoom } from "../MachineRoom";
import { Badge } from "../ui/badge";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";

/** Where placement started the thread and why, with every machine it weighed. */
export function ThreadPlacementChip({ placement }: { placement: ThreadPlacement }) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger nativeButton={false} render={<Badge variant="outline" size="sm" />}>
        {placement.label}
      </PopoverTrigger>
      <PopoverPopup align="start" width="md">
        <PopoverTitle>{gt`Placed on ${{ machine: placement.label }}`}</PopoverTitle>
        <p className="text-caption text-muted-foreground">
          {gt`${{ machine: placement.decidedBy.label }} chose it: ${{ reason: placement.reason }}.`}
        </p>
        {placement.candidates.length > 0 ? (
          <ul className="mt-2 flex flex-col gap-1 text-caption">
            {placement.candidates.map((candidate) => (
              <li key={candidate.environmentId} className="flex justify-between gap-3">
                <span className="flex min-w-0 gap-1.5">
                  <span className={candidate.admissible ? "" : "text-muted-foreground"}>
                    {candidate.label}
                  </span>
                  {candidate.note ? (
                    <span className="text-muted-foreground">{candidate.note}</span>
                  ) : null}
                </span>
                <span className="flex shrink-0 gap-1.5 text-muted-foreground tabular-nums">
                  <MachineRoom candidate={candidate} />
                  {candidate.admissible
                    ? gt({
                        context: "free agent slots on a machine",
                      })`${{ count: Math.floor(candidate.slots) }} free`
                    : gt({ context: "a machine has no free agent slots" })`no room`}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
