import type { ProviderMentionSkill } from "@t3tools/client-runtime/providerSkills";
import type { ToolCallDiffTarget } from "../../diffPanelStore";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ThreadRunSummary } from "@t3tools/client-runtime/state/models";
import {
  type RuntimeRequestId,
  type EnvironmentId,
  type MessageId,
  type RunAttemptId,
  type RunId,
  type TurnItemId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type {
  ResponseContextRecord,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import type { WorkflowOpening } from "@t3tools/client-runtime/state/subagentRuntime";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { createContext, type MouseEvent, type ReactNode } from "react";
import { type LegendListRef } from "@legendapp/list/react";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import type { PendingApproval } from "../../session-logic";
import { type ChatFileAttachment } from "../../types";
import { type ExpandedImageItem, ExpandedImagePreview } from "./ExpandedImagePreview";
import { type AssistantCitationTarget } from "./AssistantCitationSource";
import {
  type MessagesTimelineRow,
  type WorkGroupScrollAnchor,
  type wakeUpsRailRows,
} from "./MessagesTimeline.logic";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { type ThreadAsk } from "@t3tools/contracts/threadAsks";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import type { HandoffTimelineRun } from "@t3tools/client-runtime/handoff";
import type { TurnItemDetailSource } from "../../state/queries";
import { type InlineReplyDraftStore } from "./inlineReplies";

/**
 * Where an expanded row reads an item's detail and a command's output. The owner's rows read them
 * from the environment; the guest page reads them through its own routes.
 */
export interface TurnItemSource {
  readonly detail: TurnItemDetailSource;
  /** Unset where output does not stream: a command row then shows the output its detail holds. */
  readonly commandOutput?: (target: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Atom.Atom<AsyncResult.AsyncResult<CommandOutputView, unknown>>;
}

export interface TimelineRowSharedState {
  onCiteAssistantText:
    | ((citation: AssistantCitation, sourceAnchor?: AssistantCitationSourceAnchor) => boolean)
    | undefined;
  onAskAssistantTextInSideChat: ((citation: AssistantCitation) => boolean) | undefined;
  citationRequest: AssistantCitationTarget | null;
  /** Absent hides "Reply", as in the guest view. */
  onReplyToResponse: ((response: ResponseContextRecord) => boolean) | undefined;
  listRef: React.RefObject<LegendListRef | null>;
  timestampFormat: TimestampFormat;
  routeThreadKey: string;
  threadRef: ScopedThreadRef | null;
  readAloudEnabled: boolean;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  workspaceRoot: string | undefined;
  /** Bare commands on this host run in cmd or PowerShell. */
  windowsHost?: boolean;
  /** The host's `windowsDrivePaths` capability; on `false` a prose `C:\x` is read aloud as written. */
  windowsDrivePaths?: boolean | undefined;
  skills: ReadonlyArray<ProviderMentionSkill>;
  inlineReplyStore: InlineReplyDraftStore | null;
  runs: ReadonlyArray<HandoffTimelineRun>;
  shownRunIds: ReadonlySet<RunId>;
  activeThreadEnvironmentId: EnvironmentId;
  onRevertToTurnCount: (targetTurnCount: number, messageId: MessageId) => void;
  onUseArtifactTemplate: (template: CodexArtifactTemplate) => void;
  onSendAppMessage:
    | ((text: string, context?: OrchestrationMessageContext) => Promise<void>)
    | undefined;
  onAppFullscreenChange: (rowId: string, fullscreen: boolean) => void;
  onRunShellCommand: ((command: string) => void) | undefined;
  findActive: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  displayThreadKey?: string;
  onOpenToolDiff: ((target: ToolCallDiffTarget) => void) | undefined;
  /**
   * Draws a published HTML visual. Unset, the row loads it from the environment; the guest page
   * loads it through its own route.
   */
  renderHtmlRender: ((row: Extract<TimelineRow, { kind: "html-render" }>) => ReactNode) | undefined;
  /** Unset, expanded rows read detail and command output from the environment. */
  turnItemSource: TurnItemSource | undefined;
  subagentRequests?: ReadonlyMap<ThreadId, "approval" | "user_input"> | undefined;
  onOpenThread: (
    threadId: OrchestrationV2TurnItem["threadId"],
    environmentId?: EnvironmentId,
    /** How the click asked to open a subagent or side chat; a plain click when absent. */
    intent?: SideThreadOpenIntent,
  ) => void;
  workflowOpening: WorkflowOpening | null;
  /** Absent in the guest view, which shows no lost question a reply answers. */
  threadAsks: ReadonlyArray<ThreadAsk> | undefined;
  /** Absent hides "Fork from this response", as in the guest view. */
  onForkFromRun:
    | ((input: { readonly sourceThreadId: ThreadId; readonly runId: RunId }) => Promise<void>)
    | undefined;
  onToggleTurnFold: (runId: RunId) => void;
  onToggleAttemptFold: (attemptId: RunAttemptId) => void;
  onFileOpen: (attachment: ChatFileAttachment) => void;
  onFileDownload: (attachment: ChatFileAttachment) => void;
  openPullRequest: (event: MouseEvent<HTMLElement>, url: string) => void;
  onToggleWorkGroup: (groupId: string, anchorKey: string) => void;
  onToggleWorkEntry: (anchorKey: string) => void;
  onCancelWorktreeSetup: (() => void) | null;
  retryableWorkspacePreparationRunIds: ReadonlySet<RunId>;
  onRetryWorkspacePreparation: ((runId: RunId) => void) | null;
  onWorktreeSetupWorkLocally: (() => void) | null;
  onOpenWorktreeSetupTerminal: ((terminalId: string) => void) | null;
  onToggleWorkingHistory: (key: string) => void;
  onWorkingHistoryMoving: (moving: boolean) => void;
  onWorkingHistorySettled: () => void;
  onFocusComposer: (() => void) | null;
  workGroupViewState: WorkGroupViewState;
}

export interface TimelineRowActivityState {
  isWorking: boolean;
  isCompacting: boolean;
  isRevertingCheckpoint: boolean;
  turnEnded: boolean;
  activeTurnStartedAt: string | null;
  awaitingUser: boolean;
  isPreparingWorktree: boolean;
  providerStartingLabel: string | null;
  providerStarting: NonNullable<ThreadRunSummary["providerStarting"]> | null;
  latestRunId: RunId | null;
  /** The worktree setup of the live turn, drawn as the working row's first rows. */
  worktreeSetup: WorktreeSetupSnapshot | null;
  liveAnswerPreview: string | null;
  /** The approval or question the running turn waits on; it pauses the clock. */
  pendingRequest: TimelinePendingRequest | null;
  /** Background work that outlived the latest turn, named on its fold. */
  usageLimit: TimelineUsageLimit | null;
  /** The latest run's error as the composer banner shows it. */
  threadErrorMessage: string | null;
}

export interface TimelineApprovalState {
  readonly pendingApprovals: ReadonlyMap<RuntimeRequestId, PendingApproval>;
  /** First live, unheld approval in timeline order: owns document-level Enter/Escape shortcuts. */
  readonly activeShortcutRequestId: RuntimeRequestId | null;
  readonly respondingRequestIds: ReadonlyArray<RuntimeRequestId>;
  readonly resolvedApprovalDecisions: ReadonlyMap<RuntimeRequestId, ProviderApprovalDecision>;
  readonly childApprovalsByThreadKey: ReadonlyMap<string, ReadonlyArray<ChildThreadApproval>>;
  readonly canOperateThread: boolean;
  readonly onRespondToApproval:
    | ((requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => Promise<unknown>)
    | undefined;
  readonly onApprovalAnswered: (() => void) | null;
}

const DEFAULT_TIMELINE_APPROVAL_STATE: TimelineApprovalState = {
  pendingApprovals: new Map(),
  activeShortcutRequestId: null,
  respondingRequestIds: [],
  resolvedApprovalDecisions: new Map(),
  childApprovalsByThreadKey: new Map(),
  canOperateThread: false,
  onRespondToApproval: undefined,
  onApprovalAnswered: null,
};

export const TimelineRowCtx = createContext<TimelineRowSharedState>(null!);

export const TimelineRowActivityCtx = createContext<TimelineRowActivityState>(null!);

/** Approval state for timeline cards and answered rows; changes never re-render other rows. */
export const TimelineApprovalCtx = createContext<TimelineApprovalState>(
  DEFAULT_TIMELINE_APPROVAL_STATE,
);

/** Rows an open wake-ups fold reveals, by id. Its own context: it changes only when a fold does. */
export const TimelineWakeUpsRailCtx = createContext<ReturnType<typeof wakeUpsRailRows>>(new Map());

export const TimelineWakeUpsRailInteractionCtx = createContext<{
  hoveredFoldId: string | null;
  onHover: (foldId: string | null) => void;
  onCollapse: (foldId: string) => void;
}>(null!);

export interface WorkGroupViewState {
  scrollPositions: Map<string, WorkGroupScrollAnchor>;
  expandedEntries: Set<string>;
}

/** One image the group's agent viewed; `item` is null until its URL resolves. */
export interface WorkGroupViewedImage {
  readonly path: string;
  readonly item: ExpandedImageItem | null;
}

export const WorkGroupViewCtx = createContext<{
  state: WorkGroupViewState;
  viewedImages: ReadonlyArray<WorkGroupViewedImage>;
  onToggleEntry: () => void;
} | null>(null);

export type TimelineWorkEntry = Extract<
  MessagesTimelineRow,
  { kind: "work" }
>["groupedEntries"][number];

export type TimelineRow = MessagesTimelineRow;

/** The latest run stopped at a usage limit; its fold offers to snooze until the reset. */
export interface TimelineUsageLimit {
  readonly runId: RunId;
  readonly resetAt: string | null;
  readonly snoozed: boolean;
  readonly onToggleSnooze: (() => void) | null;
}

export interface TimelinePendingRequest {
  readonly kind: "approval" | "question";
  readonly label: string;
  readonly createdAt: string;
  readonly blocking?: boolean;
}
