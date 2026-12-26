import { threadMoveLine } from "@t3tools/client-runtime/state/thread-moves";
import type { ThreadMove } from "@t3tools/contracts/capsules";
import { useMessages } from "gt-react";
import { formatBytes } from "../../lib/formatBytes";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const VARIANT = {
  moving: "info",
  moved: "outline",
  failed: "error",
  arrived: "outline",
  shelved: "outline",
} as const;

/** A world thread's move or shelve in its header: the step while it moves, the outcome after. */
export function ThreadMoveChip({ move }: { readonly move: ThreadMove }) {
  const messages = useMessages();
  const line = threadMoveLine(move, formatBytes, messages);
  if (line === null) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge
            variant={VARIANT[line.state]}
            size="sm"
            className="min-w-0 max-w-80 shrink"
            data-thread-move={line.state}
          />
        }
      >
        <span className="truncate">{line.text}</span>
        {line.state === "moving" && line.detail !== null ? (
          <span className="shrink-0 opacity-70">{line.detail}</span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="bottom" className="max-w-96 whitespace-pre-line">
        {line.detail === null ? line.text : `${line.text}\n${line.detail}`}
      </TooltipPopup>
    </Tooltip>
  );
}
