import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, ServerIcon } from "lucide-react";
import { useId, useState } from "react";

import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";

export function SidebarEnvironmentFilter(props: {
  readonly label: string;
  readonly selectedCount: number;
  readonly environments: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }[];
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly onChange: (excludedIds: ReadonlySet<EnvironmentId>) => void;
}) {
  const gt = useGT();
  const allSelected = props.selectedCount === props.environments.length;
  const [expanded, setExpanded] = useState(!allSelected);
  const panelId = useId();

  return (
    <div className="shrink-0 border-t border-divider p-1">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((value) => !value)}
        className="w-full justify-start"
      >
        <ServerIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span dir="auto" className="min-w-0 flex-1 truncate text-start">
          {props.label}
        </span>
        {expanded ? (
          <ChevronUpIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        )}
      </Button>
      {expanded ? (
        <div
          id={panelId}
          role="group"
          aria-label={gt`Filter environments`}
          className="max-h-[min(14rem,calc(var(--available-height)-10rem))] overflow-y-auto"
        >
          <label className="flex min-h-8 cursor-pointer items-center gap-2 rounded-item px-2 py-1 text-body hover:surface-ghost-hover sm:min-h-7">
            <Checkbox
              checked={allSelected}
              indeterminate={!allSelected && props.selectedCount > 0}
              onCheckedChange={(checked) =>
                props.onChange(
                  checked
                    ? new Set()
                    : new Set([
                        ...props.excludedEnvironmentIds,
                        ...props.environments.map((environment) => environment.environmentId),
                      ]),
                )
              }
            />
            <span>{gt`All environments`}</span>
          </label>
          {props.environments.map((environment) => (
            <label
              key={environment.environmentId}
              className="flex min-h-8 cursor-pointer items-center gap-2 rounded-item px-2 py-1 text-body hover:surface-ghost-hover sm:min-h-7"
            >
              <Checkbox
                checked={!props.excludedEnvironmentIds.has(environment.environmentId)}
                onCheckedChange={(checked) => {
                  const next = new Set(props.excludedEnvironmentIds);
                  if (checked) next.delete(environment.environmentId);
                  else next.add(environment.environmentId);
                  props.onChange(next);
                }}
              />
              <EnvironmentMachineIcon
                aria-hidden
                kind={props.machineByEnvironmentId.get(environment.environmentId) ?? "server"}
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span dir="auto" className="min-w-0 flex-1 truncate">
                {environment.label}
              </span>
              {environment.environmentId === props.primaryEnvironmentId ? (
                <span className="text-meta text-muted-foreground">{gt`This machine`}</span>
              ) : null}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  );
}
