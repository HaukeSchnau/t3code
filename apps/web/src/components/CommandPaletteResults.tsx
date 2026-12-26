import { startPaletteThreadDrag } from "./CommandPalette.drag";
import { useLegendListRef } from "~/hooks/useLegendListRef";
import { useStableCallback } from "~/hooks/useStableCallback";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { ChevronRightIcon } from "lucide-react";
import { type ComponentProps, memo, type RefObject, useState, type ReactNode } from "react";
import { T } from "gt-react";
import { createStore, useStore } from "zustand";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { shortcutLabelForCommand } from "../keybindings";
import {
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteRow,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import {
  CommandCollection,
  CommandGroup,
  CommandGroupLabel,
  CommandItem,
  CommandList,
  CommandListHeading,
  CommandListVirtualized,
  CommandShortcut,
} from "./ui/command";
import { getVirtualizedScrollFadeClassName } from "./ui/scroll-area";
import { ProjectPinButton } from "./ProjectPinButton";
import { Spinner } from "./ui/spinner";
import { SearchMatchHintLine, ThreadSearchMatchExcerpt } from "./ThreadSearchMatch";
import { MENU_ROW_TEXT_CLASS } from "./ui/menu-row-text";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

type CommandPaletteResultItem = CommandPaletteActionItem | CommandPaletteSubmenuItem;

/** Kept outside React state so moving the highlight renders two rows, not the whole palette. */
export const createPaletteHighlight = () => createStore(() => ({ value: null as string | null }));

type PaletteHighlight = ReturnType<typeof createPaletteHighlight>;

interface CommandPaletteResultsProps {
  emptyStateMessage?: string;
  groups: ReadonlyArray<CommandPaletteGroup>;
  highlightedItemValue?: string | null;
  isActionsOnly: boolean;
  keybindings: ResolvedKeybindingsConfig;
  onExecuteItem: (item: CommandPaletteResultItem) => void;
  pendingItemValue?: string | null;
}

function CommandPaletteEmptyState(props: { emptyStateMessage?: string; isActionsOnly: boolean }) {
  return (
    <div className="py-10 text-center text-sm text-muted-foreground">
      {props.emptyStateMessage ??
        (props.isActionsOnly ? (
          <T>No matching actions.</T>
        ) : (
          <T>No matching commands, projects, or threads.</T>
        ))}
    </div>
  );
}

export function CommandPaletteResults(props: CommandPaletteResultsProps) {
  if (props.groups.length === 0) {
    return <CommandPaletteEmptyState {...props} />;
  }

  return (
    <CommandList>
      {props.groups.map((group) => (
        <CommandGroup items={group.items} key={group.value}>
          {group.label ? <CommandGroupLabel>{group.label}</CommandGroupLabel> : null}
          <CommandCollection>
            {(item) =>
              item.disabled ? (
                <DisabledCommandPaletteResultRow item={item} key={item.value} />
              ) : (
                <CommandPaletteResultRow
                  item={item}
                  key={item.value}
                  keybindings={props.keybindings}
                  isActive={props.highlightedItemValue === item.value}
                  onExecuteItem={props.onExecuteItem}
                />
              )
            }
          </CommandCollection>
        </CommandGroup>
      ))}
    </CommandList>
  );
}

export function scrollCommandPaletteRowIntoView(
  list: LegendListRef | null,
  rowIndex: number,
  isFirstItem: boolean,
) {
  if (isFirstItem) {
    void list?.scrollToOffset({ offset: 0, animated: false });
    return;
  }
  void list?.scrollIndexIntoView({
    index: rowIndex,
    animated: false,
    viewportMargin: { start: 24, end: 24 },
  });
}

// Keeps a mounted row's old data when it shows the same item, so typing re-renders only the
// rows whose item or position changed.
function commandPaletteRowsAreEqual(previous: CommandPaletteRow, next: CommandPaletteRow) {
  if (previous.kind === "label" || next.kind === "label") {
    return (
      previous.kind === "label" &&
      next.kind === "label" &&
      previous.label === next.label &&
      previous.first === next.first
    );
  }
  return previous.item === next.item && previous.itemIndex === next.itemIndex;
}

interface CommandPaletteVirtualizedResultsProps extends Omit<
  CommandPaletteResultsProps,
  "groups" | "highlightedItemValue"
> {
  highlight: PaletteHighlight;
  /** Shows the first row as active until the user highlights one, matching what Enter runs. */
  highlightsFirstRow: boolean;
  rows: ReadonlyArray<CommandPaletteRow>;
  listRef: RefObject<LegendListRef | null>;
  onHoverItem?: (value: string) => void;
}

/** Pass flat items with virtualized to Command, scroll highlights via listRef, and handle Enter for
 * unmounted rows. */
export function CommandPaletteVirtualizedResults(props: CommandPaletteVirtualizedResultsProps) {
  const { listRef } = props;
  // The palette rebuilds its handler every render; a stable one keeps rows from re-rendering.
  const onExecuteItem = useStableCallback(props.onExecuteItem);
  const onHoverItem = useStableCallback((value: string) => props.onHoverItem?.(value));
  const [scrollFade, setScrollFade] = useState({ top: false, bottom: false });
  const updateScrollFade = () => {
    const metrics = listRef.current?.getState();
    if (!metrics) return;
    const top = !metrics.isAtStart;
    const bottom = !metrics.isAtEnd;
    setScrollFade((current) =>
      current.top === top && current.bottom === bottom ? current : { top, bottom },
    );
  };
  const scrollRef = useLegendListRef(listRef, updateScrollFade);
  // Kept rows re-render only when this changes, so it holds everything rows read besides their
  // item and the highlight, which each row subscribes to.
  const rowInputs = {
    keybindings: props.keybindings,
    pendingItemValue: props.pendingItemValue,
    highlightsFirstRow: props.highlightsFirstRow,
  };

  if (props.rows.length === 0) {
    return <CommandPaletteEmptyState {...props} />;
  }

  return (
    <CommandListVirtualized>
      <LegendList<CommandPaletteRow>
        ref={scrollRef}
        data={props.rows}
        initialScrollOffset={0}
        keyExtractor={(row) => row.key}
        itemsAreEqual={commandPaletteRowsAreEqual}
        getItemType={(row) => row.kind}
        extraData={rowInputs}
        renderItem={({ item: row }) =>
          row.kind === "label" ? (
            <div className={row.first ? undefined : "pt-1.5"}>
              <CommandListHeading>{row.label}</CommandListHeading>
            </div>
          ) : row.itemIndex === null ? (
            <DisabledCommandPaletteResultRow item={row.item} />
          ) : (
            <HighlightableResultRow
              index={row.itemIndex}
              item={row.item}
              keybindings={props.keybindings}
              highlight={props.highlight}
              isDefault={props.highlightsFirstRow && row.itemIndex === 0}
              isPending={props.pendingItemValue === row.item.value}
              onExecuteItem={onExecuteItem}
              onHoverItem={onHoverItem}
            />
          )
        }
        estimatedItemSize={34}
        drawDistance={400}
        onLayout={updateScrollFade}
        onScroll={updateScrollFade}
        onReady={updateScrollFade}
        // Legend counts style padding (not class padding) in its size, end state and row positions.
        style={{ paddingTop: 8, paddingBottom: 8 }}
        contentContainerClassName="px-1.5"
        className={cn(
          "min-h-0 scroll-py-6 overflow-x-hidden overscroll-y-contain [&::-webkit-scrollbar-track]:my-2",
          getVirtualizedScrollFadeClassName(scrollFade),
        )}
      />
    </CommandListVirtualized>
  );
}

/** `firstLine` pins the icon to the title line of a two-line row instead of centering it on both. */
export function CommandPaletteTitleIcon(props: { children: ReactNode; firstLine?: boolean }) {
  return (
    <span
      className={cn(
        "flex h-5 shrink-0 items-center [&_svg]:size-3.5",
        props.firstLine && "self-start",
      )}
    >
      {props.children}
    </span>
  );
}

function PrefixedTitle({ prefix, name }: { prefix: string; name: string }) {
  return (
    <span className="flex min-w-0" dir={textDirection(prefix)}>
      <span className="max-w-full shrink-0 truncate whitespace-pre">{prefix}</span>
      <bdi className="truncate" dir={textDirection(name)}>
        {name}
      </bdi>
    </span>
  );
}

function CommandPaletteTitle({
  item,
}: {
  item: Pick<CommandPaletteActionItem | CommandPaletteSubmenuItem, "title" | "titlePrefix">;
}) {
  const { title, titlePrefix } = item;
  if (typeof title === "string" && titlePrefix) {
    return <PrefixedTitle prefix={titlePrefix} name={title.slice(titlePrefix.length)} />;
  }
  return (
    <span className="truncate" dir={typeof title === "string" ? textDirection(title) : undefined}>
      {title}
    </span>
  );
}

/**
 * Project and environment for a thread row whose second line shows a message
 * snippet or match hint instead, so similar rows can still be told apart.
 */
function ThreadRowContext({
  item,
}: {
  item: CommandPaletteActionItem | CommandPaletteSubmenuItem;
}) {
  if (!item.threadSearch || !(item.threadContentMatch || item.matchHint)) return null;
  // A "Project: …" hint already names the project.
  const context = [item.threadSearch.projectTitle, item.threadSearch.environmentLabel].flatMap(
    (part) => (part && part !== item.matchHint?.text ? [part] : []),
  );
  const [primary] = context;
  return primary ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className="max-w-[45%] shrink-0 truncate text-dim-foreground text-caption outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <bdi dir={textDirection(primary)}>{primary}</bdi>
      </TooltipTrigger>
      <TooltipPopup>
        {context.map((part) => (
          <span className="block" dir={textDirection(part)} key={part}>
            {part}
          </span>
        ))}
      </TooltipPopup>
    </Tooltip>
  ) : null;
}

