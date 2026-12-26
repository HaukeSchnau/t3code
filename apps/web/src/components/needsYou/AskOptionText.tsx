import type { ThreadAskOption } from "@t3tools/contracts/threadAsks";
import { useGT } from "gt-react";
import { Badge } from "../ui/badge";

/** An ask's option inside its button: the label, whether the agent recommends it, what it means. */
export function AskOptionText({ option }: { readonly option: ThreadAskOption }) {
  const gt = useGT();
  return (
    <span className="flex min-w-0 flex-col items-start text-start">
      <span className="flex flex-wrap items-center gap-x-2 text-body">
        {option.label}
        {option.recommended === true ? <Badge variant="info">{gt`Recommended`}</Badge> : null}
      </span>
      {option.description === undefined ? null : (
        <span className="text-caption text-dim-foreground">{option.description}</span>
      )}
    </span>
  );
}
