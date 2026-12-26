import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

/**
 * Middle rows stay square; the first and last follow the card's corners, so a search pulse ring on
 * them stays concentric with the card.
 */
export const SETTINGS_ROW_DIVIDERS =
  "*:not-first:border-t *:not-first:border-divider [&>[data-slot=settings-row]]:rounded-none [&>[data-slot=settings-row]:first-child]:rounded-t-card [&>[data-slot=settings-row]:last-child]:rounded-b-card";

export function SettingsGroup({
  variant = "grouped",
  divided = true,
  className,
  ...props
}: ComponentProps<"div"> & {
  variant?: "grouped" | "plain";
  divided?: boolean;
}) {
  return (
    <div
      data-slot="settings-group"
      {...props}
      className={cn(
        "relative overflow-visible text-foreground",
        variant === "grouped" ? "rounded-card surface-card-settings" : "space-y-1",
        variant === "grouped" && divided && SETTINGS_ROW_DIVIDERS,
        className,
      )}
    />
  );
}