function DisabledCommandPaletteResultRow(props: { item: CommandPaletteResultItem }) {
  return (
    <div className="flex min-h-8 select-none items-center gap-2 rounded-control px-2 py-1.5 text-base opacity-64 sm:min-h-7 sm:text-sm">
      {/* A disabled row's description says why; keep all of it. */}
      <CommandPaletteRowContent item={props.item} descriptionBelow />
    </div>
  );
}

/** Icon, title (with optional description or thread match below it) and trailing title content. */
function CommandPaletteRowContent({
  item,
  descriptionBelow,
}: {
  item: CommandPaletteResultItem;
  descriptionBelow?: boolean;
}) {
  const title = (
    <>
      {item.titleLeadingContent}
      <CommandPaletteTitle item={item} />
    </>
  );
  const stacked =
    item.threadContentMatch || item.matchHint || (descriptionBelow ?? item.descriptionBelow);
  return (
    <>
      <CommandPaletteTitleIcon
        firstLine={Boolean(
          item.threadContentMatch || item.matchHint || (stacked && item.description),
        )}
      >
        {item.icon}
      </CommandPaletteTitleIcon>
      {item.description || item.threadContentMatch || item.matchHint ? (
        <span className={cn("flex min-w-0 flex-1", stacked ? "flex-col" : "items-center gap-2")}>
          <span
            className={cn(
              "flex min-w-0 items-center gap-1.5",
              MENU_ROW_TEXT_CLASS,
              "text-foreground in-data-[active=true]:text-strong-foreground",
            )}
          >
            {title}
            <ThreadRowContext item={item} />
          </span>
          {item.threadContentMatch ? (
            <ThreadSearchMatchExcerpt match={item.threadContentMatch} />
          ) : item.matchHint ? (
            <SearchMatchHintLine hint={item.matchHint} />
          ) : item.description ? (
            <span
              className={cn(
                "min-w-0 text-dim-foreground text-meta font-normal",
                !stacked && "max-w-[45%] shrink-0 truncate",
              )}
              dir={
                typeof item.description === "string" ? textDirection(item.description) : undefined
              }
            >
              {item.description}
            </span>
          ) : null}
        </span>
      ) : (
        <span
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1.5",
            MENU_ROW_TEXT_CLASS,
            "text-foreground in-data-[active=true]:text-strong-foreground",
          )}
        >
          {title}
        </span>
      )}
      {item.titleTrailingContent}
    </>
  );
}

