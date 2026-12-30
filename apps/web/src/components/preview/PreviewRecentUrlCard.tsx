import { useGT } from "gt-react";
import { X, History } from "lucide-react";
import { isValidHistoryTimestamp, type BrowserHistoryEntry } from "~/browserHistoryStore";
import { RelativeTime } from "~/components/RelativeTime";
import { textDirection } from "~/textDirection";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

interface Props {
  entry: BrowserHistoryEntry;
  disabled: boolean;
  onOpen: () => void;
  onRemove: () => void;
}

/** A plain history row: page title, then its address; the visit time is in the tooltip. */
export function PreviewRecentUrlCard({ entry, disabled, onOpen, onRemove }: Props) {
  const gt = useGT();
  const parsed = new URL(entry.url);
  const path = parsed.pathname === "/" ? "" : parsed.pathname;
  const label = `${parsed.host}${path}${parsed.search}${parsed.hash}`;
  const visitedAt = isValidHistoryTimestamp(entry.lastVisitedAt) ? (
    <RelativeTime timestamp={new Date(entry.lastVisitedAt).toISOString()} />
  ) : null;
  return (
    <div className="group relative flex w-full items-center">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={onOpen}
              disabled={disabled}
              className="flex h-8 w-full min-w-0 items-center gap-2.5 rounded-control px-2.5 pr-9 text-left hover:surface-ghost-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
            />
          }
        >
          <History aria-hidden className="size-3.25 shrink-0 text-dim-foreground" />
          {entry.title ? (
            <span
              dir={textDirection(entry.title)}
              className="min-w-0 shrink truncate text-body text-foreground"
            >
              {entry.title}
            </span>
          ) : null}
          <span
            dir="ltr"
            className={
              entry.title
                ? "min-w-0 flex-1 truncate text-caption text-dim-foreground"
                : "min-w-0 flex-1 truncate text-body text-foreground"
            }
          >
            {label}
          </span>
        </TooltipTrigger>
        <TooltipPopup>
          {visitedAt ? (
            <span className="flex flex-col gap-0.5">
              <span>{entry.url}</span>
              <span>{visitedAt}</span>
            </span>
          ) : (
            entry.url
          )}
        </TooltipPopup>
      </Tooltip>
      <button
        type="button"
        aria-label={gt`Remove ${{ url: label }} from history`}
        onClick={onRemove}
        className="absolute right-2 rounded-kbd p-1 text-muted-foreground opacity-0 pointer-coarse:opacity-100 hover:surface-ghost-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover:opacity-100"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
