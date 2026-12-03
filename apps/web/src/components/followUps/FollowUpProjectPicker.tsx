import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { T, useGT } from "gt-react";
import { MessageSquarePlusIcon } from "lucide-react";
import { useState } from "react";

import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { readNewThreadProject } from "~/lib/newThreadProject";
import { buildSidebarProjectPickerEntries } from "~/sidebarProjectGrouping";
import { useProjects } from "~/state/entities";
import { DraftProjectName } from "../chat/DraftProjectName";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "../ui/combobox";

interface PickerItem {
  readonly value: string;
  readonly label: string;
}

/** "Start a thread" for a follow-up whose origin project this client does not know. */
export function FollowUpProjectPicker(props: {
  readonly disabled: boolean;
  readonly onPick: (project: EnvironmentProject) => void;
  /** The trigger's label, "Start a thread" unless given. */
  readonly label?: string;
}) {
  const gt = useGT();
  const projects = useProjects();
  const projectGroups = useSidebarProjectGroups();
  const filter = useComboboxFilter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const entries = buildSidebarProjectPickerEntries({
    groups: pickableProjectGroups(projectGroups),
    preferredProjectRef: null,
  }).filter((entry) => !entry.group.isScratch);
  const entryByKey = new Map(entries.map((entry) => [entry.group.projectKey, entry] as const));
  const items: ReadonlyArray<PickerItem> = entries.map(({ group }) => ({
    value: group.projectKey,
    label: group.displayName,
  }));
  const search = query.trim();
  const filteredItems =
    search.length === 0
      ? items
      : items.filter((item) => filter.contains(item, search, (candidate) => candidate.label));
  return (
    <Combobox
      items={items}
      filteredItems={filteredItems}
      autoHighlight
      itemToStringLabel={(item: PickerItem) => item.label}
      isItemEqualToValue={(left: PickerItem, right: PickerItem) => left.value === right.value}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
      }}
      value={null}
      onValueChange={(item: PickerItem | null) => {
        if (!item) return;
        setOpen(false);
        const target = entryByKey.get(item.value)?.targetProject;
        const project = projects.find(
          (candidate) =>
            candidate.environmentId === target?.environmentId && candidate.id === target.id,
        );
        if (project) props.onPick(readNewThreadProject(project));
      }}
    >
      <ComboboxTrigger
        render={<Button size="sm" disabled={props.disabled || entries.length === 0} />}
      >
        <MessageSquarePlusIcon />
        {props.label ?? <T>Start a thread</T>}
      </ComboboxTrigger>
      <ComboboxPopup align="start" className="w-72 overflow-hidden">
        <ComboboxSearchInput
          aria-label={gt`Search projects`}
          placeholder={gt`Start it in which project?`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <ComboboxList>
          {(item: PickerItem) => {
            const entry = entryByKey.get(item.value);
            return (
              <ComboboxItem key={item.value} hideIndicator value={item}>
                {entry ? (
                  <ProjectFavicon project={entry.group} className="size-4 shrink-0" />
                ) : null}
                <span className="min-w-0 flex-1">
                  <DraftProjectName value={item.label} />
                </span>
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