const CommandPaletteResultRow = memo(function CommandPaletteResultRow(props: {
  index?: number;
  item: CommandPaletteResultItem;
  isActive: boolean;
  isPending?: boolean;
  keybindings: ResolvedKeybindingsConfig;
  onExecuteItem: (item: CommandPaletteResultItem) => void;
  onHoverItem?: (value: string) => void;
}) {
  // Terminal-only keys (splits) have no binding outside a terminal; show the terminal's.
  const shortcutLabel = props.item.shortcutCommand
    ? (shortcutLabelForCommand(
        props.keybindings,
        props.item.shortcutCommand,
        props.item.shortcutContext && { context: props.item.shortcutContext },
      ) ??
      shortcutLabelForCommand(props.keybindings, props.item.shortcutCommand, {
        context: { terminalFocus: true },
      }))
    : null;

  return (
    <CommandItem
      {...(props.index === undefined ? {} : { index: props.index })}
      value={props.item.value}
      active={props.isActive}
      aria-busy={props.isPending || undefined}
      {...(props.item.kind === "action" && props.item.checked !== undefined
        ? { "aria-checked": props.item.checked }
        : {})}
      onPointerDown={(event) => {
        if (props.item.threadRef) {
          startPaletteThreadDrag(
            event.nativeEvent,
            props.item.threadRef,
            props.item.searchTitle ??
              (typeof props.item.title === "string" ? props.item.title : "Thread"),
          );
        }
      }}
      // Base UI reports no hover on the row it already highlights, even if the user never chose it.
      onMouseMove={() => props.onHoverItem?.(props.item.value)}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={() => {
        props.onExecuteItem(props.item);
      }}
    >
      <CommandPaletteRowContent item={props.item} />
      {props.isPending ? (
        <span className="inline-flex shrink-0">
          <Spinner size="sm" tone="muted" />
        </span>
      ) : null}
      {props.item.kind === "action" && props.item.pin ? (
        <ProjectPinButton
          name={props.item.pin.name}
          pinned={props.item.pin.pinned}
          onToggle={props.item.pin.toggle}
          shortcutLabel={shortcutLabelForCommand(props.keybindings, "thread.pin")}
          active={props.isActive}
        />
      ) : null}
      {props.item.timestamp ? (
        <span className="min-w-12 shrink-0 text-right text-xs tabular-nums text-dim-foreground">
          {props.item.timestamp}
        </span>
      ) : null}
      {shortcutLabel ? <CommandShortcut>{shortcutLabel}</CommandShortcut> : null}
      {props.item.kind === "submenu" ? (
        <ChevronRightIcon className="-me-0.5 ms-auto size-3.5 shrink-0 text-dim-foreground" />
      ) : null}
    </CommandItem>
  );
});

function HighlightableResultRow({
  highlight,
  isDefault,
  ...row
}: Omit<ComponentProps<typeof CommandPaletteResultRow>, "isActive"> & {
  highlight: PaletteHighlight;
  isDefault: boolean;
}) {
  const isActive = useStore(highlight, ({ value }) =>
    value === null ? isDefault : value === row.item.value,
  );
  return <CommandPaletteResultRow {...row} isActive={isActive} />;
}
