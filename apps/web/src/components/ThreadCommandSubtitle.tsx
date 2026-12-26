import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useGT } from "gt-react";

export type ThreadCommandSubtitleVariant =
  | "favicon-workspace-harness"
  | "favicon-workspace"
  | "favicon-branch-harness";

export const COMMAND_PALETTE_META_ICON_CLASS = "size-3 shrink-0 text-muted-foreground/70";

export function ThreadCommandSubtitle(props: {
  project: ProjectFaviconProject | null;
  projectIconFallbacks: ReadonlyArray<ProjectFaviconProject>;
  projectTitle: string | null;
  environmentLabel?: string | null;
  branch: string | null;
  worktreePath: string | null;
  isCurrent: boolean;
  driverKind?: ProviderDriverKind | null;
  providerDisplayName?: string | null;
  acpRegistryAgentId?: string | undefined;
  acpRegistryIconUrl?: string | undefined;
  variant?: ThreadCommandSubtitleVariant;
  className?: string;
}) {
  const gt = useGT();
  const label =
    props.projectTitle?.trim() ||
    props.environmentLabel?.trim() ||
    props.branch?.trim() ||
    gt`Thread`;
  const details = [
    props.environmentLabel,
    props.branch,
    props.providerDisplayName,
    props.isCurrent ? gt`Current thread` : null,
  ].flatMap((part) => (part && part !== label ? [part] : []));
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className={cn(
              "inline-flex min-w-0 max-w-full items-center gap-1 text-meta text-muted-foreground",
              props.className,
            )}
          />
        }
      >
        {props.project ? (
          <ProjectFavicon
            project={props.project}
            fallbackProjects={props.projectIconFallbacks}
            className="size-3 shrink-0"
          />
        ) : null}
        <span className="truncate" dir={textDirection(label)}>
          {label}
        </span>
      </TooltipTrigger>
      <TooltipPopup>
        <span className="block" dir={textDirection(label)}>
          {label}
        </span>
        {details.map((part) => (
          <span className="block" dir={textDirection(part)} key={part}>
            {part}
          </span>
        ))}
      </TooltipPopup>
    </Tooltip>
  );
}
