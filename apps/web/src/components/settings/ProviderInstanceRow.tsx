import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useMessages } from "gt-react";
import { ArrowUpCircleIcon, InfoIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { ContentButton } from "../ui/button";
import { StatusDot, type StatusDotTone } from "../ui/status-dot";
import { Text } from "../ui/text";
import {
  type ProjectOverrideControl,
  providerInstanceView,
  ProviderTitleIcon,
} from "./ProviderInstanceParts";

const DOT_TONES = {
  success: "success",
  warning: "warning",
  danger: "danger",
  muted: "neutral",
} as const satisfies Record<string, StatusDotTone>;

/** A provider beside the open one: its version, and whether it is signed in and working. */
export function ProviderInstanceRow({
  instance,
  provider,
  projectOverride,
  isUpdateDispatching,
  selected,
  onSelect,
}: {
  readonly instance: ProviderInstanceConfig;
  readonly provider: ServerProvider | undefined;
  readonly projectOverride: Pick<ProjectOverrideControl, "effectiveEnabled" | "mixed"> | undefined;
  readonly isUpdateDispatching: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const m = useMessages();
  const { name, enabled, tone, summary, version, versionLabel, hasCompatibilityWarning } =
    providerInstanceView({ instance, provider, projectOverride, isUpdateDispatching }, m);
  // Next to a green dot, the plan alone says it is signed in.
  const plan = version.progress === null ? summary.account : undefined;
  const versionWarning = version.problem !== null || hasCompatibilityWarning;
  const versionNotice = version.problem ?? version.advisory?.title;
  const VersionIcon =
    version.problem === null && version.advisory?.checkFailed ? InfoIcon : ArrowUpCircleIcon;

  return (
    <div
      className={cn(
        "rounded-row",
        selected &&
          "surface-selected-soft forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
      )}
    >
      <ContentButton
        variant="inset-row-multiline"
        aria-current={selected ? "true" : undefined}
        onClick={onSelect}
      >
        {/* As wide as an icon with its initials badge, so every name starts at the same place. */}
        <span className={cn("flex w-6 shrink-0 justify-center", !enabled && "opacity-64")}>
          <ProviderTitleIcon instance={instance} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <Text
              variant="label"
              tone={!enabled ? "muted" : selected ? "strong" : "default"}
              truncate
              dir="auto"
            >
              {name}
            </Text>
            {versionLabel ? (
              <span className="max-w-24 shrink-0 truncate text-meta text-dim-foreground tabular-nums">
                {versionLabel}
              </span>
            ) : null}
            {versionNotice ? (
              <>
                <VersionIcon
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0 self-center",
                    versionWarning ? "text-warning-foreground" : "text-muted-foreground",
                  )}
                />
                <span className="sr-only">{versionNotice}</span>
              </>
            ) : null}
          </span>
          <span className="flex items-center gap-1.5 text-meta text-muted-foreground">
            <StatusDot tone={DOT_TONES[tone]} />
            {plan ? (
              <>
                <span aria-hidden className="min-w-0 truncate">
                  {plan}
                </span>
                <span className="sr-only">{summary.headline}</span>
              </>
            ) : (
              <span className="min-w-0 truncate">{version.progress ?? summary.headline}</span>
            )}
          </span>
        </span>
      </ContentButton>
    </div>
  );
}
