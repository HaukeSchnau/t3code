import { ArrowLeftIcon, GiftIcon, AppWindowIcon, ListTodoIcon } from "lucide-react";
import type { ReactNode, PointerEvent as ReactPointerEvent } from "react";
import { T, useGT, useMessages } from "gt-react";
import { memo } from "react";
import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { isHomeDraftOpen } from "../../homeDraft";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { useWrappedUnopened } from "../../state/wrappedNotice";
import { cn } from "../../lib/utils";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { T3Wordmark } from "../T3Wordmark";
import {
  resolveEnvironmentIdentificationPillLabel,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
  useSidebarStageBackdropVariant,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { SidebarEnvironmentModeMenu } from "./SidebarEnvironmentModeMenu";
import { SidebarNeedsYouStalledWarning } from "./SidebarNeedsYouStalledWarning";
import { observeResize } from "../../lib/observeResize";
import { StatusDot } from "../ui/status-dot";
import { beginLayoutContentDrag } from "../../layout/layoutDrag";
import { useOpenLayoutPage } from "../../layout/pageNavigation";
import { WORKSPACE_PAGE_REGISTRY } from "../../layout/pageRegistry";
import { WORKSPACE_TAB_PAGE_KINDS, type WorkspaceTabPageKind } from "../../layout/pageRoutes";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const SIDEBAR_BRAND_OFFSET = "ml-[var(--workspace-titlebar-content-left)]";

// The pill yields first; the minimum always reserves both history buttons.
export function SidebarBrandWidthProbe({
  onWidthChange,
}: {
  onWidthChange: (width: number) => void;
}) {
  const observeWidth = (probe: HTMLDivElement) =>
    observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className={cn(SIDEBAR_BRAND_OFFSET, "flex gap-2")}>
        <SidebarBrandMark onBackdrop={false} />
        <div className="w-[calc(var(--workspace-titlebar-control-size)*2)]" />
      </div>
    </div>
  );
}

function SidebarBrand({ onBackdrop }: { onBackdrop: boolean }) {
  const gt = useGT();
  const router = useRouter();
  return (
    <Link
      aria-label={gt`T3 Code home`}
      className={cn(
        "pointer-events-auto relative z-10 hidden h-7 w-fit min-w-0 shrink-0 items-center overflow-hidden rounded-md outline-hidden ring-ring [-webkit-app-region:no-drag] focus-visible:ring-2 focus-visible:ring-inset md:flex",
        onBackdrop ? "text-white light:text-foreground" : "text-foreground",
      )}
      onClick={(event) => {
        // Modified clicks open another tab or window.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        // Home would replace itself with this same draft, leaving a duplicate Back stop.
        if (isHomeDraftOpen(router)) event.preventDefault();
      }}
      to="/"
    >
      <SidebarBrandMark onBackdrop={onBackdrop} />
    </Link>
  );
}

function SidebarBrandMark({ onBackdrop }: { onBackdrop: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-baseline gap-1 text-label tracking-tight">
      <T3Wordmark aria-label="T3" className="h-[1cap] w-auto shrink-0" />
      <span
        className={cn(
          "truncate [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1",
          onBackdrop ? "text-white/70 light:text-muted-foreground" : "text-muted-foreground",
        )}
      >
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
        {"Code"}
      </span>
    </span>
  );
}

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const backdropVariant = useSidebarStageBackdropVariant(environmentIdentificationMode);
  const gt = useGT();

  return (
    // The sidebar's share of the window chrome row, not a padded SidebarHeader.
    // Fixed controls sit over it; the inset content starts 4px under the row (pen s8qVFu).
    <div
      className={cn(
        "@container/sidebar-header relative flex h-(--workspace-chrome-row-height) shrink-0 flex-row items-center gap-2 pr-3 md:px-0",
        "md:group-data-[variant=inset]:-ms-(--workspace-sidebar-edge-inset) md:group-data-[variant=inset]:mb-[calc(--spacing(1)-var(--sidebar-content-inset))]",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      {/* Match the fixed control's inset inside the sheet's safe area. */}
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant={backdropVariant ? "media-navigation" : "ghost"}
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5 md:hidden">
        <SidebarStagePill className="ml-1 hidden @[15rem]/sidebar-header:flex" />
      </div>
    </div>
  );
});

export function SidebarChromeBrand({ onBackdrop }: { onBackdrop: boolean }) {
  return (
    <div className="-ml-px flex h-7 flex-wrap content-start items-center gap-x-2 overflow-hidden pl-(--workspace-titlebar-control-gap) pr-2">
      <SidebarBrand onBackdrop={onBackdrop} />
      <SidebarStagePill />
    </div>
  );
}

