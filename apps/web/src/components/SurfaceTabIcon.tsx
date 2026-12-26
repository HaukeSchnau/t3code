import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { faviconUrlForOrigin } from "@t3tools/shared/favicon";
import * as Atom from "effect/reactivity/Atom";
import { mSource, useMessages } from "gt-react";
import { surfaceTabTitle } from "../layout/surfaceTabLabels";
import {
  Bot,
  FileDiff,
  Files,
  FileText,
  Globe2,
  MessagesSquare,
  Smartphone,
  TerminalSquare,
  WorkflowIcon,
} from "lucide-react";
import { AndroidIcon, AppleIcon } from "~/components/Icons";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { useThreadPreviewState, type DesktopPreviewOverlay } from "~/previewStateStore";
import type { RightPanelSurface } from "~/rightPanelStore";
import { useProjects, useServerConfigs } from "~/state/entities";
import { environmentThreadShells } from "~/state/threads";
import {
  pullRequestEnvironment,
  pullRequestObservationReference,
  useHasSavedPullRequestSummary,
  useSharedPullRequestSummary,
} from "~/state/pullRequests";
import type { MessageResolver } from "~/i18n/messages";
import { issueEnvironment } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { IssueGlyph, issueStatePresentation } from "./issue/issuePresentation";
import { PierreEntryIcon } from "./chat/PierreEntryIcon";
import { FaviconImage } from "./preview/PreviewFaviconIcon";
import { resolvePullRequestReferenceHost } from "./pullRequest/pullRequestDetail.logic";
import { resolvePullRequestState } from "./pullRequest/pullRequestPresentation";

interface PullRequestTabStatus {
  projectId: string;
  repository: string;
  number: number;
  state: PullRequestState;
  isDraft: boolean;
}

export type PullRequestTabStatusSeed = Pick<PullRequestTabStatus, "state" | "isDraft">;

export function surfaceTitle(
  surface: RightPanelSurface,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
  terminalLabelsById: ReadonlyMap<string, string>,
  resolve: MessageResolver = mSource,
): string {
  return surfaceTabTitle(
    surface,
    surface.kind === "preview" && surface.resourceId ? sessions[surface.resourceId] : null,
    surface.kind === "terminal" ? terminalLabelsById.get(surface.activeTerminalId) : undefined,
    resolve,
  );
}

function PreviewFavicon({ capturedUrl, url }: { capturedUrl: string | null; url: string | null }) {
  const publicProviderUrl = faviconUrlForOrigin(url, 32);
  return (
    <FaviconImage
      sources={[capturedUrl, publicProviderUrl]}
      fallback={<Globe2 className="size-3.5 shrink-0" />}
      className="size-3.5 shrink-0 rounded-sm object-contain"
    />
  );
}

function sameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

export function previewFaviconOf(
  surface: RightPanelSurface,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
  desktopByTabId: Readonly<Record<string, DesktopPreviewOverlay>>,
): { url: string | null; capturedUrl: string | null } {
  const snapshot =
    surface.kind === "preview" && surface.resourceId ? sessions[surface.resourceId] : null;
  const url = !snapshot || snapshot.navStatus._tag === "Idle" ? null : snapshot.navStatus.url;
  const favicon = snapshot ? (desktopByTabId[snapshot.tabId]?.favicon ?? null) : null;
  const capturedUrl = favicon && url && sameOrigin(favicon.pageUrl, url) ? favicon.dataUrl : null;
  return { url, capturedUrl };
}

export function SurfaceIcon({
  surface,
  previewUrl,
  previewCapturedUrl,
  theme,
  environmentId,
  pullRequestStatusSeed,
}: {
  surface: RightPanelSurface;
  previewUrl: string | null;
  previewCapturedUrl: string | null;
  theme: "light" | "dark";
  environmentId: EnvironmentId | null;
  pullRequestStatusSeed: PullRequestTabStatusSeed | undefined;
}) {
  switch (surface.kind) {
    case "preview":
      return <PreviewFavicon capturedUrl={previewCapturedUrl} url={previewUrl} />;
    case "diff":
      return (
        <FileDiff className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />
      );
    case "files":
      return (
        <Files className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />
      );
    case "file":
      return (
        <PierreEntryIcon
          pathValue={surface.relativePath}
          kind="file"
          theme={theme}
          className="size-3.5"
        />
      );
    case "artifact":
      return (
        <FileText className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />
      );
    case "terminal":
      return (
        <TerminalSquare className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />
      );
    case "pull-request":
      return (
        <PullRequestSurfaceIcon
          surface={surface}
          environmentId={environmentId}
          seed={pullRequestStatusSeed}
        />
      );
    case "issue":
      return <IssueSurfaceIcon surface={surface} environmentId={environmentId} />;
    case "pull-requests":
      return (
        <PullRequestGlyph.link className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />
      );
    case "subagents":
      return <Bot className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />;
    case "thread":
      return <SideChatTabIcon environmentId={environmentId} threadId={surface.threadId} />;
    case "linked-thread":
      return (
        <MessagesSquare className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />
      );
    case "workflow-run":
      return (
        <WorkflowIcon className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />
      );
    case "device":
      return surface.target?.platform === "ios" ? (
        <AppleIcon className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />
      ) : surface.target?.platform === "android" ? (
        <AndroidIcon className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />
      ) : (
        <Smartphone className="size-3.5 shrink-0 group-data-[active-tab=true]/tab:text-foreground" />
      );
  }
}