function SidebarStagePill({ className }: { className?: string }) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;
  return pillLabel ? (
    <div className={cn("flex h-7 shrink-0 items-center", className)}>
      <Badge data-environment-identification="pill" size="sm" variant="secondary">
        {pillLabel}
      </Badge>
    </div>
  ) : null;
}

// The footer uses 32px icon-only controls with 16px glyphs (pen C0J52w).
function SidebarUtilityItem({
  icon,
  label,
  onClick,
  onPointerDown,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  onPointerDown?: ((event: ReactPointerEvent) => void) | undefined;
}) {
  return (
    // Shrinks only when the footer row runs out of room.
    <SidebarHeaderIconButton
      label={label}
      size="footer"
      className="min-w-0 shrink"
      onClick={onClick}
      onPointerDown={onPointerDown}
    >
      {icon}
    </SidebarHeaderIconButton>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const openLayoutPage = useOpenLayoutPage();
  const gt = useGT();
  const messages = useMessages();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const isWrappedUnopened = useWrappedUnopened();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const pageAvailable: Record<WorkspaceTabPageKind, boolean> = {
    "pull-requests": usePullRequestsSupported() && !hiddenEntries.includes("pullRequests"),
    issues: useIssuesSupported() && !hiddenEntries.includes("issues"),
    workflows: useWorkflowEnvironmentIds().length > 0,
  };
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handlePageClick = (kind: WorkspaceTabPageKind) => {
    closeMobileSidebar();
    void openLayoutPage(kind);
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings", search: { pane: undefined } });
  };
  const handleFollowUpsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/follow-ups" });
  };
  const handlePagesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/pages" });
  };

  const handleUsageClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage" });
  };

  const handleWrappedClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/wrapped" });
  };

  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  return (
    // Keep room for undo and updates at the minimum sidebar width.
    <SidebarMenu className="flex-row items-center @max-[14.5rem]:has-[[data-host-pressure]]:[&_[data-size=icon]]:max-w-6">
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton size="control" onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>
              <T>Back</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        // Keep the utilities in the design's compact, icon-only row.
        <SidebarMenuItem className="min-w-0">
          <div className="flex min-w-0 gap-1">
            <SidebarUtilityItem
              icon={
                <>
                  <WORKSPACE_PAGE_REGISTRY.settings.Icon className="size-4" />
                  {hasMcpFailures ? (
                    <span className="absolute right-1 top-1 flex">
                      <StatusDot tone="warning" size="md" />
                    </span>
                  ) : null}
                </>
              }
              label={messages(WORKSPACE_PAGE_REGISTRY.settings.label)}
              onClick={handleSettingsClick}
            />
            {WORKSPACE_TAB_PAGE_KINDS.filter((kind) => pageAvailable[kind]).map((kind) => {
              const { Icon, label } = WORKSPACE_PAGE_REGISTRY[kind];
              return (
                <SidebarUtilityItem
                  key={kind}
                  icon={<Icon className="size-4" />}
                  label={messages(label)}
                  onClick={() => handlePageClick(kind)}
                  onPointerDown={(event) => beginLayoutContentDrag(event, { kind })}
                />
              );
            })}
            <SidebarUtilityItem
              icon={<ListTodoIcon className="size-4" />}
              label={gt`Follow-ups`}
              onClick={handleFollowUpsClick}
            />
            <SidebarUtilityItem
              icon={<AppWindowIcon className="size-4" />}
              label={gt({ context: "sidebar link to the list of pages agents published" })`Pages`}
              onClick={handlePagesClick}
            />
            {!hiddenEntries.includes("usage") ? (
              <SidebarUtilityItem
                icon={<WORKSPACE_PAGE_REGISTRY.usage.Icon className="size-4" />}
                label={messages(WORKSPACE_PAGE_REGISTRY.usage.label)}
                onClick={handleUsageClick}
              />
            ) : null}
            <SidebarUtilityItem
              icon={
                <>
                  <GiftIcon className="size-4" />
                  {isWrappedUnopened ? (
                    <span className="absolute right-1 top-1 flex">
                      <StatusDot tone="info" size="md" />
                    </span>
                  ) : null}
                </>
              }
              label={gt`Wrapped 2026`}
              onClick={handleWrappedClick}
            />
          </div>
        </SidebarMenuItem>
      )}
      {isOnUtilityPage ? null : <SidebarEnvironmentModeMenu />}
      <SidebarThreadUndoNotice />
      <SidebarHostPressureWarning />
      <SidebarUpdatePill />
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  isElectron,
}: {
  isElectron: boolean;
}) {
  return (
    <SidebarFooter className="@container">
      <SidebarNeedsYouStalledWarning />
      <SidebarProviderUpdatePill />
      <SidebarUpdateArchitectureWarning />
      <div className={cn(isElectron && "drag-region")}>
        <SidebarUtilityMenu />
      </div>
    </SidebarFooter>
  );
});