/** What a side chat tab's dot shows and its title's accessible name says. */
function sideChatTabState(shell: EnvironmentThreadShell | null) {
  if (shell === null) return null;
  if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") {
    return "needs approval";
  }
  if (shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input") {
    return "needs input";
  }
  return threadRuntimeIsActive(shell.runtime) ? "running" : null;
}

const NO_THREAD_SHELL = Atom.make<EnvironmentThreadShell | null>(null);

// Static dots: a side chat tab can stay open for a whole run.
function SideChatTabIcon(props: { environmentId: EnvironmentId | null; threadId: ThreadId }) {
  const state = useAtomValue(
    props.environmentId === null
      ? NO_THREAD_SHELL
      : environmentThreadShells.quietThreadShellAtom(
          scopeThreadRef(props.environmentId, props.threadId),
        ),
    sideChatTabState,
  );
  return (
    <>
      <MessagesSquare className="size-3.5 shrink-0" />
      {state === null ? null : (
        <span
          className={cn(
            "absolute -top-0.5 -right-0.5 size-1.5 rounded-full",
            state === "running" ? "bg-muted-foreground" : "bg-info",
          )}
          aria-hidden
        />
      )}
    </>
  );
}

function PullRequestSurfaceIcon({
  surface,
  environmentId,
  seed,
}: {
  surface: Extract<RightPanelSurface, { kind: "pull-request" }>;
  environmentId: EnvironmentId | null;
  seed: PullRequestTabStatusSeed | undefined;
}) {
  const resolvedEnvironmentId =
    (surface.environmentId as EnvironmentId | undefined) ?? environmentId;
  const m = useMessages();
  const projects = useProjects();
  const project = projects.find(
    (entry) => entry.environmentId === resolvedEnvironmentId && entry.id === surface.projectId,
  );
  const configs = useServerConfigs();
  const capabilities =
    resolvedEnvironmentId === null
      ? undefined
      : configs.get(resolvedEnvironmentId)?.environment.capabilities;
  const reference = resolvePullRequestReferenceHost(
    {
      projectId: surface.projectId as ProjectId,
      ...(capabilities !== undefined && surface.host ? { host: surface.host } : {}),
      repository: surface.repository,
      number: surface.number,
    },
    capabilities === undefined ? undefined : project?.repositoryIdentity,
  );
  const observationReference = pullRequestObservationReference(
    reference,
    project?.repositoryIdentity,
  );
  const hasLinkedSnapshot = useHasSavedPullRequestSummary(
    resolvedEnvironmentId,
    observationReference,
  );
  useEnvironmentQuery(
    resolvedEnvironmentId === null || capabilities === undefined || hasLinkedSnapshot
      ? null
      : pullRequestEnvironment.detail({
          environmentId: resolvedEnvironmentId,
          input: { ...reference, allowStale: false },
        }),
  );
  const summary = useSharedPullRequestSummary(
    resolvedEnvironmentId,
    capabilities === undefined ? null : reference,
    { restoreDetail: true },
  );
  const status = summary ?? seed ?? null;
  if (status === null) {
    return <PullRequestGlyph.pullRequest className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  const presentation = resolvePullRequestState(
    {
      state: status.state,
      isDraft: status.isDraft ?? seed?.isDraft ?? false,
    },
    m,
  );
  return <presentation.Icon className={cn("size-3.5 shrink-0", presentation.toneClassName)} />;
}

function IssueSurfaceIcon({
  surface,
  environmentId,
}: {
  surface: Extract<RightPanelSurface, { kind: "issue" }>;
  environmentId: EnvironmentId | null;
}) {
  const resolvedEnvironmentId =
    (surface.environmentId as EnvironmentId | undefined) ?? environmentId;
  const detail = useEnvironmentQuery(
    resolvedEnvironmentId === null
      ? null
      : issueEnvironment.detail({
          environmentId: resolvedEnvironmentId,
          input: {
            projectId: surface.projectId as ProjectId,
            tracker: surface.tracker as IssueTrackerKind,
            ...(surface.host ? { host: surface.host } : {}),
            scope: surface.scope,
            key: surface.key,
          },
        }),
  ).data;
  if (!detail) {
    return <IssueGlyph.issue className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  const presentation = issueStatePresentation(detail.state);
  return <presentation.Icon className={cn("size-3.5 shrink-0", presentation.toneClassName)} />;
}

export function ThreadSurfaceTabIcon({
  threadRef,
  surface,
}: {
  threadRef: ScopedThreadRef;
  surface: RightPanelSurface;
}) {
  const { sessions, desktopByTabId } = useThreadPreviewState(threadRef);
  const { resolvedTheme } = useTheme();
  const favicon = previewFaviconOf(surface, sessions, desktopByTabId);
  return (
    <SurfaceIcon
      surface={surface}
      previewUrl={favicon.url}
      previewCapturedUrl={favicon.capturedUrl}
      theme={resolvedTheme}
      environmentId={threadRef.environmentId}
      pullRequestStatusSeed={undefined}
    />
  );
}
