import {
  composerRequiresModifier,
  composerShortcutEmpty,
} from "@t3tools/client-runtime/composer-shortcut-context";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg, useGT, useMessages, plural, part as gtPart } from "gt-react";
import { resolveThreadOrigin } from "@t3tools/client-runtime/thread-origin";
import { useThreadTitle } from "../state/threadTitles";
import { workspaceAreaProps, isReturnedSurfaceFocus } from "../lib/workspaceFocus";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
import { ScrollToEndButton } from "./chat/TimelineOverlays";
import { usePasteToFocusComposer } from "./chat/usePasteToFocusComposer";
import { useFocusComposerOnThreadOpen } from "./chat/useFocusComposerOnThreadOpen";
import {
  announcedRun,
  isDetailBehindShell,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import {
  deriveAvailableRevertTurnCounts,
  presentThreadShellFromProjection,
  shouldShowComposerTasks,
  isCoveredByModal,
} from "./ChatView.logic";
import { usePullRequestDraftThread } from "./chat/usePullRequestDraftThread";
import { usePullRequestLinking } from "../hooks/usePullRequestLinking";
import { environmentFileUploadLimit } from "./chat/composerAttachmentFiles";
import { useComposerSelection } from "./chat/useComposerSelection";
import { useComposerFocus } from "./chat/useComposerFocus";
import { useProjectCloneBanner } from "./chat/useProjectCloneBanner";
import { useAttachmentPreviewHandoff } from "./chat/useAttachmentPreviewHandoff";
import {
  applyOptimisticUserMessagesAction,
  createOptimisticBlobPreviews,
  emptyOptimisticUserMessages,
  reconcileOptimisticUserMessages,
} from "./chat/optimisticUserMessages";
import { useTimelineRewind } from "./chat/useTimelineRewind";
import { useThreadLifecycle } from "./chat/useThreadLifecycle";
import { useRightPanelActions } from "./chat/useRightPanelActions";
import { type TerminalLaunchContext, useChatTerminalActions } from "./chat/useChatTerminalActions";
import { useComposerSend } from "./chat/useComposerSend";
import { useComposerResume } from "./chat/useComposerResume";
import { ThreadFind, ThreadFindCanvas } from "./chat/ThreadFindProvider";
import { closeThreadFindIn, openThreadFind, useThreadFindOpen } from "./chat/threadFindStore";
import { THREAD_FIND_BAR_RESERVED_HEIGHT } from "./chat/ThreadFindBar";
import { useUsageLimitRecoveryBannerItem } from "./chat/UsageLimitRecoveryBanner";
import {
  isThreadEnvironmentLocked,
  resolveDraftHeroState,
  resolveThreadErrorBanner,
} from "./ChatView.logic";
import { useQueuedRunEdit } from "./chat/useQueuedRunEdit";
import { recallCheckoutIsRepo, rememberCheckoutIsRepo } from "./ChatView.logic";
import { useLogicalProjectEnvironments } from "../hooks/useLogicalProjectEnvironments";
import { useStableCallback } from "../hooks/useStableCallback";
import { useProjectScriptEditing } from "./chat/useProjectScriptEditing";
import {
  ThreadDetailsPanelHost,
  ThreadFilePreviewDialogHost,
  ThreadWorkspaceMutationIdProvider,
} from "./chat/ThreadWorkspaceReaders";
import {
  filterNonRolledBackSubagentShells,
  hasAnyThreadSubagents,
  partitionProjectionSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  deriveProactiveSubagentsKey,
  hasActiveFamilySubagents,
} from "./chat/threadSubagentsPanel.logic";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import { usePendingThreadRequests } from "./chat/usePendingThreadRequests";
import { createWorktreeWhileTyping } from "@t3tools/client-runtime/state/vcs";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { resolveWorktreeRepositorySelection } from "@t3tools/client-runtime/state/thread-repositories";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  ResponseContextRecord,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  missingWorkspacePath,
  WORKSPACE_MISSING_ERROR_CODE,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderInteractionMode,
  RuntimeMode,
  type ProviderApprovalDecision,
} from "@t3tools/contracts/providerPolicy";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveIdleCompaction } from "@t3tools/contracts/settings";
import { feedbackBannerItem } from "./chat/ComposerFeedback";
import { freshSessionBannerItem } from "./chat/ComposerFreshSession";
import { heldComposerSendBannerItem } from "./chat/ComposerHeldSendBanner";
import { armFreshSession, disarmFreshSession, useFreshSessionArmed } from "./chat/freshSessionArms";
import {
  cancelHeldComposerSend,
  countPreparingComposerImages,
  invalidatePendingSubmit,
  useComposerSendHeld,
} from "./chat/preparingComposerImages";
import { useUsageLimitsPanel } from "./chat/useUsageLimitsPanel";
import { useWorktreeSetup } from "./chat/useWorktreeSetup";
import {
  runStateSelector,
  selectCompactionRows,
  selectConversationRows,
  selectHasDeferredTurnWork,
  selectPendingBackgroundTasks,
  selectPendingHandoffSource,
  selectPendingRequests,
  selectRowCounts,
  selectStopRequestedRunIds,
  selectTaskLists,
  selectThreadStartCheckpointInFullHistory,
  selectThreadStartCheckpointInPagedHistory,
} from "./chat/threadSelections";
import { useChatShortcuts, type ChatShortcutHandler } from "./chat/useChatShortcuts";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import { canMoveThreadWorkspaceAtom } from "../state/threadWorkspace";
import { missingWorkspaceBannerItem } from "./chat/ThreadWorkspaceDialog";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  canResumeThread,
  deriveProviderExtensionStatuses,
  deriveReportedModelSelection,
  formatModelSelectionEffort,
  makeBackgroundWorkTurnItemsSelector,
  presentProviderStarting,
  pendingProviderStartup,
  shellPendingBackgroundTasks,
  limitRecoveryOwnsSnooze,
  threadLimitNoticeResetAt,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  resolveWorkflowOpening,
  workflowOpeningParentThreadId,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  getUserQueuedThreadRuns,
  hasPendingMergeBack,
  threadCanSteer,
  threadSupportsProviderHandoff,
} from "@t3tools/client-runtime/state/thread-workflows";
import { canContinueConversation, resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import { PendingMergeBackRow } from "./chat/V2LifecycleRow";
import {
  codexFeedbackMessage,
  isCompleteTurnItemRow,
  shouldShowLoadEarlierControl,
  type CodexFeedbackSubmission,
  resolveLatestForkTarget,
} from "@t3tools/client-runtime/state/threads";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { projectScriptCwd, resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  backgroundWorkHoldsCompletion,
  isAgentWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabelsCopy";
import { useAtomValue } from "@effect/atom-react";
import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type SetStateAction,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { BackgroundThreadContext } from "./chat/backgroundThread";
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  assistantCitationFromLocation,
  useSideChatCitationReveal,
} from "../lib/assistantCitationNavigation";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { useStore } from "zustand";
import { shallow } from "zustand/vanilla/shallow";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { isElectron } from "../env";
import { useActiveThreadRef } from "../hooks/useActiveThreadRef";
import {
  formatAssistantCitationForComposer,
  collapseExpandedComposerCursor,
} from "../composer-logic";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  derivePhase,
  deriveActiveWorkStartedAt,
  deriveCanInterruptRunningThread,
  findLatestTaskList,
  isLatestRunSettled,
  type TimelineEntry,
} from "../session-logic";
import { type LegendListRef } from "@legendapp/list/react";
import { useThreadChatGitStatus, useWorkspaceVisit } from "../hooks/useWorkspaceRevision";
import { DEFAULT_INTERACTION_MODE, type ChatMessage } from "../types";
import { useTheme } from "../hooks/useTheme";
import { copyActiveReference } from "../lib/copyThreadReference";
import { subscribeSnapShotComposerFocus } from "../lib/desktopSnapShot";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { FileMetadataThreadProvider } from "../hooks/FileMetadataThreadProvider";
import { useRightPanelSheetLayout } from "../hooks/useRightPanelSheetLayout";
import { PopoverCreateHandle } from "./ui/popover";
import {
  selectThreadPanelOpen,
  selectThreadRightPanelState,
  withoutConversationSurfaces,
  useRightPanelStore,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
} from "../rightPanelStore";
import { isPreviewSupportedInRuntime } from "../previewStateStore";
import { ThreadPreviewMiniPlayerHost } from "./preview/ThreadPreviewMiniPlayerHost";
import { useThreadPreviewCanvasSource } from "./preview/threadPreviewMiniPlayerState";
import {
  createChatCanvasStore,
  resolveChatCanvasModel,
  selectCanvasMeasurements,
} from "./chat/canvasStore";
import { usePreviewSession } from "./preview/usePreviewSession";
import {
  previewMiniPlayerSourceKey,
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../previewMiniPlayerStore";
import { threadPullRequestPanelTarget } from "./pullRequest/pullRequestDetail.logic";
import { LinkPullRequestDialogHost } from "./pullRequest/LinkPullRequestDialog";
import { GuestPendingMessages } from "./chat/GuestShareControls";
import {
  ThreadHandoffFollower,
  threadHandoffSendBlockReason,
  useThreadHandoffBannerItem,
} from "./chat/ThreadHandoffBanner";
import { BranchToolbar, type BranchToolbarHandle } from "./BranchToolbar";
import { makeWorkspaceFileDropHandlers } from "./chat/workspaceFileDrop";
import { isEditableFocused } from "../lib/editableFocus";
import { backgroundVoiceInput, hasPresentedActiveVoiceInput } from "../speech/voiceInputSession";
import { DEFAULT_RESOLVED_KEYBINDINGS, isMacPlatform } from "@t3tools/shared/keybindings";
import { effectiveShortcutsForCommand, shortcutLabelForCommand } from "../keybindings";
import { cn } from "~/lib/utils";
import { toastManager, stackedThreadToast } from "./ui/toast";
import { projectScriptIdFromCommand } from "~/projectScripts";
import { newMessageId } from "~/lib/utils";
import { isInSideChatPane, type SideChatParentPanel } from "~/lib/sideChatPane";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  lockSelectionDuringTimelineDrag,
  TIMELINE_SELECTION_DRAG_LOCK_CLASS,
} from "~/lib/timelineSelectionDragLock";
import { useThreadPopoutStore } from "~/threadPopoutStore";
import {
  NO_PROVIDER_MODEL_SELECTION,
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
  shouldShowInstanceBadge,
} from "../providerInstances";
import {
  useClientSettingsHydrated,
  useEnvironmentSettings,
  useClientSettings,
} from "../hooks/useSettings";
import { useDeadlinePassed, useNowAfter, useNowAfterDeadlines } from "../hooks/useDeadline";
import { usePanelAnimationSettings, usePanelPresence } from "../panelAnimations";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useWorktreeRepositoryChoices } from "../hooks/useWorktreeRepositoryChoices";
import { useRememberedWorktreeRepositories } from "../worktreeRepositoryChoiceStore";
import { useActiveCopyReferenceReader } from "../hooks/useActiveCopyReferenceTarget";
import { getTerminalFocusOwner } from "../lib/terminalFocus";
import { draftModelSelectionApplies, threadHasStarted } from "../lib/chatThreadActions";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  isSameFileDropTarget,
  useSidebarPendingFileDropStore,
} from "../sidebarPendingFileDropStore";
import {
  composerDraftHasNonPromptContent,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  composerTargetKey,
  useComposerDraftStore,
  DraftId,
  restoreFailedDraftThread,
  checkoutPullRequestUrlToLink,
} from "../composerDraftStore";
import { type TerminalContextDraft } from "../lib/terminalContext";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useKnownTerminalSessions, useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../state/query";
import { filesystemEnvironment } from "../state/filesystem";
import { useEnvironmentScope } from "~/state/session";
import {
  primaryServerKeybindingsAtom,
  providersIgnoringCheckedAtAtom,
  serverEnvironment,
} from "../state/server";
import { holdBrowserTraceUploads } from "../state/browserTraceUpload";
import { hostEnvironmentIdAtom } from "../state/primaryEnvironment";
import { FORK_UNAVAILABLE } from "@t3tools/client-runtime/state/composer-dispatch";
import {
  environmentThreadDetails,
  threadEnvironment,
  childThreadApprovalsAtom,
} from "../state/threads";
import {
  resolveProviderMentionSkillsForCwd,
  resolveProvidersForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import { vcsEnvironment } from "../state/vcs";
import {
  type EnvironmentPresentation,
  useEnvironmentLabel,
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
  usePrimaryEnvironment,
} from "../state/environments";
import {
  resolveThreadDetailRef,
  useEnvironmentSupportsServerBrowser,
  useProject,
  useThreadOutline,
  useThreadNodes,
  useThreadStructureValue,
  useQuietThreadVisibleTurnItemsValue,
  useThreadUpdatedAt,
  useThreadLastVisitedAt,
  useQuietThreadVisibleTurnItems,
  useThreadError,
  useThreadStatus,
  useThreadHistory,
  useDescendantSubagentShells,
  useSubagentChildShellsComplete,
  useQuietThreadShell,
  useQuietThreadShellSelector,
  useReopenedRemoteTasks,
  useThreadCheckpointSummaries,
} from "../state/entities";
import { useEnvironmentShellHasSnapshot, useEnvironmentShellStatus } from "../state/shell";
import { ChatComposer, type ChatComposerHandle } from "./chat/ChatComposer";
import {
  buildComposerPromptHistoryEntries,
  type ComposerPromptHistory,
} from "./chat/composerPromptHistory";
import { DraftHeroHeadline } from "./chat/DraftHeroHeadline";
import { ExpandedImageDialogHost, openExpandedImagePreview } from "./chat/ExpandedImageDialog";
import { pendingDraftWork } from "./chat/pendingDraftWork";
import {
  BranchRestoreConfirmHost,
  DeviceSetupDialogHost,
  openBranchRestoreConfirm,
  PullRequestThreadDialogHost,
  RevertConfirmHost,
} from "./chat/ChatOverlayHosts";
import type { AssistantCitationRequest } from "./chat/AssistantCitationSource";
import { useCitedHistory } from "./chat/citationProcedure";
import type {
  MessagesTimelineHistoryControls,
  TimelineTurnNavigation,
  TimelinePendingRequest,
  TimelineUsageLimit,
} from "./chat/MessagesTimeline";
import { ThreadTimeline } from "./chat/ThreadTimeline";
import { NativeChildWorkDialog } from "./chat/NativeChildWorkDialog";
import { ProviderSubagentBar } from "./chat/ProviderSubagentBar";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { resolveScrollToEndClearance } from "./composerFooterLayout";
import { ChatHeader, type HiddenTerminalChip } from "./chat/ChatHeader";
import { useSideChat } from "./chat/useSideChat";
import { sideThreadComposer, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { useRemoteOpenState } from "~/remoteOpen";
import { shouldShowOpenInPicker } from "./chat/OpenInPicker.logic";
import { useOpenFavoriteEditorShortcut } from "./chat/OpenInPickerShortcut";
import {
  PanelLayoutControls,
  type PanelLayoutControlsProps,
  RightPanelMaximizeControl,
} from "./chat/PanelLayoutControls";
import type { ExpandedImagePreview } from "./chat/ExpandedImagePreview";
import { NoActiveThreadState } from "./NoActiveThreadState";
import {
  offersWorkspaceModes,
  resolveEffectiveEnvMode,
  resolveLocalCheckoutBranchMismatch,
  shouldShowComposerContextStrip,
  shouldShowEnvironmentIndicator,
} from "./BranchToolbar.logic";
import {
  getProviderStatusDismissalKey,
  shouldShowProviderStatusBanner,
  useProviderStatusBannerDismissed,
} from "./chat/ProviderStatusBanner";
import {
  getThreadErrorBannerKey,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "./chat/ThreadErrorBanner";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./chat/QueuedRunsControl";
import { useThreadLinkedPullRequest } from "./pullRequest/useThreadLinkedPullRequest";
import { useProactivePanels } from "../hooks/useProactivePanels";
import { useIncrementalTimelineEntries } from "../hooks/useIncrementalTimelineEntries";
import { type ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { modelFallbackBannerItem } from "./chat/ComposerUsageLimits";
import { ComposerSurface } from "./chat/ComposerSurface";
import { hasAvailableCompactionProvider } from "./chat/compaction.logic";
import {
  deriveLatestContextWindowSnapshot,
  hasDismissedResumeCompaction,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  resumeCompactionAvailableAtMs,
} from "@t3tools/client-runtime/state/context-window";
import { MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME } from "./chat/draftHeroTransition";
import {
  buildLocalDraftThread,
  deriveCommittedServerUserMessageIds,
  deriveTimelineWorking,
  dismissBranchMismatchForSession,
  shouldRenderPreviewMiniPlayer,
  deriveLockedProvider,
  resolveFileAttachmentUrl,
  resolveComposerProviderSelection,
  resolveThreadMetadataUpdateForNextTurn,
  resolveSendEnvMode,
  shouldRefocusComposerOnWindowFocus,
  hasCompactableConversation,
} from "./ChatView.logic";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useComposerHandleContext } from "../composerHandleContext";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "../state/assets";
import {
  readEnvironmentScope,
  readPreparedConnection,
  usePreparedConnection,
} from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { observeResize } from "~/lib/observeResize";
import { ThreadVisitWatermark } from "./chat/ThreadVisitWatermark";
import type { RightPanelTabsHandle } from "./RightPanelTabs";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { useDraftEnvironmentRouting } from "./chat/useDraftEnvironmentRouting";
import { branchMismatchBannerItem, extensionStatusBannerItem } from "./chat/ThreadActivityBanners";
import { ThreadNow } from "./chat/ThreadNow";
import { threadRuntimeIsActive, type ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { resolveUnstartedThreadModelSelection } from "@t3tools/client-runtime/state/unstarted-thread-model";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import { placementWaitOf } from "@t3tools/client-runtime/state/placement-wait";
import {
  type ThreadView,
  threadViewChoice,
  type ThreadViewChoice,
} from "@t3tools/client-runtime/state/front-page";
import { type RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { useDelayedStatus } from "../hooks/useDelayedStatus";
import { useTimelineFollow } from "./chat/useTimelineFollow";
import { useCodexCliNotice } from "./chat/useCodexCliNotice";
import {
  type EnvironmentUnavailableState,
  useSystemComposerBanners,
} from "./chat/useSystemComposerBanners";
import { useDraftHeroLayoutTransition } from "./chat/useDraftHeroLayoutTransition";
import { useLocalDispatchState } from "./chat/useLocalDispatchState";
import { draftFanoutSelectionsAtom, draftSendState } from "./chat/chatViewSend";
import {
  isCompactCommandMessage,
  type LocalThreadErrorEntry,
  makeThreadErrorSetter,
} from "./ChatView.logic";
import { usePlacementPreview } from "../hooks/useLoadBalancedEnvironment";
import { placementWaitBannerItem } from "./chat/placementWaitBanner";
import { useManagedWorkspaces } from "../lib/managedWorkspaces";
import { createInlineReplyDraftStore, trackShownInlineReplyStore } from "./chat/inlineReplies";
import { EnvironmentNetworkStatus } from "./chat/TrainNetworkStatus";
import { DurableOutboxStrip } from "./chat/DurableOutboxStrip";
import { useThreadDurableOutbox, type RestoredComposerContent } from "../durableCommandOutbox";
import { resolveThreadSyncPhase } from "../threadSync";
import { ComposerTaskStatus } from "./chat/ComposerTaskStatus";
import { PageSelectionBar } from "./chat/PageSelectionBar";
import { FrontPageRequests, ThreadFrontPage } from "./chat/ThreadFrontPage";
import { DeferredChatContext } from "../layout/chatRenderGate";
import { useChatBannerLane } from "./chat/ChatBannerLane";
import { selectFocusedTab } from "../layout/layoutModel";
import { useLayoutStore, runInNewLayoutTab } from "../layout/layoutStore";
import { isBrowserFocused } from "../lib/previewFocus";
import { useDraftSendOnOpenStore } from "../draftSendOnOpenStore";
import { pendingApprovalSlotLabel } from "./chat/MessagesTimeline.logic";
import {
  ChatPaneHeader,
  ChatPaneHeaderControls,
  useHeaderControlsInset,
} from "./chat/ChatPaneHeader";
import GitActionsControl from "./GitActionsControl";
import { ThreadSurfacePane, ThreadTerminalTab, closeThreadSurface } from "./ThreadSurfaceTab";
import { type ThreadDetailsPanelHandle } from "./chat/ThreadDetailsPanel";
import {
  resolveThreadDetailsVisibility,
  shouldShowComposerWorkspace,
} from "./chat/threadDetailsItems";
import { useLayoutPane, useLayoutPaneFocusedRef } from "../layout/layoutPaneContext";
import { publishThreadChatBridge } from "../layout/threadSurfaceBridge";
import { PanelTerminalReconciler } from "./ThreadTerminalSurfaces";
import { ComposerBanner } from "./chat/ComposerBanner";

const EMPTY_PROVIDERS: ServerProvider[] = [];
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);
const EMPTY_PROVIDER_MODELS: ServerProvider["models"] = [];
const EMPTY_USAGE_LIMIT_SOURCES: UsageLimitSourceSnapshots = [];
import {
  codexArtifactTemplatePromptToAppend,
  type CodexArtifactTemplate,
} from "@t3tools/shared/codexArtifactTemplates";

const EMPTY_FEEDBACK_SUBMISSIONS: ReadonlyArray<CodexFeedbackSubmission> = [];
const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];
const EMPTY_RUNS: ThreadStructure["runs"] = [];
const EMPTY_AUTO_UPDATE_ENVIRONMENTS: ReadonlyArray<EnvironmentPresentation> = [];
const EMPTY_COMPOSER_BANNER_ITEMS: ReadonlyArray<ComposerBannerStackItem> = [];
const EMPTY_DEADLINES: ReadonlyArray<number> = [];
const EMPTY_PENDING_DIALOG_FILES: ReadonlySet<string> = new Set();
const EMPTY_PROVIDER_SLASH_COMMANDS: ServerProvider["slashCommands"] = [];
const EMPTY_RESOLVED_APPROVAL_DECISIONS: ReadonlyMap<RuntimeRequestId, ProviderApprovalDecision> =
  new Map();

function deriveResolvedApprovalDecisions(
  requests: ThreadStructure["runtimeRequests"] | undefined,
): ReadonlyMap<RuntimeRequestId, ProviderApprovalDecision> {
  if (!requests || requests.length === 0) return EMPTY_RESOLVED_APPROVAL_DECISIONS;
  let map: Map<RuntimeRequestId, ProviderApprovalDecision> | null = null;
  for (const request of requests) {
    if (request.status === "resolved" && request.decision !== undefined) {
      if (map === null) map = new Map();
      map.set(request.id, request.decision);
    }
  }
  return map ?? EMPTY_RESOLVED_APPROVAL_DECISIONS;
}

function createComposerInlineReplyStore(target: ScopedThreadRef | DraftId) {
  const draftStore = useComposerDraftStore.getState();
  return createInlineReplyDraftStore({
    draftTarget: target,
    initialReplies: draftStore.getComposerDraft(target)?.inlineReplies ?? [],
    onChange: (replies) => draftStore.setInlineReplies(target, replies),
  });
}

type ChatViewProps =
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      /** A side chat in its parent's right panel; the parent keeps the keyboard and workspace UI. */
      embedded?: SideChatParentPanel;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      embedded?: never;
      routeKind: "draft";
      draftId: DraftId;
    };

const DismissedFallbackWindowSchema = Schema.NullOr(Schema.String);

const ignoreComposerFocus = () => {};

function createPromptHistoryReader(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly renderedRows: ReturnType<typeof selectConversationRows>;
}) {
  const { threadRef, entries, renderedRows } = input;
  return (): ComposerPromptHistory => {
    const history =
      threadRef && appAtomRegistry.get(environmentThreadDetails.historyAtom(threadRef));
    const rows =
      threadRef &&
      appAtomRegistry.get(
        environmentThreadDetails.quietVisibleTurnItemsValueAtom(threadRef, selectConversationRows),
      );
    // A completed page can reach the store before React commits its timeline entries.
    const currentEntries =
      rows === null || rows === renderedRows
        ? entries
        : deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems: rows,
            optimisticMessages: [],
            anchoredMessages: entries.flatMap((entry) =>
              entry.kind === "message" && entry.projectedItem === undefined ? [entry.message] : [],
            ),
          });
    // Recall stops at the newest gap until it has loaded the prompts inside it.
    const gap = history?.gaps?.at(-1);
    const cursor = gap?.cursor ?? (history?.hasMoreHistory ? history.historyCursor : null);
    return {
      entries: buildComposerPromptHistoryEntries(
        currentEntries.flatMap((entry) =>
          entry.kind === "message" &&
          (gap === undefined ||
            entry.projectedItem === undefined ||
            entry.projectedItem.item.ordinal >= gap.ordinal)
            ? [entry.message]
            : [],
        ),
      ),
      earlier:
        threadRef && cursor !== null
          ? {
              cursor,
              load: async () => {
                await runAtomCommand(
                  appAtomRegistry,
                  threadEnvironment.loadEarlierHistory,
                  {
                    environmentId: threadRef.environmentId,
                    input: {
                      threadId: threadRef.threadId,
                      ...(gap === undefined ? {} : { gapSeamItemId: gap.seamItemId }),
                    },
                  },
                  { reportFailure: false },
                );
              },
            }
          : null,
    };
  };
}

const selectShellWorktreePath = (shell: EnvironmentThreadShell | null) =>
  shell?.worktreePath ?? null;

export default function ChatView(props: ChatViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const {
    environmentId,
    threadId,
    routeKind,
    onDiffPanelOpen,
    reserveTitleBarControlInset = true,
    forceExpandedMobileComposer = false,
    embedded: parentPanel,
  } = props;
  const embedded = parentPanel !== undefined;
  const view = useOwnerWindow();
  // A thread pop-out draws the whole workspace in its own window. It is pinned to its thread:
  // only the main window's chat follows the app's route and takes app-wide actions.
  const poppedOut = !embedded && view !== window;
  const panelHostWorktreePath = useQuietThreadShellSelector(
    parentPanel?.hostRef ?? null,
    selectShellWorktreePath,
  );
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const draftId = routeKind === "draft" ? props.draftId : null;
  const handleNewThread = useNewThreadHandler();
  const routeThreadRef = scopeThreadRef(environmentId, threadId);
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(routeThreadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed route thread key to a ref that async handlers check before applying results
  useLayoutEffect(() => {
    currentRouteThreadKeyRef.current = routeThreadKey;
    return () => {
      currentRouteThreadKeyRef.current = null;
    };
  }, [routeThreadKey]);
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const setThreadInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const interruptThreadTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const startPlacedThreadNow = useAtomCommand(serverEnvironment.placementStartNow, {
    label: "start a waiting thread",
  });
  const [placementWaitBusy, setPlacementWaitBusy] = useState(false);
  const loadEarlierThreadHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier thread history",
    reportFailure: false,
  });
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const primaryEnvironment = usePrimaryEnvironment();
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const baseComposerDraftTarget: ScopedThreadRef | DraftId =
    routeKind === "server" ? routeThreadRef : props.draftId;
  // The store holds listeners and highlight ranges, so it lives as long as its draft target.
  const inlineReplyDraftKey =
    typeof baseComposerDraftTarget === "string"
      ? baseComposerDraftTarget
      : scopedThreadKey(baseComposerDraftTarget);
  const [inlineReplyState, setInlineReplyState] = useState(() => ({
    key: inlineReplyDraftKey,
    store: createComposerInlineReplyStore(baseComposerDraftTarget),
  }));
  if (inlineReplyState.key !== inlineReplyDraftKey) {
    setInlineReplyState({
      key: inlineReplyDraftKey,
      store: createComposerInlineReplyStore(baseComposerDraftTarget),
    });
  }
  const inlineReplyStore = inlineReplyState.store;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the shown store for a dictation that finishes after its reply left the screen
  useLayoutEffect(() => trackShownInlineReplyStore(inlineReplyStore), [inlineReplyStore]);
  const hasInlineReplyContent = useSyncExternalStore(
    inlineReplyStore.subscribe,
    inlineReplyStore.hasSendableContent,
    inlineReplyStore.hasSendableContent,
  );
  const draftThread = useComposerDraftStore((store) =>
    routeKind === "server"
      ? store.getDraftSessionByRef(routeThreadRef)
      : draftId
        ? store.getDraftSession(draftId)
        : null,
  );
  const serverThreadShell = useQuietThreadShell(routeThreadRef);
  const routeThreadDetailRef = resolveThreadDetailRef(routeThreadRef, {
    shellExists: serverThreadShell !== null,
    waitForShell: draftThread !== null,
  });
  const serverThreadProjection = useThreadOutline(routeThreadDetailRef);
  const serverProjection = serverThreadProjection?.projection ?? null;
  // Only the shell-less fallback needs these; with a shell, the shell carries them.
  const fallbackDetailRef = serverThreadShell === null ? routeThreadDetailRef : null;
  const fallbackUpdatedAt = useThreadUpdatedAt(fallbackDetailRef);
  const fallbackLastVisitedAt = useThreadLastVisitedAt(fallbackDetailRef);
  const hasServerThread =
    serverThreadShell !== null || (serverProjection !== null && fallbackUpdatedAt !== null);
  const activityProviders = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const serverRunState = useThreadStructureValue(
    routeThreadDetailRef,
    runStateSelector(hasServerThread ? activityProviders : undefined),
  );
  const fallbackRowCounts = useThreadStructureValue(fallbackDetailRef, selectRowCounts);
  const serverThread =
    serverThreadShell !== null ||
    serverProjection === null ||
    fallbackUpdatedAt === null ||
    serverRunState === null ||
    fallbackRowCounts === null
      ? serverThreadShell
      : presentThreadShellFromProjection(environmentId, threadId, serverProjection, {
          updatedAt: fallbackUpdatedAt,
          lastVisitedAt: fallbackLastVisitedAt,
          latestRun: serverRunState.latestRun,
          runtime: serverRunState.runtime,
          ...fallbackRowCounts,
        });
  const serverPendingRequests = useThreadStructureValue(
    routeThreadDetailRef,
    selectPendingRequests,
  );
  const promptRef = useRef("");
  const localComposerRef = useRef<ChatComposerHandle | null>(null);
  const layoutPane = useLayoutPane();
  const layoutPaneFocusedRef = useLayoutPaneFocusedRef();
  const ownsThread = layoutPane.focused || layoutPane.related;
  const paletteComposerRef = useComposerHandleContext();
  const composerRef = (ownsThread ? paletteComposerRef : null) ?? localComposerRef;
  const queuedRunEdit = useQueuedRunEdit({
    environmentId,
    routeThreadRef,
    currentRouteThreadKeyRef,
    threadDraftTarget: baseComposerDraftTarget,
    activeThreadId: serverThread !== null || draftThread !== null ? threadId : null,
    serverProjection,
    openQuestionCount: serverPendingRequests?.userInputs.length ?? 0,
    promptRef,
    composerRef,
  });
  const composerDraftTarget = queuedRunEdit.draftTarget;
  const reportedModelSelection = serverProjection
    ? deriveReportedModelSelection(serverProjection)
    : null;
  const threadStatus = useThreadStatus(routeThreadDetailRef);
  const threadSyncError = useThreadError(routeThreadDetailRef);
  const threadSyncPhase = resolveThreadSyncPhase({
    detailExists: serverProjection !== null,
    shellExists: serverThread !== null,
    status: threadStatus,
    hasError: threadSyncError !== null,
  });
  // The fork has no syncing phase (patches/quiet-thread-revisits.md), so this reads the status.
  const syncingPrimaryThread =
    environmentId === primaryEnvironment?.environmentId &&
    threadSyncError === null &&
    serverThread !== null &&
    (threadStatus === "empty" || threadStatus === "cached" || threadStatus === "synchronizing");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep telemetry off the link while this view catches up.
  useEffect(
    () => (syncingPrimaryThread ? holdBrowserTraceUploads() : undefined),
    [syncingPrimaryThread],
  );
  const threadLoadError =
    threadSyncPhase === "failed" && serverProjection === null ? threadSyncError : null;
  // After a failed load the detail is still missing, and a send would treat the thread as empty.
  const threadDetailLoading = threadSyncPhase === "loading" || threadLoadError !== null;
  // Held back briefly, so a quick sync does not flash a status line at the end of the timeline.
  const delayedThreadSyncPhase = useDelayedStatus(routeThreadKey, threadSyncPhase);
  const activeProviderThread = serverProjection?.providerThreads.find(
    (thread) => thread.id === serverProjection.thread.activeProviderThreadId,
  );
  const activeThreadLiveTokenUsage = latestProviderTurnTokenUsage(
    serverProjection ? keptProviderTurns(serverProjection) : [],
    serverProjection,
    activeProviderThread,
  );
  const serverConversationRows = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectConversationRows,
  );
  const serverCompactionRows = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectCompactionRows,
  );
  const serverThreadHistory = useThreadHistory(routeThreadDetailRef);
  const loadOldestTimelineHistory = (signal: AbortSignal) => {
    if (routeThreadDetailRef === null) return;
    return loadEarlierThreadHistory(
      {
        environmentId: routeThreadDetailRef.environmentId,
        input: { threadId: routeThreadDetailRef.threadId, throughStart: true },
      },
      { signal },
    );
  };
  const hasDeferredTurnWork = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectHasDeferredTurnWork,
  );
  const threadHistoryControls = (() => {
    const historyGaps = serverThreadHistory.gaps ?? [];
    if (
      routeThreadDetailRef === null ||
      (!shouldShowLoadEarlierControl(serverThreadHistory) &&
        historyGaps.length === 0 &&
        !hasDeferredTurnWork)
    ) {
      return undefined;
    }
    return {
      hasMoreHistory: serverThreadHistory.hasMoreHistory,
      loading: serverThreadHistory.loading,
      error: serverThreadHistory.error,
      gaps: historyGaps,
      onLoadEarlier: (throughEntryId, runId) => {
        void loadEarlierThreadHistory({
          environmentId: routeThreadDetailRef.environmentId,
          input: {
            threadId: routeThreadDetailRef.threadId,
            // This timeline draws gaps, so a target far back loads as the page around it.
            ...(throughEntryId === undefined ? {} : { throughEntryId, detach: true }),
            ...(runId === undefined ? {} : { runId }),
          },
        });
      },
      onLoadGap: (gapSeamItemId) =>
        loadEarlierThreadHistory({
          environmentId: routeThreadDetailRef.environmentId,
          input: { threadId: routeThreadDetailRef.threadId, gapSeamItemId },
        }),
    };
  })() as MessagesTimelineHistoryControls | undefined;
  const committedServerMessageIds = deriveCommittedServerUserMessageIds(serverConversationRows);
  // Queued messages have no turn item until starting, so cancellation must retire their optimistic rows
  // separately.
  const serverAcknowledgedUserMessageIds = (() => {
    const ids = new Set(committedServerMessageIds);
    for (const message of serverProjection?.messages ?? []) {
      if (message.role === "user") ids.add(message.id);
    }
    return ids;
  })();
  const settings = useEnvironmentSettings(environmentId);
  const clientSettingsHydrated = useClientSettingsHydrated();
  const timestampFormat = settings.timestampFormat;
  const navigate = useNavigate();
  const citationLocation = useLocation({
    // Other panes navigating must not rerender this thread's timeline.
    select: (location) => {
      const citation = assistantCitationFromLocation(location.href);
      return !poppedOut &&
        citation &&
        citation.environmentId === environmentId &&
        (citation.threadId === threadId || (!embedded && layoutPane.focused))
        ? {
            href: location.href,
            key:
              location.state.assistantCitationActivation ??
              location.state.__TSR_key ??
              location.href,
          }
        : null;
    },
    structuralSharing: true,
  });
  // A pop-out's quote is its own: the URL belongs to the main window.
  const popoutCitation = useThreadPopoutStore((state) =>
    poppedOut ? state.citations[routeThreadKey] : undefined,
  );
  const locationCitation = poppedOut
    ? (popoutCitation?.citation ?? null)
    : citationLocation
      ? assistantCitationFromLocation(citationLocation.href)
      : null;
  const citationActivation = poppedOut
    ? (popoutCitation?.activation ?? "")
    : (citationLocation?.key ?? "");
  const citationRequest = (
    locationCitation && locationCitation.threadId === threadId
      ? { citation: locationCitation, key: citationActivation }
      : null
  ) as AssistantCitationRequest | null;
  useSideChatCitationReveal(
    embedded || poppedOut || !layoutPane.focused ? null : routeThreadRef,
    locationCitation,
    citationActivation,
  );
  const citationHistory = useCitedHistory(citationRequest);
  const { resolvedTheme } = useTheme();
  const composerRuntimeMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.runtimeMode ?? null,
  );
  const composerActiveProvider = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.activeProvider ?? null,
  );
  const composerModelSelectionExplicit = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.modelSelectionExplicit === true,
  );
  const composerSelectedModelSelection = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(composerDraftTarget);
    return draft?.activeProvider
      ? (draft.modelSelectionByProvider[draft.activeProvider] ?? null)
      : null;
  });
  // Attachments and linked-machine references travel with a placed launch; host-local context keeps it here.
  const composerHasContext = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(composerDraftTarget);
    return draft
      ? composerDraftHasNonPromptContent({
          ...draft,
          images: [],
          files: [],
          persistedAttachments: [],
          threadContexts: [],
          environmentContexts: [],
        })
      : false;
  });
  const composerReferencedEnvironmentsKey = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(composerDraftTarget);
    if (!draft) return "";
    const ids = new Set<EnvironmentId>();
    for (const entry of draft.threadContexts) ids.add(entry.environmentId);
    for (const entry of draft.environmentContexts) ids.add(entry.environmentId);
    return [...ids].sort().join("\0");
  });
  const composerReferencedEnvironments =
    composerReferencedEnvironmentsKey === ""
      ? []
      : (composerReferencedEnvironmentsKey.split("\0") as EnvironmentId[]);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const composerImagesRef = useRef<ComposerImageAttachment[]>([]);
  const composerFilesRef = useRef<ComposerFileAttachment[]>([]);
  const composerTerminalContextsRef = useRef<TerminalContextDraft[]>([]);
  const [headerControlsInset, measureHeaderControls] = useHeaderControlsInset();
  const branchToolbarRef = useRef<BranchToolbarHandle>(null);
  const threadDetailsPanelRef = useRef<ThreadDetailsPanelHandle>(null);
  const detailsVisibility = useClientSettings(resolveThreadDetailsVisibility);
  const [composerStashHost, setComposerStashHost] = useState<HTMLDivElement | null>(null);
  const [composerTrayControlsHost, setComposerTrayControlsHost] = useState<HTMLDivElement | null>(
    null,
  );
  const [composerBannerHost, setComposerBannerHost] = useState<HTMLDivElement | null>(null);
  const [composerRequestCardHost, setComposerRequestCardHost] = useState<HTMLDivElement | null>(
    null,
  );
  const citeAssistantText = (
    citation: AssistantCitation,
    sourceAnchor?: AssistantCitationSourceAnchor,
  ) => {
    const inserted = composerRef.current?.citeAssistantText(citation, sourceAnchor) ?? false;
    if (!inserted) {
      toastManager.add({
        type: "warning",
        title: gt`The composer is not ready`,
        description: gt`Try citing the selection after the connection or pending input is resolved.`,
      });
    }
    return inserted;
  };
  const citeAssistantTextStable = useStableCallback(citeAssistantText);
  const replyToResponseStable = useStableCallback((response: ResponseContextRecord) => {
    const accepted = composerRef.current?.replyToResponse(response) ?? false;
    if (!accepted) {
      toastManager.add({
        type: "warning",
        title: gt`The composer is not ready`,
        description: gt`Try replying after the connection or pending input is resolved.`,
      });
    }
    return accepted;
  });
  const [isWorkspaceFileDragActive, setIsWorkspaceFileDragActive] = useState(false);
  const [optimisticBlobPreviews] = useState(createOptimisticBlobPreviews);
  const [heldOptimisticUserMessages, setHeldOptimisticUserMessages] = useState(() =>
    emptyOptimisticUserMessages(threadId),
  );
  // Acknowledged messages leave the timeline in the same render the server's copy enters it.
  const optimisticState = reconcileOptimisticUserMessages(
    heldOptimisticUserMessages,
    threadId,
    serverAcknowledgedUserMessageIds,
  );
  if (optimisticState !== heldOptimisticUserMessages) {
    // Idempotent, and a discarded render only delays revocation to the thread's end.
    optimisticBlobPreviews.handOff(optimisticState);
    setHeldOptimisticUserMessages(optimisticState);
  }
  const optimisticUserMessages = optimisticState.messages;
  // The front page answers these itself, so the line above the composer leaves them out.
  const [asksOnPage, setAsksOnPage] = useState<ReadonlyArray<string>>([]);
  const setOptimisticUserMessages = (action: SetStateAction<ChatMessage[]>) =>
    setHeldOptimisticUserMessages((state) =>
      applyOptimisticUserMessagesAction(state, threadId, action),
    );
  // Draft ids survive promotion and expire on navigation, keeping the pending resend scoped correctly.
  const [workLocallyResendDraftId, setWorkLocallyResendDraftId] = useState<DraftId | null>(null);
  const [feedbackSubmissionsByThreadKey, setFeedbackSubmissionsByThreadKey] = useState<
    Record<string, ReadonlyArray<CodexFeedbackSubmission>>
  >({});
  const feedbackSubmissions =
    feedbackSubmissionsByThreadKey[routeThreadKey] ?? EMPTY_FEEDBACK_SUBMISSIONS;
  const feedbackUploading = feedbackSubmissions.some(
    (submission) => submission.status === "uploading",
  );
  const [localDraftErrorsByDraftId, setLocalDraftErrorsByDraftId] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const [localServerErrorsByThreadKey, setLocalServerErrorsByThreadKey] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const isRevertingCheckpoint = useComposerDraftStore((store) =>
    store.rewindingThreadKeys.has(routeThreadKey),
  );

  const workspaceFileDragRouteKey = `${routeThreadKey}:${draftId ?? ""}`;
  const [workspaceFileDragRoute, setWorkspaceFileDragRoute] = useState(workspaceFileDragRouteKey);
  if (workspaceFileDragRoute !== workspaceFileDragRouteKey) {
    setWorkspaceFileDragRoute(workspaceFileDragRouteKey);
    setIsWorkspaceFileDragActive(false);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window dragend listener that clears the workspace file drag state
  useEffect(() => {
    if (!isWorkspaceFileDragActive) return;
    const clearWorkspaceFileDrag = () => setIsWorkspaceFileDragActive(false);
    view.addEventListener("dragend", clearWorkspaceFileDrag);
    return () => view.removeEventListener("dragend", clearWorkspaceFileDrag);
  }, [isWorkspaceFileDragActive, view]);
  const prefersPlanSidebarSheet = useRightPanelSheetLayout();
  // Layout opens are tabs at every viewport size. Only explicit shortcuts
  // create splits; the legacy drawer/sheet is for views outside the layout.
  const companionPanes = layoutPane.tabId !== null;
  const isMobileViewport = useMediaQuery("max-sm");
  // Focusing the composer without a tap raises the on-screen keyboard on touch devices.
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const [workspaceLayoutElement, setWorkspaceLayoutElement] = useState<HTMLDivElement | null>(null);
  const threadPanelPopoverAnchorRef = useRef<HTMLElement | null>(null);
  const [terminalUiLaunchContext, setTerminalUiLaunchContext] =
    useState<TerminalLaunchContext | null>(null);
  // Overrides chosen before a server thread's first turn; they belong to that thread only.
  const [pendingServerThreadEnvModeEntry, setPendingServerThreadEnvModeEntry] = useState<{
    readonly threadId: ThreadId;
    readonly mode: DraftThreadEnvMode;
  } | null>(null);
  const [pendingServerThreadBranchEntry, setPendingServerThreadBranchEntry] = useState<{
    readonly threadId: ThreadId;
    readonly branch: string | null;
  } | null>(null);
  const [
    pendingServerThreadStartFromOriginByThreadId,
    setPendingServerThreadStartFromOriginByThreadId,
  ] = useState<Record<string, boolean>>({});
  const legendListRef = useRef<LegendListRef | null>(null);
  const conversationArea = workspaceAreaProps("conversation", 1, gt`Conversation`);
  const [composerOverlayElement, setComposerOverlayElement] = useState<HTMLDivElement | null>(null);
  const [composerTimelineInset, setComposerTimelineInset] = useState(0);
  const composerTimelineInsetRef = useRef(0);
  const [composerReservedHeight, setComposerReservedHeight] = useState(0);
  const composerReservedHeightRef = useRef(0);
  const composerExpandedHeightRef = useRef(0);
  const [scrollToEndClearance, setScrollToEndClearance] = useState(0);
  const fanoutSelectionsAtom = draftFanoutSelectionsAtom(routeThreadKey);
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);
  const multipleModelSelections = useAtomValue(fanoutSelectionsAtom);
  const setMultipleModelSelections = (
    selections: SetStateAction<ReadonlyArray<ModelSelection> | null>,
  ) => {
    appAtomRegistry.update(fanoutSelectionsAtom, (current) =>
      typeof selections === "function" ? selections(current) : selections,
    );
  };
  const setMultipleModelSelectionsStable = useStableCallback(setMultipleModelSelections);
  const feedbackUploadsInFlightRef = useRef(new Set<string>());

  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef),
  );

  const fallbackDraftProjectRef = draftThread
    ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
    : null;
  const fallbackDraftProject = useProject(fallbackDraftProjectRef);
  const localDraftError = serverThread
    ? null
    : ((draftId ? localDraftErrorsByDraftId[draftId]?.message : null) ?? null);
  const localServerError = localServerErrorsByThreadKey[routeThreadKey]?.message ?? null;
  const promotedDraftError =
    serverThread && draftId ? localDraftErrorsByDraftId[draftId] : undefined;
  if (promotedDraftError !== undefined && draftId) {
    const remainingDraftErrors = { ...localDraftErrorsByDraftId };
    delete remainingDraftErrors[draftId];
    setLocalDraftErrorsByDraftId(remainingDraftErrors);
    const currentEntry = localServerErrorsByThreadKey[routeThreadKey];
    if (
      currentEntry === undefined ||
      (currentEntry.at <= promotedDraftError.at &&
        currentEntry.message !== promotedDraftError.message)
    ) {
      setLocalServerErrorsByThreadKey({
        ...localServerErrorsByThreadKey,
        [routeThreadKey]: promotedDraftError,
      });
    }
  }
  const draftDefaultModelSelection = draftThread
    ? resolveProjectSettings(
        settings,
        fallbackDraftProject?.id ?? null,
        fallbackDraftProject ?? undefined,
      ).settings.defaultModelSelection
    : null;
  const draftProviders = draftThread
    ? (providersByEnvironment.get(draftThread.environmentId) ?? EMPTY_PROVIDERS)
    : EMPTY_PROVIDERS;
  const draftResolvedDefaultSelection = draftThread
    ? (draftDefaultModelSelection ??
      resolveProjectDefaultProviderModelSelection(draftProviders, settings, draftThread.projectId))
    : null;
  const draftFallbackResetDeadlines = (() => {
    if (!draftThread || !draftResolvedDefaultSelection || !settings.fallbackModelSelection) {
      return EMPTY_DEADLINES;
    }
    const deadlines: number[] = [];
    for (const instanceId of [
      draftResolvedDefaultSelection.instanceId,
      settings.fallbackModelSelection.instanceId,
    ]) {
      const provider = draftProviders.find((entry) => entry.instanceId === instanceId);
      for (const window of provider?.usageLimits?.windows ?? []) {
        if ((window.usedPercent ?? 0) < 100 || !window.resetsAt) continue;
        const resetsAtMs = Date.parse(window.resetsAt);
        if (Number.isFinite(resetsAtMs)) deadlines.push(resetsAtMs);
      }
    }
    return deadlines;
  })();
  const draftModelNowMs = useNowAfterDeadlines(draftFallbackResetDeadlines);
  const draftModelResolution = draftThread
    ? resolveNewThreadModelSelection({
        defaultSelection: draftResolvedDefaultSelection,
        fallbackSelection: settings.fallbackModelSelection,
        providers: draftProviders,
        settings,
        projectId: draftThread.projectId,
        now: draftModelNowMs,
      })
    : null;
  const draftFallback = draftModelResolution?.fallback ? draftModelResolution : null;
  const localDraftThread = draftThread
    ? buildLocalDraftThread(
        threadId,
        draftThread,
        (draftFallback ? draftFallback.selection : draftDefaultModelSelection) ??
          NO_PROVIDER_MODEL_SELECTION,
        messages,
      )
    : undefined;
  const isServerThread = serverThread !== null;
  const serverThreadProviders = serverThread
    ? (providersByEnvironment.get(serverThread.environmentId) ?? [])
    : [];
  const serverThreadModelSelection = serverThread
    ? resolveUnstartedThreadModelSelection(serverThread, serverThreadProviders, () =>
        resolveProjectDefaultProviderModelSelection(
          serverThreadProviders.filter((provider) => provider.installed),
          settings,
          serverThread.projectId,
        ),
      )
    : null;
  const activeThread =
    serverThread && serverThreadModelSelection
      ? serverThreadModelSelection === serverThread.modelSelection
        ? serverThread
        : { ...serverThread, modelSelection: serverThreadModelSelection }
      : localDraftThread;
  const serverLatestRun = serverRunState?.latestRun ?? null;
  const serverActivityRun = serverRunState?.activityRun ?? null;
  const serverRuntime = serverRunState?.runtime ?? null;
  const runlessWorkStartedAt = serverRunState?.runlessWorkStartedAt ?? null;
  const providerSubagentStatus = serverRunState?.providerSubagentStatus ?? null;
  const sideThreadKind = serverThread === null ? null : sideThreadKindOf(serverThread.source);
  const isProviderSubagent =
    sideThreadKind !== null && sideThreadComposer(sideThreadKind) === "read-only";
  const supportsProviderSwitchingViaHandoff = threadSupportsProviderHandoff(serverProjection);
  const activeLatestRun = isServerThread ? serverLatestRun : (activeThread?.latestRun ?? null);
  const activeActivityRun = isServerThread ? serverActivityRun : (activeThread?.latestRun ?? null);
  const composerActivityRunId = (activeActivityRun ?? activeLatestRun)?.runId;
  const composerTasks = useThreadStructureValue(routeThreadDetailRef, selectTaskLists).findLast(
    (item) => item.runId === composerActivityRunId,
  );
  const activeRuntime = isServerThread ? serverRuntime : (activeThread?.runtime ?? null);
  const hasHeldQueuedRuns =
    isServerThread &&
    serverProjection?.runs.some((run) => run.status === "queued" && run.queueHeld === true) ===
      true;
  const canPauseCodexTurn = isServerThread && serverRunState?.canPauseCodexTurn === true;
  const codexResumeRunId = isServerThread ? (serverRunState?.codexResumeRunId ?? null) : null;
  const codexRetryNotice = isServerThread ? (serverRunState?.codexRetryNotice ?? null) : null;
  // A held queue resumes as upstream does; otherwise a paused Codex run continues.
  const resumableRunId =
    codexResumeRunId !== null && !hasHeldQueuedRuns
      ? codexResumeRunId
      : isServerThread
        ? (serverRunState?.resumableRunId ?? null)
        : null;
  const canResume =
    serverProjection !== null &&
    canResumeThread(serverProjection, resumableRunId, hasHeldQueuedRuns);
  // Workflow threads open with a script; their replacement plan lives on the parent's coordinator row.
  const workflowOpeningParentId =
    serverProjection === null
      ? null
      : workflowOpeningParentThreadId({
          thread: serverProjection.thread,
          messages: serverProjection.messages,
        });
  const workflowOpeningParentProjection = useThreadOutline(
    workflowOpeningParentId === null
      ? null
      : scopeThreadRef(environmentId, workflowOpeningParentId),
  );
  const workflowOpening =
    serverProjection === null || workflowOpeningParentId === null
      ? null
      : resolveWorkflowOpening(
          {
            thread: serverProjection.thread,
            messages: serverProjection.messages,
            parentSubagents: workflowOpeningParentProjection?.projection.subagents ?? null,
          },
          messages,
        );
  const delegatedFrom = activeThread?.delegatedFrom ?? null;
  const origin = activeThread
    ? resolveThreadOrigin(
        {
          lineage: activeThread.lineage,
          forkedFrom: activeThread.forkedFrom,
          delegatedFrom,
          workflowRun: activeThread.workflowRun,
          launchedFrom: serverProjection?.thread.launchedFrom ?? null,
        },
        environmentId,
      )
    : null;
  const originRef = origin === null || origin.kind === "workflow" ? null : origin.ref;
  const originTitle = useThreadTitle(originRef, environmentId);
  // Named beside the thread when it is on another machine.
  const originEnvironmentId =
    delegatedFrom?.environmentId ??
    (originRef !== null && originRef.environmentId !== environmentId
      ? originRef.environmentId
      : null);
  const originEnvironmentLabel = useEnvironmentLabel(originEnvironmentId);
  const { threadError, sessionDismissal: threadErrorSessionDismissal } = resolveThreadErrorBanner({
    isServerThread,
    localServerError,
    localDraftError,
    runtimeError: serverRuntime?.lastError ?? null,
    runtimeErrorSource: serverRuntime?.lastErrorSource ?? null,
  });
  const threadErrorBannerKey =
    threadErrorSessionDismissal === null
      ? null
      : getThreadErrorBannerKey(
          routeThreadKey,
          threadErrorSessionDismissal.error,
          threadErrorSessionDismissal.source,
        );
  const visibleThreadError = shouldShowThreadErrorBanner(
    routeThreadKey,
    threadError,
    isThreadErrorBannerDismissedForSession(threadErrorBannerKey),
  )
    ? threadError
    : null;
  const [, setThreadErrorBannerDismissTick] = useState(0);
  const threadErrorIsServerRuntimeError =
    localServerError === null && visibleThreadError === serverRuntime?.lastError;
  const defaultRuntimeMode = resolveProjectSettings(settings, activeThread?.projectId ?? null)
    .settings.defaultRuntimeMode;
  const runtimeMode =
    composerRuntimeMode ??
    (isServerThread ? activeThread?.runtimeMode : undefined) ??
    defaultRuntimeMode;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const canCheckoutPullRequestIntoThread = canWriteSourceControl && isLocalDraftThread;
  const activeThreadId = activeThread?.id ?? null;
  // Turn items can lag projection hydration; keep the environment locked through that gap.
  const activeMessageCount = isServerThread
    ? Math.max(committedServerMessageIds.size, serverProjection?.messages.length ?? 0)
    : 0;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessionsRaw = useKnownTerminalSessions({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessions = (() => {
    if (activeThreadId === null || activeThreadKnownSessionsRaw === null) {
      return [];
    }
    return activeThreadKnownSessionsRaw.filter(
      (session) => session.target.threadId === activeThreadId,
    );
  })();
  const activeServerOrderedTerminalIds = activeThreadKnownSessions.map(
    (session) => session.target.terminalId,
  );
  const activeTerminalLabelsById = (() => {
    const labels = new Map<string, string>();
    for (const session of activeThreadKnownSessions) {
      labels.set(
        session.target.terminalId,
        resolveTerminalSessionLabel(session.target.terminalId, session.state.summary, messages),
      );
    }
    return labels;
  })();
  const activeThreadRef = useActiveThreadRef(activeThread);
  const activeThreadKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;
  const activeEnvironmentServerBrowser = useEnvironmentSupportsServerBrowser(
    activeThreadRef?.environmentId ?? null,
  );
  const browserAvailable = isPreviewSupportedInRuntime() || activeEnvironmentServerBrowser;
  const activeThreadShell = serverThread;
  const limitRecoveryRun =
    serverRuntime?.status === "failed" && serverRuntime.lastErrorClass === "usage_limit"
      ? (activeThreadShell?.latestRun ?? null)
      : null;
  const snoozedUntilMs = activeThreadShell?.snoozedUntil
    ? Date.parse(activeThreadShell.snoozedUntil)
    : null;
  const limitRecoveryNowMs = useNowAfter(snoozedUntilMs);
  const limitRecoveryResetAt =
    limitRecoveryRun === null || activeThreadShell === null
      ? null
      : threadLimitNoticeResetAt(activeThreadShell, limitRecoveryNowMs);
  // The recovery banner offers Wake now for a snooze it set.
  const limitRecoveryHoldsSnooze = limitRecoveryOwnsSnooze({
    runId: limitRecoveryRun?.runId,
    resetAt: limitRecoveryResetAt,
    recovery: activeThreadShell?.limitRecovery,
    snoozedUntil: activeThreadShell?.snoozedUntil,
  });
  // The run whose limit rows client-runtime hides (deriveUsageLimitNoticeRows).
  const usageLimitRunId =
    serverRuntime?.status === "failed" && serverRuntime.lastErrorClass === "usage_limit"
      ? (serverLatestRun?.runId ?? null)
      : null;
  const timelineThreadError =
    limitRecoveryRun !== null && visibleThreadError === serverRuntime?.lastError
      ? null
      : visibleThreadError;

  const [timelineAnchor, setTimelineAnchor] = useState<{
    readonly threadKey: string | null;
    readonly messageId: MessageId | null;
  }>({ threadKey: activeThreadKey, messageId: null });
  if (timelineAnchor.threadKey !== activeThreadKey) {
    setTimelineAnchor({ threadKey: activeThreadKey, messageId: null });
  }
  const timelineAnchorMessageId = timelineAnchor.messageId;
  // LegendList never recomputes anchored end-space geometry, leaving phantom scroll range after content fits.
  const anchorRunSettled = (() => {
    if (timelineAnchorMessageId === null) return false;
    const anchorRun = serverProjection?.runs.find(
      (run) => run.userMessageId === timelineAnchorMessageId,
    );
    if (anchorRun === undefined) return false;
    return (
      anchorRun.status !== "preparing" &&
      anchorRun.status !== "queued" &&
      anchorRun.status !== "starting" &&
      anchorRun.status !== "running" &&
      anchorRun.status !== "waiting"
    );
  })();
  if (anchorRunSettled) {
    setTimelineAnchor({ threadKey: activeThreadKey, messageId: null });
  }
  // In companion-pane mode the chat does not render the right panel, so avoid
  // subscribing to activeSurfaceId (which changes on every companion tab click).
  const popoutPanel = useRightPanelStore((state) =>
    poppedOut ? selectThreadRightPanelState(state.byThreadKey, activeThreadRef) : null,
  );
  const panel = popoutPanel && withoutConversationSurfaces(popoutPanel);
  const selectedSurface = useRightPanelStore((state) =>
    companionPanes || poppedOut
      ? null
      : selectActiveRightPanelSurface(state.byThreadKey, activeThreadRef),
  );
  const activeRightPanelSurface = panel
    ? panel.isOpen
      ? (panel.surfaces.find((surface) => surface.id === panel.activeSurfaceId) ?? null)
      : null
    : selectedSurface;
  const activeRightPanelKind = activeRightPanelSurface?.kind;
  const diffOpen = activeRightPanelKind === "diff";
  const storedPanelOpen = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, activeThreadRef).isOpen,
  );
  const rightPanelOpen = panel?.isOpen ?? storedPanelOpen;
  const storedSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, activeThreadRef).surfaces,
  );
  const rightPanelSurfaces = panel?.surfaces ?? storedSurfaces;
  const rightPanelMaximized = useRightPanelStore(
    (state) =>
      !companionPanes &&
      selectThreadRightPanelState(state.byThreadKey, activeThreadRef).maximized === true,
  );
  const shouldUsePlanSidebarSheet =
    !companionPanes && (prefersPlanSidebarSheet || layoutPane.narrow) && !rightPanelMaximized;
  const popoutFullWidth =
    poppedOut && rightPanelOpen && (rightPanelMaximized || shouldUsePlanSidebarSheet);
  const panelTabsRef = useRef<RightPanelTabsHandle>(null);
  const toggleMaximized = () => {
    if (!activeThreadRef || !rightPanelOpen) return false;
    useRightPanelStore.getState().setMaximized(activeThreadRef, !rightPanelMaximized);
  };
  const activePreviewMiniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, activeThreadRef),
  );
  const panelTerminalIds = new Set(
    rightPanelSurfaces.flatMap((surface) =>
      surface.kind === "terminal" ? surface.terminalIds : [],
    ),
  );
  const canReuseTerminal = activeThreadKnownSessionsRaw !== null;
  const previewPanelOpen = activeRightPanelKind === "preview" && browserAvailable;
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const rightPanelPresenceValue = {
    activeSurface: activeRightPanelSurface,
    surfaces: rightPanelSurfaces,
  };
  const rightPanelPresence = usePanelPresence(
    rightPanelOpen && activeThreadRef !== null,
    rightPanelPresenceValue,
    panelAnimationsActive,
    activeThreadKey,
    panelAnimationDurationMs,
  );
  const rightPanelPresent = rightPanelPresence.present;

  const rightPanelControlsInPanel =
    shouldUsePlanSidebarSheet && rightPanelPresent && rightPanelOpen;
  const rightPanelControlsAtRoot =
    rightPanelPresent && !shouldUsePlanSidebarSheet && !companionPanes;
  const renderedRightPanelSurface = rightPanelPresence.value?.activeSurface ?? null;
  // In a layout pane every shown surface is a tab of its own, not only the active one.
  const previewMiniPlayerVisible = companionPanes
    ? (rightPanelOpen ? rightPanelSurfaces : [null]).every((surface) =>
        shouldRenderPreviewMiniPlayer(activePreviewMiniPlayer?.source ?? null, surface),
      )
    : shouldRenderPreviewMiniPlayer(
        activePreviewMiniPlayer?.source ?? null,
        renderedRightPanelSurface,
      );
  const inlineRightPanelOwnsTitleBar =
    rightPanelOpen && !shouldUsePlanSidebarSheet && !companionPanes;
  const [threadPanelPopoverHandle] = useState(PopoverCreateHandle);
  const [chatCanvasStore] = useState(createChatCanvasStore);

  const latestRunSettled = isLatestRunSettled(activeLatestRun, activeRuntime);
  const activeThreadEnvironmentId = activeThread?.environmentId;
  const activeThreadProjectId = activeThread?.projectId;
  const activeProjectRef =
    activeThreadEnvironmentId !== undefined && activeThreadProjectId !== undefined
      ? scopeProjectRef(activeThreadEnvironmentId, activeThreadProjectId)
      : null;
  const activeProject = useProject(activeProjectRef);
  const canMoveWorkspace = useAtomValue(canMoveThreadWorkspaceAtom(environmentId));
  const workspacePath = activeThread?.worktreePath ?? activeProject?.workspaceRoot;
  const missingPath = missingWorkspacePath(serverRuntime?.lastError);
  const workspaceError =
    missingPath !== undefined || serverRuntime?.lastErrorCode === WORKSPACE_MISSING_ERROR_CODE;
  const workspaceRecovery = useEnvironmentQuery(
    isServerThread && workspacePath !== undefined && missingPath === workspacePath
      ? filesystemEnvironment.workspaceRecovery({
          environmentId,
          input: {
            path: workspacePath,
            failureKey: serverRuntime?.lastErrorSource ?? activeLatestRun?.runId ?? routeThreadKey,
          },
        })
      : null,
  );
  const missingWorkspace =
    isServerThread &&
    workspacePath !== undefined &&
    missingPath === workspacePath &&
    // A failed check, such as on a connection without filesystem read, must not block sending.
    workspaceRecovery.error === null &&
    workspaceRecovery.data?.entries[0]?.kind !== "directory"
      ? {
          path: workspacePath,
          canLeaveProject: activeThreadShell?.lineage.sideChat !== true,
          changeProject: !activeThread?.worktreePath && activeProject?.isScratch !== true,
          canMove:
            canMoveWorkspace &&
            canOperateThread &&
            activeThreadShell?.archivedAt === null &&
            activeThreadShell.lineage.relationshipToParent !== "subagent" &&
            threadCanStartHandoff(activeThreadShell.handoff),
        }
      : null;
  const activeProjectSettings = resolveProjectSettings(
    settings,
    activeProject?.id ?? null,
    activeProject ?? undefined,
  );
  const activeProjectScripts = activeProject ? resolveProjectScripts(settings, activeProject) : [];
  const { projectCloneBannerItem, projectCloneSendBlockReason } =
    useProjectCloneBanner(activeProjectRef);
  const activeProjectDefaultModelSelection =
    !isServerThread && draftFallback
      ? draftFallback.selection
      : activeProjectSettings.settings.defaultModelSelection;
  // A new thread in this project, in a new tab of this pane.
  const handleNewThreadInActiveProject = () => {
    if (activeProjectRef === null) return;
    void runInNewLayoutTab(() => handleNewThread(readNewThreadProjectRef(activeProjectRef)));
  };
  const projectGroupingSettings = selectProjectGroupingSettings(settings);
  const activeDraftLogicalProjectKey =
    !isServerThread && activeProject
      ? deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings)
      : undefined;
  const handleOpenDraftProjectSettings = () => {
    if (!activeDraftLogicalProjectKey) return;
    void navigate({
      to: "/projects/$projectKey",
      params: { projectKey: activeDraftLogicalProjectKey },
    });
  };
  const handleOpenDraftProjectSettingsStable = useStableCallback(handleOpenDraftProjectSettings);
  const activeEnvironmentBootstrapComplete = useEnvironmentShellHasSnapshot(
    activeThread?.environmentId ?? null,
  );
  const activeProjectKey = activeProject
    ? `${activeProject.environmentId}:${activeProject.workspaceRoot}`
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops file surfaces from the right panel store once bootstrap shows the thread has no workspace
  useEffect(() => {
    if (!activeThreadRef || !activeEnvironmentBootstrapComplete) return;
    useRightPanelStore.getState().reconcileFileSurfaces(activeThreadRef, activeProject !== null);
  }, [activeEnvironmentBootstrapComplete, activeProject, activeThreadRef]);

  const activeEnvironment =
    activeThread == null ? null : (environmentById.get(activeThread.environmentId) ?? null);
  const activeEnvironmentUnavailable =
    activeEnvironment !== null && activeEnvironment.connection.phase !== "connected";
  const activeEnvironmentUnavailableLabel = activeEnvironment?.label ?? null;
  const activeEnvironmentUnavailableState = (() => {
    if (!activeEnvironmentUnavailable || !activeEnvironmentUnavailableLabel || !activeEnvironment) {
      return null;
    }

    return {
      environmentId: activeEnvironment.environmentId,
      label: activeEnvironmentUnavailableLabel,
      connection: activeEnvironment.connection,
    };
  })() as EnvironmentUnavailableState | null;
  const activeProjectIsScratch =
    activeProject !== null &&
    isScratchProject(
      activeProject,
      environmentById.get(activeProject.environmentId)?.serverConfig?.scratchWorkspaceRoot ?? null,
    );
  const logicalProjectEnvironments = useLogicalProjectEnvironments(
    activeProject,
    activeProjectIsScratch && draftId !== null,
    draftId !== null,
  );
  const hasMultipleEnvironments = logicalProjectEnvironments.length > 1;
  const activeEnvironmentOption =
    logicalProjectEnvironments.find(
      (environment) => environment.environmentId === activeThread?.environmentId,
    ) ?? null;
  const showComposerEnvironmentIndicator = shouldShowEnvironmentIndicator({
    activeEnvironment: activeEnvironmentOption,
    canPickEnvironment: hasMultipleEnvironments,
  });

  const pullRequestLinking = usePullRequestLinking(environmentId);
  // Best effort: the thread already exists, so a failed link is only logged.
  const linkCheckoutPullRequest = useStableCallback((threadRef: ScopedThreadRef, url: string) => {
    pullRequestLinking.changeLink(threadRef, url, true).catch((error: unknown) => {
      console.warn("Failed to link the checked-out pull request to its thread.", error);
    });
  });
  const { handlePreparedPullRequestThreadStable, openPullRequestDialogStable } =
    usePullRequestDraftThread({
      routeKind,
      draftId,
      settings,
      projectGroupingSettings,
      activeProject,
      activeThreadKey,
      isServerThread,
      canCheckoutPullRequestIntoThread,
    });
  const serverConfig = activeThread
    ? (activeEnvironment?.serverConfig ?? null)
    : (primaryEnvironment?.serverConfig ?? null);
  const providerEnvironmentId = (activeThread ? activeEnvironment : primaryEnvironment)
    ?.environmentId;
  const gitCwd = activeProject
    ? projectScriptCwd({
        project: { cwd: activeProject.workspaceRoot },
        worktreePath: activeThread?.worktreePath ?? null,
      })
    : null;
  const providerStatuses = resolveProvidersForCwd(
    (providerEnvironmentId === undefined
      ? undefined
      : providersByEnvironment.get(providerEnvironmentId)) ?? EMPTY_PROVIDERS,
    gitCwd,
  );
  const composerModelSelectionApplies = draftModelSelectionApplies(
    { modelSelectionExplicit: composerModelSelectionExplicit },
    threadHasStarted(activeThread),
  );
  const selectedProviderByThreadId = composerModelSelectionApplies ? composerActiveProvider : null;
  // A handoff can start in the detail projection before the shell catches up.
  const composerThreadModelSelection =
    serverProjection &&
    serverProjection.thread.modelSelection.instanceId !== activeThread?.modelSelection.instanceId &&
    serverLatestRun?.requestedAt &&
    serverLatestRun.requestedAt > (activeThread?.latestRun?.requestedAt ?? "")
      ? serverProjection.thread.modelSelection
      : activeThread?.modelSelection;
  const threadProvider =
    composerThreadModelSelection?.instanceId ??
    activeProjectDefaultModelSelection?.instanceId ??
    null;
  const lockedProvider = deriveLockedProvider({
    thread: activeThread,
    selectedProvider: selectedProviderByThreadId,
    threadProvider,
    providers: providerStatuses,
  });
  const modelPickerLockedProvider = supportsProviderSwitchingViaHandoff ? null : lockedProvider;
  const pullRequestsCapabilityKnown = serverConfig !== null;
  const supportsPullRequests = serverConfig !== null;
  const attachmentEnvironmentConfig = environmentById.get(environmentId)?.serverConfig ?? null;
  const attachmentUploadsCapabilityKnown = attachmentEnvironmentConfig !== null;
  const supportsQuestionAttachments = attachmentEnvironmentConfig !== null;
  const supportsAttachmentUploads = attachmentEnvironmentConfig !== null;
  const { maxFileAttachmentBytes, indirectRoute } = environmentFileUploadLimit(
    attachmentEnvironmentConfig,
    Option.getOrNull(usePreparedConnection(environmentId)),
  );
  const hasSecuredKeys = useComposerDraftStore(
    (store) =>
      draftId !== null &&
      pastedSecretReferenceFiles(store.getComposerDraft(draftId)?.prompt ?? "").length > 0,
  );
  const workspaceLocked =
    Boolean(activeThread) &&
    isThreadEnvironmentLocked({
      messageCount: activeMessageCount,
      hasRuntime: activeRuntime !== null,
      activeProviderThreadId: serverThread?.activeProviderThreadId ?? null,
    });
  const machineLocked = workspaceLocked || hasSecuredKeys;
  // onEnvironmentChange only retargets an unsent draft. machineLocked alone does not
  // rule out a started thread: one whose machine is offline never loads its
  // messages, so it would otherwise be offered a machine picker that does nothing.
  const canChangeEnvironment =
    hasMultipleEnvironments && !machineLocked && draftId !== null && !draftThread?.promotedTo;

  const providerInstanceEntries = providerInstanceEntriesFor(
    providerStatuses,
    settings,
    activeProject?.id ?? null,
  );
  const activeThreadModelInstanceId = activeThread?.modelSelection.instanceId;
  const { selectedProviderEntry, requestedDriverKind } = resolveComposerProviderSelection({
    entries: providerInstanceEntries,
    candidateInstanceIds: [
      selectedProviderByThreadId,
      activeRuntime?.providerInstanceId,
      activeThreadModelInstanceId,
      activeProjectDefaultModelSelection?.instanceId,
    ],
    lockedProvider,
    lockedInstanceId: activeRuntime?.providerInstanceId ?? activeThreadModelInstanceId,
  });
  const selectedProvider = selectedProviderEntry?.driverKind ?? requestedDriverKind;
  const activeProviderInstanceId = selectedProviderEntry?.instanceId ?? null;
  // The draft's machine asks its placement where Auto would start the thread; no answer means
  // no machine it reaches takes placed work, so the draft has no Auto (patches/fleet-placement.md).
  const placementPreview = usePlacementPreview(
    draftId && !machineLocked && draftThread
      ? {
          environmentId: draftThread.environmentId,
          projectId: draftThread.projectId,
          // The provider the send will use, after falling back from an unavailable one.
          instanceId: activeProviderInstanceId,
          referencedEnvironments: composerReferencedEnvironments,
        }
      : null,
  );
  // While the first answer loads, Auto stays on, so a quick send is still placed.
  const placementAvailable = Boolean(
    draftId &&
    !machineLocked &&
    // An unanswered preview (still loading, or offline) keeps Auto; only a "no machine" answer drops it.
    (placementPreview.data === null
      ? placementPreview.isPending || placementPreview.error !== null
      : placementPreview.data.preview !== null),
  );
  const automaticEnvironment = Boolean(
    placementAvailable &&
    draftThread?.environmentSelection !== "manual" &&
    (!draftThread?.branch || draftThread.environmentSelection === "auto") &&
    !draftThread?.worktreePath,
  );
  const canOverrideServerThreadEnvMode = Boolean(
    isServerThread &&
    activeThread &&
    activeMessageCount === 0 &&
    activeThread.worktreePath === null &&
    !workspaceLocked,
  );
  // Placement keeps these here, as it does attachments, context and a worktree of a local base.
  // The server launches a No project worktree request in the thread's own folder, so the
  // repositories found in other No project threads' folders are never a choice.
  const worktreeRepositoryChoices = useWorktreeRepositoryChoices(
    activeProjectIsScratch ? null : activeProject,
    { revalidateOnReturn: isLocalDraftThread || canOverrideServerThreadEnvMode },
  );
  const rememberedWorktreeRepositories = useRememberedWorktreeRepositories(activeProject ?? null);
  // Only a new thread's draft holds a choice; anything else leaves it to the server's default.
  const worktreeRepositories = resolveWorktreeRepositorySelection({
    choices: worktreeRepositoryChoices.choices,
    chosen: isLocalDraftThread
      ? (draftThread?.worktreeRepositories ?? rememberedWorktreeRepositories)
      : undefined,
  }).strategyRepositories;
  // A triage prompt links this machine's playbook, a repository choice names its paths, and a
  // checked-out pull request is its checkout.
  const composerIsTriage = useComposerDraftStore((store) =>
    isTriagePrompt(store.getComposerDraft(composerDraftTarget)?.prompt ?? ""),
  );
  const placementStaysHere =
    composerHasContext ||
    composerIsTriage ||
    worktreeRepositories !== undefined ||
    checkoutPullRequestUrlToLink(draftThread) !== null ||
    // A new worktree or workspace from a local branch: the base is a commit only this machine has.
    (draftThread?.envMode === "worktree" &&
      draftThread.startFromOrigin !== true &&
      draftThread.branch != null);
  const autoUpdateEnvironments = automaticEnvironment
    ? logicalProjectEnvironments.flatMap(({ environmentId }) => {
        const environment = environmentById.get(environmentId);
        return environment ? [environment] : [];
      })
    : EMPTY_AUTO_UPDATE_ENVIRONMENTS;
  const systemComposerBannerItems = useSystemComposerBanners({
    activeEnvironment,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableState,
    activeThreadEnvironmentId: activeThread?.environmentId ?? null,
    serverConfig,
    hasMultipleRegisteredEnvironments: environments.length > 1,
    automaticEnvironment,
    autoUpdateEnvironments,
  });
  const activeProviderStatus = selectedProviderEntry?.snapshot ?? null;
  const activeUsageModel =
    [
      composerModelSelectionApplies ? composerSelectedModelSelection : null,
      activeThread?.modelSelection,
    ].find((selection) => selection?.instanceId === activeProviderInstanceId)?.model ?? null;
  const conversationProviderStatus =
    providerStatuses.find((status) => status.instanceId === activeRuntime?.providerInstanceId) ??
    activeProviderStatus;
  const supportsConversationRollback =
    canOperateThread &&
    conversationProviderStatus !== null &&
    conversationProviderStatus.supportsConversationRollback !== false;
  const phase = derivePhase(activeRuntime);
  const serverThreadId = serverThread?.id;
  const serverThreadEnvironmentId = serverThread?.environmentId;
  // Stable, so a chat view render does not re-render the composer and every hook it feeds.
  const setThreadError = useStableCallback(
    makeThreadErrorSetter({
      routeThreadRef,
      routeThreadKey,
      draftId,
      serverThreadRef:
        serverThreadId !== undefined && serverThreadEnvironmentId !== undefined
          ? { threadId: serverThreadId, environmentId: serverThreadEnvironmentId }
          : null,
      setLocalServerErrorsByThreadKey,
      setLocalDraftErrorsByDraftId,
    }),
  );
  const {
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    activePendingIsResponding,
    respondingRequestIds,
    onRespondToApproval: onRespondToApprovalStable,
    onDismissUserInput: onDismissUserInputStable,
    onSelectActivePendingUserInputOption: onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onSkipActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion: onPreviousActivePendingUserInputQuestionStable,
  } = usePendingThreadRequests({
    environmentId,
    activeThreadId,
    serverProjection,
    pendingRequests: serverPendingRequests,
    supportsQuestionAttachments,
    composerDraftTarget,
    setComposerDraftPrompt,
    promptRef,
    composerRef,
    setThreadError,
  });
  const [heldApprovalRequestIds, setHeldApprovalRequestIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onHeldRequestIdsChange = useStableCallback((requestIds: ReadonlySet<string>) => {
    setHeldApprovalRequestIds((current) => (shallow(current, requestIds) ? current : requestIds));
  });
  const activeThreadOutbox = useThreadDurableOutbox(
    activeThreadRef,
    serverAcknowledgedUserMessageIds,
  );
  // Ordinary sends made while disconnected wait in the outbox instead of failing.
  const offlineSendsQueue =
    activeEnvironmentUnavailable &&
    !queuedRunEdit.isEditing &&
    multipleModelSelections === null &&
    activePendingUserInput === null;
  const restoreOutboxMessageToComposer = (content: RestoredComposerContent) => {
    if (content.createsThread && draftId && draftThread?.promotedTo) {
      restoreFailedDraftThread(draftId, draftThread, draftThread.threadId);
    }
    const prompt =
      promptRef.current.trim().length > 0
        ? `${promptRef.current}\n\n${content.text}`
        : content.text;
    promptRef.current = prompt;
    const draftStore = useComposerDraftStore.getState();
    draftStore.setPrompt(composerDraftTarget, prompt);
    draftStore.addImages(composerDraftTarget, content.images);
    draftStore.addFiles(composerDraftTarget, content.files);
    composerRef.current?.resetCursorState({
      cursor: collapseExpandedComposerCursor(prompt, prompt.length),
      prompt,
      detectTrigger: true,
    });
  };
  const usageLimitSources = serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES;
  const resolvedApprovalDecisions = deriveResolvedApprovalDecisions(
    serverProjection?.runtimeRequests,
  );
  const childThreadApprovals = useAtomValue(childThreadApprovalsAtom(activeThreadRef));
  const visiblePendingApprovalCount = pendingApprovals.filter(
    (approval) => !heldApprovalRequestIds.has(approval.requestId),
  ).length;
  const onApprovalAnsweredStable = useStableCallback(() => {
    if (visiblePendingApprovalCount + childThreadApprovals.length <= 1 && layoutPane.focused) {
      requestAnimationFrame(() => composerRef.current?.focusAtEnd());
    }
  });
  // Answering an approval or question on any client resumes quota spending, so include it in the key.
  const usageLimitsKey =
    activeProviderInstanceId === null || (isServerThread && activeThread === undefined)
      ? null
      : [
          routeThreadKey,
          activeProviderInstanceId,
          activeThread?.latestRun?.runId ?? "",
          activePendingApproval?.requestId ?? activePendingUserInput?.requestId ?? "",
        ].join(":");
  const {
    banner: usageLimitsBanner,
    offered: providerOffersUsageLimits,
    open: openUsageLimits,
    clearFor: clearUsageLimitsFor,
  } = useUsageLimitsPanel({
    environmentId,
    providerEnvironmentId,
    threadKey: routeThreadKey,
    panelKey: usageLimitsKey,
    providerInstanceId: activeProviderInstanceId,
    model: activeUsageModel,
    providerDriver: activeProviderStatus?.driver ?? null,
    providers: providerStatuses,
    sources: usageLimitSources,
  });
  // Updating a queued message saves `/usage-limits` as its text.
  const usageLimitsOffered = providerOffersUsageLimits && !queuedRunEdit.isEditing;
  const {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    isPreparingWorktree: isLocallyPreparingWorktree,
    isSendBusy,
    localDispatchProviderInstanceId,
    backgroundSubmissionPending,
  } = useLocalDispatchState({
    environmentId,
    threadKey: routeThreadKey,
    activeThread,
    activeLatestRun,
    latestUserMessageId:
      serverProjection?.messages.findLast((message) => message.role === "user")?.id ?? null,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: activePendingUserInput?.requestId ?? null,
    threadError,
    threadMoving: activeThreadShell?.move?.state === "moving",
  });
  const optimisticCompactionMessage = optimisticUserMessages.at(-1);
  const latestServerUserItem = serverConversationRows.findLast(
    (row) => row.item.type === "user_message",
  )?.item;
  const compactRequestIsActive =
    (isSendBusy &&
      optimisticCompactionMessage !== undefined &&
      isCompactCommandMessage(optimisticCompactionMessage)) ||
    (latestServerUserItem?.type === "user_message" &&
      latestServerUserItem.text.trim().toLowerCase() === "/compact" &&
      latestServerUserItem.attachments.length === 0 &&
      latestServerUserItem.runId === activeActivityRun?.runId &&
      !isLatestRunSettled(activeActivityRun, activeRuntime));
  const compactionSettled = serverCompactionRows.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId === activeActivityRun?.runId &&
      (item.status === "completed" ||
        item.status === "failed" ||
        item.status === "interrupted" ||
        item.status === "cancelled"),
  );
  const compactionRunning = serverCompactionRows.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId !== null &&
      item.runId === activeRuntime?.activeRunId &&
      item.status === "running",
  );
  const compactCommandIsActive = compactRequestIsActive && !compactionSettled;
  const isCompacting =
    (isSendBusy || phase === "connecting" || phase === "running") &&
    (compactionRunning || compactCommandIsActive);
  const steerInput = {
    compactCommandIsActive,
    compactionRunning,
    activeRunId: activeRuntime?.activeRunId,
  };
  // Stop is read from the rows only for a run that could otherwise be steered.
  const steerableUnlessStopped =
    steerInput.activeRunId != null &&
    threadCanSteer(serverProjection, { ...steerInput, stopRequested: false });
  const stopRequestedRunIds = useThreadStructureValue(
    steerableUnlessStopped ? routeThreadDetailRef : null,
    selectStopRequestedRunIds,
  );
  const canSteer = threadCanSteer(serverProjection, {
    ...steerInput,
    stopRequested:
      steerInput.activeRunId != null && stopRequestedRunIds.includes(steerInput.activeRunId),
  });
  const isWorking = deriveTimelineWorking({
    phase,
    isSendBusy,
    isCompacting,
    runlessWorkStartedAt,
  });
  // Of the rows, the snapshot reads only the latest completed compaction.
  const activeContextWindow = deriveLatestContextWindowSnapshot(
    serverCompactionRows,
    activeThreadLiveTokenUsage,
    activeProviderThread,
  );
  const shellBackgroundTasks = shellPendingBackgroundTasks(serverThreadShell);
  const projectedBackgroundTasks = useThreadStructureValue(
    shellBackgroundTasks === null ? routeThreadDetailRef : null,
    selectPendingBackgroundTasks,
  );
  // Watches live only on the server, so the thread's structure lacks them (patches/durable-agent-watches.md).
  const pendingBackgroundTasks = shellBackgroundTasks ?? [
    ...projectedBackgroundTasks,
    ...(serverThreadShell?.pendingBackgroundTasks ?? []).filter(isAgentWatchTask),
  ];
  const backgroundWorkTurnItems = useThreadStructureValue(
    pendingBackgroundTasks.length > 0 ? routeThreadDetailRef : null,
    makeBackgroundWorkTurnItemsSelector(pendingBackgroundTasks),
  );
  const activeWorkStartedAt =
    deriveActiveWorkStartedAt(activeActivityRun, activeRuntime, localDispatchStartedAt) ??
    runlessWorkStartedAt;
  // Until the server has the run, a send shows the provider it is starting, not the thinking brain.
  const dispatchedProviderEntry =
    providerInstanceEntries.find((entry) => entry.instanceId === localDispatchProviderInstanceId) ??
    selectedProviderEntry;
  const dispatchedProviderStartup =
    dispatchedProviderEntry === undefined
      ? null
      : pendingProviderStartup(serverProjection, dispatchedProviderEntry.instanceId);
  const providerStartingRun =
    activeActivityRun?.providerStartingLabelMsg !== undefined
      ? activeActivityRun
      : isSendBusy &&
          dispatchedProviderEntry !== undefined &&
          dispatchedProviderStartup !== null &&
          (activeActivityRun === null || !ACTIVE_RUN_STATUSES.has(activeActivityRun.status))
        ? presentProviderStarting({
            instanceId: dispatchedProviderEntry.instanceId,
            driver: dispatchedProviderEntry.driverKind,
            displayName: dispatchedProviderEntry.snapshot.displayName,
            phase: dispatchedProviderStartup.phase,
          })
        : null;
  const activeRunPreparing = activeActivityRun?.status === "preparing";
  const sendQueuesBehindSetup =
    isServerThread && (activeRunPreparing || activeActivityRun?.status === "starting");
  const [setupQueueSendThreadKey, setSetupQueueSendThreadKey] = useState<string | null>(null);
  const downloadFileAttachment = async (attachment: ChatFileAttachment) => {
    const connection = readPreparedConnection(environmentId);
    if (!connection) {
      toastManager.add({ type: "error", title: gt`The environment is not connected.` });
      return;
    }

    try {
      const url = await resolveFileAttachmentUrl({
        attachment,
        environmentId,
        httpBaseUrl: connection.httpBaseUrl,
        createAssetUrl: createAttachmentAssetUrl,
      });
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = attachment.name;
      anchor.click();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not download ${{ name: attachment.name }}`,
        description: thrownErrorMessage(error, messages) ?? gt`The attachment is unavailable.`,
      });
    }
  };
  const downloadFileAttachmentStable = useStableCallback(downloadFileAttachment);
  const openFileAttachment = (attachment: ChatFileAttachment) => {
    if (activeThreadRef) {
      useRightPanelStore.getState().openAttachment(activeThreadRef, attachment);
      return;
    }
  };
  const openFileAttachmentStable = useStableCallback(openFileAttachment);
  const { timelineAttachmentUrlById } = useAttachmentPreviewHandoff({
    environmentId,
    threadId,
    serverVisibleTurnItems: serverConversationRows,
    handoff: optimisticState.handoff,
    blobPreviews: optimisticBlobPreviews,
    setOptimisticUserMessages: setHeldOptimisticUserMessages,
  });
  const anchoredTimelineMessages = feedbackSubmissions.flatMap((submission) =>
    submission.status === "interrupted"
      ? []
      : [
          { ...codexFeedbackMessage(submission, "user", messages), runId: null },
          { ...codexFeedbackMessage(submission, "assistant", messages), runId: null },
        ],
  );
  const needsChatViewWorkEntries =
    timelineAnchorMessageId !== null || anchoredTimelineMessages.length > 0;
  // ThreadTimeline derives the full work log. ChatView reads work rows, which every tool call
  // replaces, only for scroll anchoring and feedback placement; otherwise it keeps user messages
  // and question cards (for answer folding).
  const workRowsRef = needsChatViewWorkEntries ? routeThreadDetailRef : null;
  const serverWorkRows = useQuietThreadVisibleTurnItems(workRowsRef);
  const serverWorkNodes = useThreadNodes(workRowsRef);
  const timelineEntriesInput = {
    optimisticMessages: optimisticUserMessages,
    anchoredMessages: anchoredTimelineMessages,
    attachmentUrlById: timelineAttachmentUrlById,
    ...(serverProjection === null
      ? {}
      : { attempts: serverProjection.attempts, plans: serverProjection.plans }),
  };
  const serverTimelineRows = needsChatViewWorkEntries
    ? serverWorkRows.filter(isCompleteTurnItemRow)
    : serverConversationRows;
  const serverTimelineEntries = useIncrementalTimelineEntries(activeThreadKey, {
    ...timelineEntriesInput,
    ...(serverProjection === null ? {} : { nodes: serverWorkNodes }),
    visibleTurnItems: serverTimelineRows,
  });
  const draftTimelineEntries = optimisticUserMessages.map(
    (message) =>
      ({
        id: message.id,
        kind: "message",
        createdAt: message.createdAt,
        message,
      }) as const,
  );
  const timelineEntries = isServerThread ? serverTimelineEntries : draftTimelineEntries;
  const readPromptHistory = createPromptHistoryReader({
    threadRef: isServerThread ? routeThreadDetailRef : null,
    entries: timelineEntries,
    renderedRows: serverConversationRows,
  });
  const timelineMessages = timelineEntries.flatMap((entry) =>
    entry.kind === "message" ? [entry.message] : [],
  );
  const displayedTimelineKey = activeThreadKey ?? routeThreadKey;
  const deferredChat = use(DeferredChatContext);
  const [timelineInstance, setTimelineInstance] = useState({
    threadKey: displayedTimelineKey,
    revision: 0,
  });
  if (timelineInstance.threadKey !== displayedTimelineKey) {
    setTimelineInstance({
      threadKey: displayedTimelineKey,
      revision: timelineInstance.revision + (deferredChat ? 1 : 0),
    });
  }
  const displayedThreadRef = parseScopedThreadKey(displayedTimelineKey);
  const {
    worktreeSetup,
    isPreparingWorktree,
    blocksSend: worktreeSetupBlocksSend,
    retryableRunIds: retryableWorkspacePreparationRunIds,
    begin: beginWorktreeSetup,
    cancel: cancelWorktreeSetup,
    retryPreparation: onRetryWorkspacePreparationStable,
    openSetupTerminal: onOpenWorktreeSetupTerminal,
  } = useWorktreeSetup({
    routeThreadRef,
    ownerKey: draftId ?? routeThreadKey,
    activeThread,
    threadRef: activeThreadRef,
    threadDetailRef: routeThreadDetailRef,
    runs: serverProjection?.runs ?? EMPTY_RUNS,
    activityRun: activeActivityRun,
    localPreparing: isLocallyPreparingWorktree,
    sendQueuesBehindSetup,
    // Include optimistic sends to retire the row before the server echo.
    userMessages: timelineMessages.filter((message) => message.role === "user"),
  });
  const onCancelWorktreeSetupStable = useStableCallback(() => void cancelWorktreeSetup());
  const [dockedDraftHeroThreadKey, setDockedDraftHeroThreadKey] = useState<string | null>(null);
  const draftHeroDockRequested =
    activeThreadKey !== null && dockedDraftHeroThreadKey === activeThreadKey;
  const isDraftHeroState = resolveDraftHeroState({
    isLocalDraftThread,
    hasTimelineEntries: draftTimelineEntries.length > 0,
    isWorking,
    draftHeroDockRequested,
    backgroundSubmissionPending,
    hasWorktreeSetupCard: worktreeSetup !== null,
  });
  const {
    transitionGroupRef: draftHeroTransitionGroupRef,
    composerAnchorRef: draftHeroComposerAnchorRef,
    captureComposerRect: captureDraftHeroComposerRect,
  } = useDraftHeroLayoutTransition(
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
  );
  const turnDiffSummaries = useThreadCheckpointSummaries(routeThreadDetailRef);
  // The revert dialog reads only checkpoints, which keep their identity through tool updates.
  const checkpoints = serverProjection?.checkpoints;
  const checkpointScopes = serverProjection?.checkpointScopes;
  const availableRevertTurnCounts = deriveAvailableRevertTurnCounts(serverProjection);
  const threadStartCheckpointAvailable = useThreadStructureValue(
    routeThreadDetailRef,
    serverThreadHistory.hasMoreHistory
      ? selectThreadStartCheckpointInPagedHistory
      : selectThreadStartCheckpointInFullHistory,
  );

  const gitStatusCwd = activeThread?.worktreePath ?? gitCwd;
  const gitStatusAtom =
    gitStatusCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: gitStatusCwd },
        });
  // The mutation id changes with each finished tool; its readers subscribe to it themselves.
  const workspaceVisit = useWorkspaceVisit({
    threadKey: activeThreadKey,
    detailRef: routeThreadDetailRef,
    // A running thread can change the workspace after this visit's reads began.
    unloaded:
      routeThreadDetailRef !== null &&
      threadStatus !== "live" &&
      threadStatus !== "deleted" &&
      !threadRuntimeIsActive(serverThreadShell?.runtime),
  });
  const threadWorkspace = { detailRef: routeThreadDetailRef, visit: workspaceVisit };
  const gitStatusQuery = {
    data: useThreadChatGitStatus(environmentId, gitStatusCwd, threadWorkspace),
    refresh: useEnvironmentQueryRefresh(gitStatusAtom).refresh,
  };
  // A checkout, reset or pull changes files without a workspace mutation, so Files also keys on
  // Git's HEAD commit, or on its branch from a server that does not send the commit.
  const filesHead = gitStatusQuery.data?.headSha ?? gitStatusQuery.data?.refName ?? null;
  // Unsaved files open in the file dialog; surface tabs track their own.
  const [pendingDialogFiles, setPendingDialogFiles] = useState(EMPTY_PENDING_DIALOG_FILES);
  const onDialogFilePendingChange = useStableCallback((relativePath: string, pending: boolean) => {
    setPendingDialogFiles((current) => {
      const id = `file:${relativePath}`;
      if (current.has(id) === pending) return current;
      const next = new Set(current);
      if (pending) next.add(id);
      else next.delete(id);
      return next;
    });
  });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const backgroundThread = use(BackgroundThreadContext);
  // The details panel's git control takes the commit and push shortcut while it shows, so the
  // hidden "shortcut" control (a second copy of its queries and dialogs) mounts only without it.
  const [panelGitHostsShortcut, setPanelGitHostsShortcut] = useState(false);
  const ownerDocument = view.document;
  const scriptKeybindings =
    environmentById.get(environmentId)?.serverConfig?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS;
  const openInEnvironmentId = activeThread?.environmentId ?? environmentId;
  const availableEditors =
    environmentById.get(openInEnvironmentId)?.serverConfig?.availableEditors ?? [];
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const remoteOpenState = useRemoteOpenState(openInEnvironmentId);
  const showOpenInPicker = shouldShowOpenInPicker({
    activeProjectName: activeProject?.title,
    activeThreadEnvironmentId: openInEnvironmentId,
    primaryEnvironmentId: primaryEnvironment?.environmentId ?? null,
    hostEnvironmentId,
    remoteOpenMode: remoteOpenState.mode,
  });
  useOpenFavoriteEditorShortcut({
    enabled: showOpenInPicker && !backgroundThread,
    environmentId: openInEnvironmentId,
    keybindings,
    availableEditors,
    openInCwd: gitCwd,
  });
  const manualCompactionProviderAvailable = hasAvailableCompactionProvider({
    providers: providerInstanceEntries,
    driverKind: selectedProvider,
    instanceId: activeProviderInstanceId,
    lockedInstanceId: lockedProvider
      ? (activeRuntime?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null)
      : null,
  });
  const [resumeCompactionPermanentlyDismissed, setResumeCompactionPermanentlyDismissed] =
    useLocalStorage(
      `t3code:resume-compaction-dismissed:${environmentId}:${activeProviderInstanceId ?? "claudeAgent"}`,
      false,
      Schema.Boolean,
    );
  const nativeResumeCompactionDismissed = hasDismissedResumeCompaction(
    (serverProjection?.runtimeRequests ?? [])
      .filter((request) => request.kind === "user_input" && request.status === "resolved")
      .map((request) => ({
        kind: "user-input.resolved",
        payload: { answers: request.answers },
      })),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the server-reported resume compaction dismissal to localStorage
  useEffect(() => {
    if (nativeResumeCompactionDismissed && !resumeCompactionPermanentlyDismissed) {
      setResumeCompactionPermanentlyDismissed(true);
    }
  }, [
    nativeResumeCompactionDismissed,
    resumeCompactionPermanentlyDismissed,
    setResumeCompactionPermanentlyDismissed,
  ]);
  const [dismissedFallbackWindow, setDismissedFallbackWindow] = useLocalStorage(
    `t3code:fallback-notice-dismissed:${environmentId}`,
    null,
    DismissedFallbackWindowSchema,
  );
  const providerStatusDismissalKey = getProviderStatusDismissalKey(
    providerEnvironmentId,
    activeProviderStatus,
  );
  const providerStatusDismissed = useProviderStatusBannerDismissed(providerStatusDismissalKey);
  const visibleProviderStatus = shouldShowProviderStatusBanner(
    activeProviderStatus,
    providerStatusDismissed,
  )
    ? activeProviderStatus
    : null;
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeWorkspaceRoot = activeThreadWorktreePath ?? activeProjectCwd ?? undefined;
  const activeTerminalLaunchContext =
    terminalUiLaunchContext?.threadId === activeThreadId ? terminalUiLaunchContext : null;
  // A draft without a project (the scratch folder) never shows git controls.
  const liveIsGitRepo = gitStatusQuery.data?.isRepo;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records live git repo status in the session cache read while the status query is unavailable
  useEffect(() => {
    if (gitStatusCwd !== null && liveIsGitRepo !== undefined) {
      rememberCheckoutIsRepo(environmentId, gitStatusCwd, liveIsGitRepo);
    }
  }, [environmentId, gitStatusCwd, liveIsGitRepo]);
  const gitProjectIsScratch =
    activeProject !== null && isScratchProject(activeProject, serverConfig?.scratchWorkspaceRoot);
  const knownIsGitRepo =
    gitProjectIsScratch && !isServerThread
      ? false
      : (liveIsGitRepo ?? recallCheckoutIsRepo(environmentId, gitStatusCwd));
  const isGitRepo = knownIsGitRepo ?? !gitProjectIsScratch;
  const vcsKind = gitStatusQuery.data?.kind;
  // Git projects keep upstream's worktree flow (patches/workspaces.md).
  const managedWorkspaces = useManagedWorkspaces(
    environmentId,
    activeProject?.workspaceRoot,
    vcsKind,
    activeProject?.world,
  );
  // Every thread in a world gets its own thread world (patches/worlds.md).
  const canChooseWorkspace =
    activeProject?.world == null && (isGitRepo || managedWorkspaces !== null);
  // A plain folder holding tracked repositories has turn diffs without being a Git repository.
  const diffAvailable =
    isGitRepo ||
    (activeProject?.trackedFolders?.length ?? 0) > 0 ||
    turnDiffSummaries.some((summary) => summary.repositories !== undefined);
  // Provider-native subagents cannot take messages; approvals and questions go to the top-level parent.
  const showProviderSubagentBar = isProviderSubagent;
  const composerMounted = !showProviderSubagentBar;
  const providerSubagentModels = selectedProviderEntry?.models ?? EMPTY_PROVIDER_MODELS;
  // Providers can report dated model ids or aliases.
  const providerSubagentModelSlug = selectedProviderEntry
    ? resolveSelectableModel(
        selectedProviderEntry.driverKind,
        activeThread?.modelSelection.model,
        providerSubagentModels,
      )
    : null;
  const providerSubagentCatalogModel = providerSubagentModels.find(
    (model) => model.slug === providerSubagentModelSlug,
  );
  const providerSubagentModelLabel = providerSubagentCatalogModel
    ? getTriggerDisplayModelName(providerSubagentCatalogModel, selectedProviderEntry?.driverKind)
    : formatModelSlugName(activeThread?.modelSelection.model ?? "");
  const providerSubagentEffortLabel =
    activeThread === undefined
      ? null
      : formatModelSelectionEffort(
          activeThread.modelSelection,
          providerSubagentModels,
          reportedModelSelection,
        );

  const {
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
  } = useDraftEnvironmentRouting({
    draftId,
    envLocked: machineLocked,
    automaticEnvironment,
    placementPreview,
    placementStaysHere,
    sourceEnvironmentLabel: draftThread
      ? (environmentById.get(draftThread.environmentId)?.label ?? null)
      : null,
    activeProviderInstanceId,
    logicalProjectEnvironments,
    activeProjectKey,
    activeProjectIsScratch,
    projectGroupingSettings,
    sendInFlightRef,
  });

  const { focusComposer: focusComposerStable, scheduleComposerFocus: scheduleComposerFocusStable } =
    useComposerFocus(composerRef, layoutPaneFocusedRef);
  const canInterruptRunningThread =
    canOperateThread && deriveCanInterruptRunningThread(activeThread !== undefined, activeRuntime);
  const onInterrupt = async () => {
    if (
      !activeThread ||
      !readEnvironmentScope(activeThread.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const result = await interruptThreadTurn({
      environmentId,
      input: { threadId: activeThread.id },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThread.id,
        thrownErrorMessage(error, messages) ?? gt`Failed to interrupt the current turn.`,
      );
    }
  };
  const onInterruptStable = useStableCallback(onInterrupt);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window listener for the desktop snapshot event that focuses the composer
  useEffect(
    () => (embedded || poppedOut ? undefined : subscribeSnapShotComposerFocus(focusComposerStable)),
    [embedded, poppedOut, focusComposerStable],
  );
  const insertArtifactTemplate = (template: CodexArtifactTemplate) => {
    const composer = composerRef.current;
    if (!composer) return;

    const currentDraft = composer.getSendContext().prompt;
    const prompt = codexArtifactTemplatePromptToAppend(currentDraft, template);
    if (prompt !== null && !composer.insertTextAtEnd(prompt, { ensureLeadingBoundary: true })) {
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The composer is busy; try again once it is ready.`,
      });
      return;
    }
    scheduleComposerFocusStable();
  };
  const insertArtifactTemplateStable = useStableCallback(insertArtifactTemplate);
  const sendAppMessage = async (text: string, context?: OrchestrationMessageContext) => {
    if (!isServerThread || activeThreadId === null) {
      throw new Error(gt`Messages from apps need a started thread.`);
    }
    const result = await startThreadTurn({
      environmentId,
      input: {
        threadId: activeThreadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text,
          attachments: [],
          ...(context === undefined ? {} : { context }),
        },
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      throw error instanceof Error ? error : new Error(gt`Could not send the app's message.`);
    }
  };
  const sendAppMessageStable = useStableCallback(sendAppMessage);
  const queuedRunsControlRef = useRef<QueuedRunsControlHandle>(null);
  const steerNextQueuedMessage = (repeat = false) =>
    routeKind !== "draft" && queuedRunsControlRef.current?.steerNext(repeat) === true;
  const steerNextQueuedMessageStable = useStableCallback(steerNextQueuedMessage);

  const {
    startTerminal,
    addTerminalContextToDraftStable,
    lastInvokedScriptByProjectId,
    runProjectScriptStable,
    runShellCommandStable,
    toggleTerminalVisibilityStable,
    setTerminalOpenStable,
    shortcuts: terminalShortcuts,
  } = useChatTerminalActions({
    environmentId,
    composerRef,
    terminalUiState,
    activeThread,
    activeThreadId,
    activeThreadRef,
    activeProject,
    runningTerminalIds,
    activeServerOrderedTerminalIds,
    activeTerminalLabelsById,
    panelTerminalIds,
    canReuseTerminal,
    gitCwd,
    setTerminalUiLaunchContext,
    setThreadError,
  });
  // A hidden terminal pane stays in the chat's notch until cmd+J brings it back.
  const terminalToggleShortcutLabel = shortcutLabelForCommand(keybindings, "terminal.toggle");
  const hasHiddenTerminal =
    companionPanes && !terminalUiState.terminalOpen && terminalUiState.terminalIds.length > 0;
  const hiddenTerminalChip = (
    hasHiddenTerminal
      ? {
          shortcutLabel: terminalToggleShortcutLabel,
          running: activeThreadKnownSessions.some(
            (session) =>
              terminalUiState.terminalIds.includes(session.target.terminalId) &&
              session.state.status === "running",
          ),
          onShow: toggleTerminalVisibilityStable,
        }
      : null
  ) as HiddenTerminalChip | null;

  const {
    saveProjectScript: saveProjectScriptStable,
    updateProjectScript: updateProjectScriptStable,
    deleteProjectScript: deleteProjectScriptStable,
  } = useProjectScriptEditing({
    environmentId,
    project: activeProject,
    settings,
  });
  const canOperatePreview = useEnvironmentScope(
    activeThreadRef?.environmentId ?? null,
    AuthPreviewOperateScope,
  );
  const shownPreviewMiniPlayer =
    layoutPane.visible &&
    !backgroundThread &&
    activeThreadRef &&
    activePreviewMiniPlayer &&
    previewMiniPlayerVisible &&
    (activePreviewMiniPlayer.source.kind === "device" || canOperatePreview)
      ? activePreviewMiniPlayer
      : null;
  const canvasPreview = useThreadPreviewCanvasSource(activeThreadRef, shownPreviewMiniPlayer);
  const detailsCardThread = embedded ? null : activeThreadRef;
  const threadPanelInlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, detailsCardThread, "inline"),
  );
  // Selects only the mode, so canvas resizes rerender the chat view only when the
  // card switches presentation.
  const threadPanelPresentation = useStore(
    chatCanvasStore,
    (state) =>
      resolveChatCanvasModel({
        measurements: selectCanvasMeasurements(state, rightPanelOpen),
        detailsCardMeasurement: state.detailsCardMeasurement,
        threadRef: detailsCardThread,
        preview: canvasPreview,
        detailsCardInlineOpen: threadPanelInlineOpen,
      }).detailsCardMode,
  );
  const workspaceInDetails = !shouldShowComposerWorkspace({
    isServerThread,
    embedded,
    visibility: detailsVisibility,
  });
  const openWorkspaceDetailsStable = useStableCallback(() => {
    threadDetailsPanelRef.current?.openBranch(threadPanelPresentation);
  });
  const openStartedWorkspaceStable = useStableCallback(() => {
    if (workspaceInDetails) openWorkspaceDetailsStable();
    else branchToolbarRef.current?.openBranchPicker();
  });
  const threadPanelOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(
      state.threadPanelVisibilityByThreadKey,
      activeThreadRef,
      threadPanelPresentation,
    ),
  );
  const supportsThreadPullRequests = serverConfig !== null;
  const visiblePullRequests = visibleThreadPullRequests(
    (activeThreadShell ?? activeThread)?.pullRequests ?? [],
  );
  const visiblePullRequestCount = visiblePullRequests.length;
  const pullRequestsSurfaceAvailable =
    isServerThread && supportsThreadPullRequests && visiblePullRequestCount > 0;
  const linkedItemsSurfaceAvailable =
    pullRequestsSurfaceAvailable ||
    (isServerThread && (activeThreadShell?.issues?.length ?? 0) > 0);
  const { eligible: projectedSubagents, rolledBackOnlyChildThreadIds } =
    partitionProjectionSubagents(serverProjection);
  const pendingSubagentTasks = (activeThreadShell?.pendingBackgroundTasks ?? []).flatMap((task) =>
    task.kind === "subagent" ? [task] : [],
  );
  const subagentsOwnerRef = isServerThread && !embedded ? activeThreadRef : null;
  const rawChildSubagentShells = useDescendantSubagentShells(subagentsOwnerRef);
  const subagentChildShellsComplete = useSubagentChildShellsComplete(subagentsOwnerRef);
  const childSubagentShells = filterNonRolledBackSubagentShells(
    rawChildSubagentShells,
    rolledBackOnlyChildThreadIds,
  );
  const reopenedRemoteTasks = useReopenedRemoteTasks(subagentsOwnerRef);
  const hasActiveSubagents = hasActiveFamilySubagents({
    projectedSubagents,
    pendingSubagentTasks,
    runningSubagentCount: activeThreadShell?.runningSubagentCount ?? 0,
    childSubagentShells,
    reopenedRemoteTaskIds: reopenedRemoteTasks,
  });
  const subagentsSurfaceAvailable =
    isServerThread &&
    activeThreadId !== null &&
    (pendingSubagentTasks.length > 0 ||
      (activeThreadShell?.runningSubagentCount ?? 0) > 0 ||
      hasAnyThreadSubagents({
        currentThreadId: activeThreadId,
        projection: serverProjection,
        shells: childSubagentShells,
        childShellsComplete: subagentChildShellsComplete,
      }));
  // Built only from hook outputs that keep their identity, so the compiler reuses the map and
  // timeline rows skip a render each time this view does.
  let subagentRequests: ReadonlyMap<ThreadId, "approval" | "user_input"> | undefined;
  if (rawChildSubagentShells.length > 0) {
    const runs = serverProjection?.runs;
    const subagents = serverProjection?.subagents;
    const rolledBack = partitionProjectionSubagents(
      runs && subagents ? { runs, subagents } : null,
    ).rolledBackOnlyChildThreadIds;
    const next = new Map<ThreadId, "approval" | "user_input">();
    for (const shell of filterNonRolledBackSubagentShells(rawChildSubagentShells, rolledBack)) {
      const request = subagentRequest(shell);
      if (request) next.set(shell.id, request);
    }
    if (next.size > 0) subagentRequests = next;
  }
  const proactiveSubagents =
    isServerThread && !embedded
      ? deriveProactiveSubagentsKey({
          subagents: projectedSubagents,
          childSubagentShells,
          reopenedRemoteTaskIds: reopenedRemoteTasks,
        })
      : { key: null, activeKey: null };
  // The thread's own change request, placed against the project it belongs to. Without a
  // project there is nothing to resolve it against, so the caller falls back to the browser.
  const activeProjectRepository = sourceControlClients.repositorySelector(
    activeProject?.repositoryIdentity,
  );
  const {
    linked: linkedThreadPullRequest,
    linkedKey: linkedThreadPullRequestKey,
    hasDetail: hasLinkedPullRequestDetail,
  } = useThreadLinkedPullRequest({
    serverThreadRef: isServerThread ? activeThreadRef : null,
    environmentId: activeThreadRef?.environmentId ?? null,
    persisted: isServerThread
      ? (activeThreadShell?.linkedPullRequest ?? activeThread?.linkedPullRequest ?? null)
      : (activeThread?.linkedPullRequest ?? null),
    projectId: activeProject?.id ?? null,
    projectRepository: activeProjectRepository,
    threadBranch: activeThread?.branch ?? null,
    gitStatus: gitStatusQuery.data ?? null,
  });
  const proactivePullRequestsKey = pullRequestsSurfaceAvailable
    ? JSON.stringify(
        visiblePullRequests.map((link) => [link.host, link.repository, link.number]).sort(),
      )
    : linkedThreadPullRequestKey;
  const activeRunningTurnId = activeRuntime?.activeRunId ?? null;
  useProactivePanels({
    threadRef: isServerThread && !embedded ? activeThreadRef : null,
    enabled: settings.proactivePanelsEnabled && !shouldUsePlanSidebarSheet && !embedded,
    poppedOut,
    settingsHydrated: clientSettingsHydrated,
    threadDetailLoading,
    runningTurnId: activeRunningTurnId,
    latestRun: activeLatestRun,
    latestRunSettled,
    turnDiffSummaries,
    isGitRepo: gitStatusQuery.data?.isRepo,
    linkedPullRequest: linkedThreadPullRequest,
    hasLinkedPullRequestDetail,
    pullRequestsKey: proactivePullRequestsKey,
    pullRequestsCapabilityKnown,
    supportsPullRequests,
    pullRequestsSurfaceAvailable,
    visiblePullRequestCount,
    subagentsKey: proactiveSubagents.key,
    activeSubagentsKey: proactiveSubagents.activeKey,
    hasActiveSubagents,
    onDiffPanelOpen,
  });
  const persistThreadSettingsForNextTurn = async (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }): Promise<AtomCommandResult<void, unknown>> => {
    if (!serverThread) {
      return AsyncResult.success(undefined);
    }

    let result: AtomCommandResult<void, unknown> = AsyncResult.success(undefined);
    const metadataUpdate = resolveThreadMetadataUpdateForNextTurn({
      currentModelSelection: serverThread.modelSelection,
      currentBranch: serverThread.branch,
      ...(input.branch ? { nextBranch: input.branch } : {}),
    });
    if (metadataUpdate) {
      result = mapAtomCommandResult(
        await updateThreadMetadata({
          environmentId,
          input: {
            threadId: input.threadId,
            ...metadataUpdate,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.runtimeMode !== serverThread.runtimeMode) {
      result = mapAtomCommandResult(
        await setThreadRuntimeMode({
          environmentId,
          input: {
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.interactionMode !== serverThread.interactionMode) {
      result = mapAtomCommandResult(
        await setThreadInteractionMode({
          environmentId,
          input: {
            threadId: input.threadId,
            interactionMode: input.interactionMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
    }
    return result;
  };

  const {
    showScrollToBottom,
    timelineLiveFollowEnabled,
    revealHtmlRender,
    onComposerPageScrollKeyDownStable,
    onComposerPageScrollKeyUpStable,
    onComposerPageScrollReleaseStable,
    scrollToEnd,
    onTimelineAnchorReadyStable,
    onTimelineAnchorSizeChangedStable,
    onTimelineFooterGrowStable,
    onIsAtEndChangeStable,
    anchorNewTurn,
    attachTimelineViewport,
    attachComposerOverlay: attachFollowComposerOverlay,
  } = useTimelineFollow({
    legendListRef,
    loadOldestHistory: serverThreadHistory.hasMoreHistory ? loadOldestTimelineHistory : undefined,
    composerTimelineInset,
    routeThreadKey,
    activeThreadKey,
    isServerThread,
    detailLoaded: serverProjection !== null,
    conversationRows: serverConversationRows,
    workRows: serverWorkRows,
    threadStatus,
    activeActivityRun,
    activeRunningTurnId,
    timelineEntries,
    timelineAnchorMessageId,
    setTimelineAnchor,
  });
  const revealHtmlRenderStable = useStableCallback(revealHtmlRender);

  // Moving between panes keeps the workspace control the user chose in the pane it enters.
  const threadEntryPaneFocusedRef = useRef(layoutPane.focused);
  const keepsEnteredPaneFocus = useStableCallback(() => {
    if (isReturnedSurfaceFocus()) return true;
    if (threadEntryPaneFocusedRef.current || layoutPane.tabId === null) return false;
    const activeArea = ownerDocument.activeElement?.closest<HTMLElement>("[data-workspace-area]");
    return (
      activeArea?.closest<HTMLElement>("[data-layout-tab-id]")?.dataset.layoutTabId ===
      layoutPane.tabId
    );
  });
  const focusOpenedThreadComposer = useStableCallback(() => {
    if (!isCoveredByModal(composerOverlayElement)) focusComposerStable();
  });
  useFocusComposerOnThreadOpen(
    activeThreadRef,
    workspaceLayoutElement,
    !embedded && layoutPane.focused && !backgroundThread,
    terminalUiState.terminalOpen,
    isCoarsePointer ? ignoreComposerFocus : focusOpenedThreadComposer,
    keepsEnteredPaneFocus,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records pane focus after thread entry reads it, so the next entry knows it moved between panes
  useEffect(() => {
    threadEntryPaneFocusedRef.current = layoutPane.focused;
  }, [layoutPane.focused]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window focus listener that refocuses the composer after the window regains focus on a fine pointer
  useEffect(() => {
    if (
      embedded ||
      !activeThread?.id ||
      terminalUiState.terminalOpen ||
      isMobileViewport ||
      isCoarsePointer
    ) {
      return;
    }
    let frame: number | null = null;
    const doc = view.document;
    let focusedOnBlur = doc.activeElement;
    const onWindowBlur = () => {
      focusedOnBlur = doc.activeElement;
    };
    const onWindowFocus = () => {
      if (!layoutPaneFocusedRef.current) return;
      if (frame !== null) window.cancelAnimationFrame(frame);
      // Wait an extra frame after window focus so the composer treats focus as an expansion request.
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          frame = null;
          if (doc.fullscreenElement) return;
          if (doc.querySelector("[data-mcp-app-fullscreen]") !== null) return;
          // Tab in from the browser toolbar focuses a new control; switching windows back
          // restores the old one, which still yields to the composer.
          const active = doc.activeElement;
          if (active !== focusedOnBlur && active?.matches(":focus-visible")) return;
          if (
            !isInSideChatPane(doc.activeElement) &&
            shouldRefocusComposerOnWindowFocus(doc.activeElement, doc.getSelection())
          ) {
            focusComposerStable();
          }
        });
      });
    };
    view.addEventListener("blur", onWindowBlur);
    view.addEventListener("focus", onWindowFocus);
    return () => {
      view.removeEventListener("blur", onWindowBlur);
      view.removeEventListener("focus", onWindowFocus);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [
    activeThread?.id,
    embedded,
    focusComposerStable,
    isCoarsePointer,
    isMobileViewport,
    terminalUiState.terminalOpen,
    layoutPaneFocusedRef,
    view,
  ]);

  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
    preparingWorktree: isPreparingWorktree,
  });
  if (
    !canOverrideServerThreadEnvMode &&
    (pendingServerThreadEnvModeEntry !== null || pendingServerThreadBranchEntry !== null)
  ) {
    setPendingServerThreadEnvModeEntry(null);
    setPendingServerThreadBranchEntry(null);
  }
  const pendingServerThreadEnvMode =
    pendingServerThreadEnvModeEntry !== null &&
    pendingServerThreadEnvModeEntry.threadId === activeThread?.id
      ? pendingServerThreadEnvModeEntry.mode
      : null;
  const pendingServerThreadBranchEntryForThread =
    pendingServerThreadBranchEntry?.threadId === activeThread?.id
      ? pendingServerThreadBranchEntry
      : null;
  // Read here so the compiler caches the setter on the id alone: activeThreadId sits behind hook calls and the
  // thread object changes with every update, either of which rebuilds the details panel and overlay hosts.
  // The closure, not a stable wrapper: a checkout resolving after a thread switch must write its own thread.
  const pendingBranchThreadId = activeThread?.id ?? null;
  const setPendingServerThreadBranch = (branch: string | null) => {
    if (pendingBranchThreadId !== null) {
      setPendingServerThreadBranchEntry({ threadId: pendingBranchThreadId, branch });
    }
  };
  const envMode: DraftThreadEnvMode = canOverrideServerThreadEnvMode
    ? (pendingServerThreadEnvMode ?? draftThread?.envMode ?? derivedEnvMode)
    : derivedEnvMode;
  const activeThreadBranch =
    canOverrideServerThreadEnvMode && pendingServerThreadBranchEntryForThread !== null
      ? pendingServerThreadBranchEntryForThread.branch
      : (activeThread?.branch ?? null);
  const startFromOrigin = isLocalDraftThread
    ? (draftThread?.startFromOrigin ?? false)
    : canOverrideServerThreadEnvMode
      ? (pendingServerThreadStartFromOriginByThreadId[activeThread?.id ?? ""] ??
        activeProjectSettings.settings.newWorktreesStartFromOrigin)
      : false;

  const workspaceModesOffered = offersWorkspaceModes({
    isScratchProject: activeProjectIsScratch,
    isGitRepo,
    tracksGitRepositories: worktreeRepositoryChoices.tracksGitRepositories,
  });
  const showComposerContextStrip =
    !embedded &&
    shouldShowComposerContextStrip({
      isDraftHeroState,
      persistInActiveThreads: true,
      hasActiveProject: activeProject !== null && !showProviderSubagentBar,
      // jj projects choose too; a world's threads never do (patches/workspaces.md, worlds.md).
      workspaceModesOffered:
        activeProject?.world == null && (workspaceModesOffered || managedWorkspaces !== null),
      showEnvironmentIndicator: showComposerEnvironmentIndicator,
    });
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo: canChooseWorkspace,
    tracksGitRepositories: worktreeRepositoryChoices.tracksGitRepositories,
  });
  const prepareWorktreeOnEdit = useStableCallback(() => {
    if (!isLocalDraftThread || sendEnvMode !== "worktree" || activeWorktreePath) return;
    // A jj project's thread starts in a managed workspace, which never claims this worktree.
    if (managedWorkspaces !== null) return;
    createWorktreeWhileTyping(
      appAtomRegistry,
      vcsEnvironment,
      serverConfig,
      activeProject,
      activeThreadBranch,
      startFromOrigin,
    );
  });
  // jj keeps Git's HEAD detached, so a missing branch there is normal.
  const localCheckoutBranchMismatch =
    isServerThread && vcsKind !== "jj"
      ? resolveLocalCheckoutBranchMismatch({
          effectiveEnvMode: envMode,
          activeWorktreePath,
          activeThreadBranch,
          currentGitBranch: gitStatusQuery.data?.refName ?? null,
        })
      : null;
  const publishComposerOverlayHeight = (height: number) => {
    const nextHeight = Math.ceil(height);
    if (nextHeight <= 0) return;
    // The sync banner comes and goes within seconds. The timeline keeps its inset so the messages
    // hold still and the banner sits in the gap above the composer.
    const syncBanner = composerOverlayElement?.querySelector("[data-composer-sync-status]");
    const syncDock = syncBanner?.closest('[data-slot="composer-status-region"]');
    const syncBannerHeight = !syncBanner
      ? 0
      : (syncDock?.childElementCount === 1 ? syncDock : syncBanner).getBoundingClientRect().height;
    const timelineInset = Math.ceil(nextHeight - syncBannerHeight);
    if (composerTimelineInsetRef.current !== timelineInset) {
      composerTimelineInsetRef.current = timelineInset;
      setComposerTimelineInset(timelineInset);
    }
    // Reserve the expanded composer height for the terminal drawer and empty placeholder.
    // Keep it while the mobile strip collapses, but allow growth from approvals or tasks.
    // A hero overlay fills the pane, so reserve only its stack.
    const stack = composerOverlayElement?.querySelector<HTMLElement>(
      '[data-chat-composer-stack="true"]',
    );
    const expandedComposerHeight =
      isDraftHeroState && stack ? Math.ceil(stack.getBoundingClientRect().height) : nextHeight;
    const mobileCollapsed = Boolean(
      stack?.querySelector('[data-chat-composer-mobile-collapsed="true"]'),
    );
    if (!mobileCollapsed) composerExpandedHeightRef.current = expandedComposerHeight;
    const reservedHeight = Math.max(composerExpandedHeightRef.current, expandedComposerHeight);
    if (composerReservedHeightRef.current !== reservedHeight) {
      composerReservedHeightRef.current = reservedHeight;
      setComposerReservedHeight(reservedHeight);
    }
    const mainSurface = composerOverlayElement?.querySelector<HTMLElement>(
      '[data-chat-composer-main-surface="true"]',
    );
    const button =
      composerOverlayElement?.parentElement?.querySelector<HTMLElement>("[data-scroll-to-end]");
    const clearance =
      composerOverlayElement && mainSurface && button
        ? resolveScrollToEndClearance({
            overlayHeight: nextHeight,
            mainSurfaceTop: mainSurface.getBoundingClientRect().top,
            button: button.getBoundingClientRect(),
            attachments: Array.from(
              composerOverlayElement.querySelectorAll<HTMLElement>(
                '[data-composer-banner-surface="attached"]',
              ),
              (element) => element.getBoundingClientRect(),
            ),
          })
        : nextHeight;
    setScrollToEndClearance(clearance);
  };
  const publishComposerOverlayHeightStable = useStableCallback(publishComposerOverlayHeight);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the composer overlay element before paint for a new thread or composer mount
  useLayoutEffect(() => {
    if (!composerOverlayElement) return;
    composerTimelineInsetRef.current = 0;
    composerReservedHeightRef.current = 0;
    composerExpandedHeightRef.current = 0;
    publishComposerOverlayHeightStable(composerOverlayElement.getBoundingClientRect().height);
  }, [
    // A thread switch or a composer mount/unmount must re-measure the overlay for the new timeline.
    activeThreadKey,
    composerMounted,
    composerOverlayElement,
    publishComposerOverlayHeightStable,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the composer overlay element's size before paint and publishes its height
  useLayoutEffect(() => {
    if (!composerOverlayElement) return;

    const updateHeight = (entries: readonly ResizeObserverEntry[]) => {
      const overlayEntry = entries.find((entry) => entry.target === composerOverlayElement);
      publishComposerOverlayHeightStable(
        overlayEntry?.borderBoxSize[0]?.blockSize ??
          composerOverlayElement.getBoundingClientRect().height,
      );
    };

    updateHeight([]);
    // The hero overlay fills the pane, so the composer's own growth only shows on its stack.
    const stack = isDraftHeroState
      ? composerOverlayElement.querySelector<HTMLElement>('[data-chat-composer-stack="true"]')
      : null;
    return observeResize(
      stack ? [composerOverlayElement, stack] : composerOverlayElement,
      updateHeight,
    );
  }, [
    composerOverlayElement,
    isDraftHeroState,
    publishComposerOverlayHeightStable,
    // The scroll-to-bottom button changes the overlay's height without resizing the observed node first.
    showScrollToBottom,
  ]);
  const readActiveThreadReferenceCopyTarget = useActiveCopyReferenceReader({
    panelRef: embedded ? null : activeThreadRef,
    workspaceRoot: gitCwd ?? activeProjectCwd ?? null,
    thread:
      activeThreadRef === null || !isServerThread
        ? null
        : {
            threadRef: activeThreadRef,
            title: activeThread?.title ?? "",
            pullRequests: (activeThreadShell ?? activeThread)?.pullRequests,
            linkedPullRequestUrl:
              linkedThreadPullRequest?.url ??
              activeThreadShell?.branchPullRequest?.url ??
              activeThread?.branchPullRequest?.url ??
              null,
          },
  });
  const copyActiveThreadReference = () => {
    const target = readActiveThreadReferenceCopyTarget();
    if (target === null) return;
    void copyActiveReference(target, { notifySuccess: true });
  };
  const pullRequestPanelTarget = activeThread
    ? threadPullRequestPanelTarget({
        projectId: activeThread.projectId,
        pullRequests: visiblePullRequests,
        linkedPullRequest: linkedThreadPullRequest,
        branchPullRequest: activeThreadShell?.branchPullRequest ?? activeThread.branchPullRequest,
      })
    : null;
  const {
    onOpenToolDiffStable,
    openChangesFromThreadPanelStable,
    toggleThreadPanelStable,
    toggleSidePane,
    shortcuts: rightPanelShortcuts,
  } = useRightPanelActions({
    startTerminal,
    activeThreadRef,
    activeProject,
    activeRightPanelSurface,
    serverSettings: serverConfig?.settings ?? null,
    pullRequestPanelTarget,
    threadPanelPresentation,
    isServerThread,
    embedded,
    diffAvailable,
    browserAvailable,
    canOperatePreview,
    diffOpen,
    previewPanelOpen,
    supportsPullRequests,
    pullRequestsSurfaceAvailable: linkedItemsSurfaceAvailable,
    subagentsSurfaceAvailable,
    onDiffPanelOpen,
  });
  const {
    acknowledgeActiveThreadWoke,
    activeBranchMismatchKey,
    attentionNow,
    workNow,
    childInputNow,
    goalNow,
    handleSwitchCheckoutToThread,
    handleSwitchCheckoutToThreadStable,
    isRestoringThreadBranch,
    onOpenRelatedThreadStable,
    sendStandaloneCommand,
    setBranchMismatchDismissTick,
    showBranchMismatchBanner,
    threadStatusLine,
    shortcuts: threadLifecycleShortcuts,
  } = useThreadLifecycle({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    canOperateThread,
    clientSettingsHydrated,
    activeThread,
    activeThreadId,
    activeThreadRef,
    threadDetailRef: routeThreadDetailRef,
    activeThreadKey,
    activeThreadShell,
    threadDriver: lockedProvider,
    threadAsks: serverProjection?.thread.asks,
    asksOnPage,
    activeLatestRun,
    limitRecoveryHoldsSnooze,
    activeProjectCwd,
    serverConfig,
    runtimeMode,
    isWorking,
    // A waiting run is checkpoint drain; Stop there reaches its background work.
    runIsLive: (isWorking && activeRuntime?.status !== "waiting") || phase === "connecting",
    pendingBackgroundTasks,
    turnItems: backgroundWorkTurnItems,
    timelineEntries,
    revealHtmlRender,
    activePendingApproval,
    activePendingUserInput,
    localCheckoutBranchMismatch,
    gitStatusQuery,
    composerRef,
    composerDraftTarget,
    sendInFlightRef,
    setOptimisticUserMessages,
    setThreadError,
    clearUsageLimitsFor,
    beginLocalDispatch,
    resetLocalDispatch,
    scrollToEnd,
    persistThreadSettingsForNextTurn,
  });
  const originLink = (() => {
    if (origin === null) return null;
    if (origin.kind === "workflow") {
      const { environmentId: env, runId: run, workflow, step } = origin.run;
      const title = `${workflow}: ${step}`;
      return {
        kind: origin.kind,
        title,
        description: gt`Open workflow run: ${{ title }}`,
        open: (): void => void navigate({ to: "/workflows", search: { env, run } }),
      };
    }
    const { ref } = origin;
    const isSource = origin.kind === "fork" || origin.kind === "launched";
    const title =
      originTitle || origin.title?.trim() || (isSource ? gt`Source thread` : gt`Parent thread`);
    // Embedded, the parent is the view around it.
    const showsOrigin =
      (embedded && origin.kind === "side-chat") ||
      (parentPanel !== undefined && scopedThreadKey(parentPanel.hostRef) === scopedThreadKey(ref));
    return {
      kind: origin.kind,
      title,
      description:
        origin.kind === "fork"
          ? gt`Forked from ${{ title }}`
          : origin.kind === "launched"
            ? gt`Started by ${{ title }}`
            : gt`Open parent thread: ${{ title }}`,
      ...(originEnvironmentId !== null
        ? { environmentLabel: originEnvironmentLabel ?? activeThread?.linkOrigin?.label ?? "" }
        : {}),
      ...(showsOrigin
        ? {}
        : {
            open: (): void => void onOpenRelatedThreadStable(ref.threadId, ref.environmentId),
          }),
    };
  })();
  const openOriginStable = useStableCallback(() => originLink?.open?.());
  // A fork names its source where it branched off, and a launch in its first message.
  const timelineOriginLink =
    originLink === null || originLink.kind === "fork" || originLink.kind === "launched"
      ? null
      : {
          title: originLink.title,
          sideChat: originLink.kind === "side-chat",
          ...("environmentLabel" in originLink
            ? { environmentLabel: originLink.environmentLabel }
            : {}),
          ...(originLink.kind === "workflow"
            ? { relation: { label: gt`Step of the workflow run`, actionLabel: gt`Open run` } }
            : {}),
          ...(originLink.open === undefined ? {} : { open: openOriginStable }),
        };
  const activeThreadHasCompactableConversation = hasCompactableConversation({
    visibleTurnItems: serverConversationRows,
    hasMoreHistory: serverThreadHistory.hasMoreHistory,
    latestUserMessageAt: serverThread?.latestUserMessageAt ?? null,
  });
  const freshSessionAvailable =
    activeMessageCount > 0 && serverConfig?.environment.capabilities.freshContext === true;
  const freshSessionArmed = useFreshSessionArmed(routeThreadKey);
  const freshSessionPending = freshSessionAvailable && freshSessionArmed;
  const pendingHandoffSelection =
    (composerModelSelectionApplies ? composerSelectedModelSelection : null) ??
    composerThreadModelSelection;
  const pendingHandoffSelectionUsable = providerInstanceEntries.some(
    (entry) =>
      entry.instanceId === pendingHandoffSelection?.instanceId &&
      entry.enabled &&
      entry.isAvailable,
  );
  // The active provider thread stays the previous provider's until the new one's run starts, which
  // is after the pending handoff is committed.
  const contextWindowIsSelectedProviders =
    activeProviderThread === undefined ||
    !pendingHandoffSelectionUsable ||
    pendingHandoffSelection == null ||
    canContinueConversation(
      activeProviderThread.providerInstanceId,
      pendingHandoffSelection.instanceId,
      providerStatuses,
    );
  const usablePendingHandoffSelection = pendingHandoffSelectionUsable
    ? pendingHandoffSelection
    : null;
  const pendingHandoff = resolvePendingHandoff(
    useThreadStructureValue(routeThreadDetailRef, selectPendingHandoffSource),
    usablePendingHandoffSelection,
    providerStatuses,
    freshSessionPending,
  );
  // A send in flight is already taking the merged context along.
  const mergeBackPending =
    !isSendBusy &&
    hasPendingMergeBack(serverProjection?.thread.id, serverProjection?.contextTransfers);
  const compactThreadUnavailable =
    !canOperateThread ||
    !activeThread ||
    !activeThreadHasCompactableConversation ||
    !activeProject ||
    !isServerThread ||
    !manualCompactionProviderAvailable ||
    isRevertingCheckpoint ||
    threadDetailLoading ||
    isPreparingWorktree ||
    activeEnvironmentUnavailable ||
    feedbackUploading ||
    pendingApprovals.length > 0 ||
    pendingUserInputs.length > 0;
  // A typed /compact queues behind a running turn, so only the immediate compaction waits for idle.
  const compactDisabled = compactThreadUnavailable || isWorking || missingWorkspace !== null;
  const compactUnavailableReason = !compactDisabled
    ? null
    : isWorking
      ? gt`Compact when the agent finishes`
      : pendingApprovals.length > 0 || pendingUserInputs.length > 0
        ? gt`Answer the pending request first`
        : !manualCompactionProviderAvailable
          ? gt`This provider cannot compact on request`
          : !activeThreadHasCompactableConversation
            ? gt`Nothing to compact yet`
            : gt`Compacting is unavailable right now`;
  // The context window is the current conversation's, so neither a handoff destination nor
  // the fresh session armed by /clear inherits it.
  const resumeCompactionDeadlineMs =
    activeContextWindow &&
    pendingHandoff === null &&
    !freshSessionPending &&
    resolveIdleCompaction(
      settings,
      activeProviderInstanceId ?? ProviderInstanceId.make("claudeAgent"),
    ) !== "off" &&
    !resumeCompactionPermanentlyDismissed &&
    !nativeResumeCompactionDismissed &&
    !compactDisabled &&
    !hasHeldQueuedRuns &&
    multipleModelSelections === null
      ? resumeCompactionAvailableAtMs({
          provider: selectedProvider,
          usedTokens: activeContextWindow.usedTokens,
          updatedAt: activeContextWindow.updatedAt,
          promptCacheTtlMs: activeThreadLiveTokenUsage?.promptCacheTtlMs,
        })
      : null;
  const resumeCompactionAvailable = useDeadlinePassed(resumeCompactionDeadlineMs);
  const resumeCompactionTokens =
    activeContextWindow && resumeCompactionAvailable ? activeContextWindow.usedTokens : null;
  const [fullHistoryThreadKeys, setFullHistoryThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const keepFullHistory = fullHistoryThreadKeys.has(routeThreadKey);
  const setKeepFullHistory = (threadKey: string, keep: boolean) => {
    setFullHistoryThreadKeys((current) => {
      if (current.has(threadKey) === keep) return current;
      const next = new Set(current);
      if (keep) next.add(threadKey);
      else next.delete(threadKey);
      return next;
    });
  };
  // While a question, approval or queued edit owns the composer, its text belongs to that, not the next send.
  const canRunThreadCommand =
    activePendingApproval === null && pendingUserInputs.length === 0 && !queuedRunEdit.isEditing;
  const freshSessionCommandAvailable = freshSessionAvailable && canRunThreadCommand;
  const composerDraftTargetKey = composerTargetKey(composerDraftTarget);
  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey);
  const cancelHeldSendStable = useStableCallback(() => {
    cancelHeldComposerSend(composerDraftTargetKey);
    focusComposerStable();
  });
  const toggleKeepFullHistory = () => {
    cancelHeldComposerSend(composerDraftTargetKey);
    setKeepFullHistory(routeThreadKey, !keepFullHistory);
  };
  const toggleKeepFullHistoryStable = useStableCallback(toggleKeepFullHistory);
  const armFreshSessionStable = useStableCallback(() => armFreshSession(routeThreadKey));
  const handleRestoreThreadBranch = () => {
    if (!canWriteSourceControl) return;
    if (gitStatusQuery.data?.hasWorkingTreeChanges) {
      if (activeThreadKey !== null) openBranchRestoreConfirm(activeThreadKey);
      return;
    }
    void handleSwitchCheckoutToThread();
  };
  const handleRestoreThreadBranchStable = useStableCallback(handleRestoreThreadBranch);
  const feedbackBannerItems = feedbackSubmissions.flatMap((submission) => {
    const item = feedbackBannerItem(
      submission,
      () => {
        setFeedbackSubmissionsByThreadKey((current) => ({
          ...current,
          [routeThreadKey]: (current[routeThreadKey] ?? []).filter(
            (entry) => entry.id !== submission.id,
          ),
        }));
      },
      messages,
    );
    return item ? [item] : [];
  });
  // Dismissing hides this run's limit notice until the run or its reset time changes.
  const [dismissedLimitRecoveryKey, setDismissedLimitRecoveryKey] = useState<string | null>(null);
  const limitRecoveryKey =
    limitRecoveryRun !== null
      ? `${limitRecoveryRun.runId}:${serverRuntime?.usageLimitResetAt ?? ""}`
      : null;
  const limitRecoveryBanner = useUsageLimitRecoveryBannerItem(
    limitRecoveryKey !== null &&
      limitRecoveryKey !== dismissedLimitRecoveryKey &&
      limitRecoveryRun !== null &&
      activeThreadShell !== null
      ? {
          runId: limitRecoveryRun.runId,
          errorCode: serverRuntime?.lastErrorCode ?? null,
          resetAt: limitRecoveryResetAt,
          isRetry: limitRecoveryResetAt !== (activeThreadShell.runtime?.usageLimitResetAt ?? null),
          stoppedAt:
            limitRecoveryRun.completedAt ??
            limitRecoveryRun.requestedAt ??
            activeThreadShell.updatedAt,
          settled: activeThreadShell.settledOverride === "settled",
          requestPending: pendingApprovals.length > 0 || pendingUserInputs.length > 0,
          recovery: activeThreadShell.limitRecovery ?? null,
          snoozedUntil: activeThreadShell.snoozedUntil,
          timestampFormat,
          onChange: async (limitRecovery) => {
            const result = await updateThreadMetadata({
              environmentId,
              input: { threadId: activeThreadShell.id, limitRecovery },
            });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          },
          onDismiss: () => setDismissedLimitRecoveryKey(limitRecoveryKey),
        }
      : null,
    messages,
  );
  const placementWait = activeThreadShell === null ? null : placementWaitOf(activeThreadShell);
  const startWaitingThreadNow = () => {
    if (activeThreadShell === null) return;
    setPlacementWaitBusy(true);
    void startPlacedThreadNow({
      environmentId,
      input: { threadId: activeThreadShell.id },
    }).finally(() => setPlacementWaitBusy(false));
  };
  const cancelWaitingThread = () => {
    if (activeThreadShell === null || placementWait === null) return;
    const threadId = activeThreadShell.id;
    setPlacementWaitBusy(true);
    void interruptThreadTurn({
      environmentId,
      input: { threadId, runId: placementWait.cancelRunId },
    })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          setThreadError(
            threadId,
            error instanceof Error
              ? error.message
              : messages(msg("Failed to cancel the waiting thread.")),
          );
        }
      })
      .finally(() => setPlacementWaitBusy(false));
  };
  const startWaitingThreadNowStable = useStableCallback(startWaitingThreadNow);
  const cancelWaitingThreadStable = useStableCallback(cancelWaitingThread);
  const placementWaitBanner =
    placementWait === null
      ? null
      : placementWaitBannerItem({
          label: placementWait.label,
          reason: placementWait.reason,
          busy: placementWaitBusy,
          canOperate: canOperateThread,
          onStartNow: startWaitingThreadNowStable,
          onCancel: cancelWaitingThreadStable,
          resolve: messages,
        });
  // The working bar names the request while its row stays actionable.
  const firstPendingApproval = pendingApprovals[0] ?? null;
  const timelinePendingRequest = (() => {
    if (firstPendingApproval) {
      return {
        kind: "approval",
        label: pendingApprovalSlotLabel(firstPendingApproval, messages),
        createdAt: firstPendingApproval.createdAt,
      };
    }
    const question = activePendingUserInput?.questions[0];
    return activePendingUserInput && question
      ? {
          kind: "question",
          label: question.question,
          createdAt: activePendingUserInput.createdAt,
          blocking:
            activePendingUserInput.responseCapability !== "message" ||
            activeThreadShell?.hasPendingUserInput !== false,
        }
      : null;
  })() as TimelinePendingRequest | null;
  const limitRecovery = activeThreadShell?.limitRecovery ?? null;
  const limitedRunId =
    serverRuntime?.status === "failed" && serverRuntime.lastErrorClass === "usage_limit"
      ? (activeThreadShell?.latestRun?.runId ?? null)
      : null;
  const limitResetAt = serverRuntime?.usageLimitResetAt ?? null;
  const limitSnoozedUntil = activeThreadShell?.snoozedUntil ?? null;
  const limitThreadId = activeThreadShell?.id ?? null;
  const limitSnoozed =
    limitRecovery?.snooze === true &&
    limitRecovery.runId === limitedRunId &&
    limitResetAt !== null &&
    limitSnoozedUntil !== null &&
    Date.parse(limitSnoozedUntil) === Date.parse(limitResetAt);
  const onToggleTimelineUsageLimitSnooze = () => {
    if (limitedRunId === null || limitThreadId === null || limitResetAt === null) return;
    const resetDeadline = deadlineStore(Date.parse(limitResetAt));
    resetDeadline.refresh();
    if (!limitSnoozed && resetDeadline.getSnapshot()) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: messages(msg("Could not snooze thread")),
          description: messages(msg("The reset time has passed. Retry the thread manually.")),
        }),
      );
      return;
    }
    void updateThreadMetadata({
      environmentId,
      input: {
        threadId: limitThreadId,
        limitRecovery: { runId: limitedRunId, resetAt: limitResetAt, snooze: !limitSnoozed },
      },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: limitSnoozed
              ? messages(msg("Failed to wake thread"))
              : messages(msg("Failed to snooze thread")),
            description:
              error instanceof Error ? error.message : messages(msg("An error occurred.")),
          }),
        );
      }
    });
  };
  const onToggleTimelineUsageLimitSnoozeStable = useStableCallback(
    onToggleTimelineUsageLimitSnooze,
  );
  const timelineUsageLimit = (() => {
    if (limitedRunId === null || limitThreadId === null) return null;
    return {
      runId: limitedRunId,
      resetAt: limitResetAt,
      snoozed: limitSnoozed,
      onToggleSnooze: limitResetAt === null ? null : onToggleTimelineUsageLimitSnoozeStable,
    };
  })() as TimelineUsageLimit | null;
  const focusComposerAtEnd = () => composerRef.current?.focusAtEnd();
  const focusComposerAtEndStable = useStableCallback(focusComposerAtEnd);
  const threadHandoffBannerItem = useThreadHandoffBannerItem(activeThreadShell);
  const codexCliNotice = useCodexCliNotice({
    environmentId,
    provider: activeProviderStatus,
    config: serverConfig,
    onOpenProviderSetup: (instanceId) =>
      void navigate({ to: "/settings/providers", search: { environmentId, instanceId } }),
  });
  const composerBannerItems = (() => {
    const handoffItems = threadHandoffBannerItem === null ? [] : [threadHandoffBannerItem];
    const fallbackSelection = draftFallback?.selection;
    const defaultSelection =
      draftDefaultModelSelection ??
      resolveProjectDefaultProviderModelSelection(
        providerStatuses,
        settings,
        draftThread?.projectId ?? null,
      );
    const fallback =
      !isServerThread &&
      multipleModelSelections === null &&
      !composerModelSelectionExplicit &&
      draftFallback?.fallback &&
      (!composerSelectedModelSelection ||
        (composerSelectedModelSelection.instanceId === fallbackSelection?.instanceId &&
          composerSelectedModelSelection.model === fallbackSelection?.model))
        ? draftFallback.fallback
        : null;
    const fallbackWindow = fallback
      ? `${fallback.provider.instanceId}:${fallback.resetsAt ?? ""}`
      : null;
    const fallbackItems: ComposerBannerStackItem[] =
      fallback &&
      fallbackSelection &&
      defaultSelection &&
      fallbackWindow !== dismissedFallbackWindow
        ? [
            modelFallbackBannerItem(
              {
                fallbackModelName:
                  providerStatuses
                    .find((provider) => provider.instanceId === fallbackSelection.instanceId)
                    ?.models.find((model) => model.slug === fallbackSelection.model)?.name ??
                  fallbackSelection.model,
                defaultProviderName: fallback.provider.displayName ?? fallback.provider.driver,
                defaultModelName:
                  fallback.provider.models.find((model) => model.slug === defaultSelection.model)
                    ?.name ?? defaultSelection.model,
                resetsAt: fallback.resetsAt,
                timestampFormat,
                onUseDefault: () =>
                  onProviderModelSelectStable(defaultSelection.instanceId, defaultSelection.model),
                onDismiss: () => setDismissedFallbackWindow(fallbackWindow),
              },
              messages,
            ),
          ]
        : [];
    const limitRecoveryItems = [
      ...(placementWaitBanner === null ? [] : [placementWaitBanner]),
      ...(limitRecoveryBanner === null ? [] : [limitRecoveryBanner]),
    ];
    const codexCliItems =
      codexCliNotice === null || limitRecoveryBanner !== null || activePendingApproval !== null
        ? []
        : [codexCliNotice];
    const extensionStatusBanner = extensionStatusBannerItem(
      deriveProviderExtensionStatuses(serverProjection),
    );
    const extensionStatusItems = extensionStatusBanner === null ? [] : [extensionStatusBanner];
    const usageLimitsItems = usageLimitsBanner === null ? [] : [usageLimitsBanner];
    const projectCloneItems = projectCloneBannerItem === null ? [] : [projectCloneBannerItem];
    const missingWorkspaceItems =
      missingWorkspace !== null && activeThreadRef !== null
        ? [
            missingWorkspaceBannerItem(
              {
                thread: activeThreadRef,
                ...missingWorkspace,
                checking: workspaceRecovery.isPending,
                onCheck: workspaceRecovery.refresh,
              },
              messages,
            ),
          ]
        : [];
    // An approval's feedback goes to that approval; the armed session waits for the next message.
    const freshSessionItems =
      freshSessionPending && activePendingApproval === null
        ? [freshSessionBannerItem(() => disarmFreshSession(routeThreadKey), messages)]
        : [];
    const heldSendItems = composerSendHeld
      ? [
          heldComposerSendBannerItem(
            { draftTarget: composerDraftTarget, onCancel: cancelHeldSendStable },
            messages,
          ),
        ]
      : [];
    if (!localCheckoutBranchMismatch || !showBranchMismatchBanner || !activeBranchMismatchKey) {
      return [
        ...codexCliItems,
        ...feedbackBannerItems,
        ...fallbackItems,
        ...limitRecoveryItems,
        ...extensionStatusItems,
        ...usageLimitsItems,
        ...projectCloneItems,
        ...freshSessionItems,
        ...heldSendItems,
        ...systemComposerBannerItems,
        ...missingWorkspaceItems,
        ...handoffItems,
      ];
    }
    return [
      ...codexCliItems,
      ...feedbackBannerItems,
      ...fallbackItems,
      ...limitRecoveryItems,
      ...extensionStatusItems,
      ...usageLimitsItems,
      ...projectCloneItems,
      ...freshSessionItems,
      ...heldSendItems,
      ...systemComposerBannerItems,
      ...missingWorkspaceItems,
      ...handoffItems,
      branchMismatchBannerItem(
        {
          mismatchKey: activeBranchMismatchKey,
          mismatch: localCheckoutBranchMismatch,
          restoreDisabled: !canWriteSourceControl || isRestoringThreadBranch,
          restoring: isRestoringThreadBranch,
          onRestore: handleRestoreThreadBranchStable,
          onDismiss: () => {
            dismissBranchMismatchForSession(activeBranchMismatchKey);
            setBranchMismatchDismissTick((tick) => tick + 1);
          },
        },
        messages,
      ),
    ];
  })() as ComposerBannerStackItem[];

  if (
    terminalUiLaunchContext !== null &&
    (terminalUiLaunchContext.threadId !== activeThreadId ||
      !terminalUiState.terminalOpen ||
      (activeProjectCwd !== null &&
        projectScriptCwd({
          project: { cwd: activeProjectCwd },
          worktreePath: activeThreadWorktreePath,
        }) === terminalUiLaunchContext.cwd &&
        (activeThreadWorktreePath ?? null) === terminalUiLaunchContext.worktreePath))
  ) {
    setTerminalUiLaunchContext(null);
  }

  const getShortcutContext = (target?: EventTarget | null) => {
    // Each window has its own focus: a thread pop-out's terminal and panel are in its window.
    const activeElement = ownerDocument.activeElement;
    const eventTarget = target === undefined ? activeElement : target;
    return {
      terminalFocus: getTerminalFocusOwner(ownerDocument) !== null,
      terminalOpen: Boolean(terminalUiState.terminalOpen),
      // A thread's own toggles answer from its diff, files and pull request tabs; only a
      // browser keeps the keys it shares with them (mod+l).
      previewFocus: isBrowserFocused(ownerDocument),
      previewOpen: companionPanes
        ? browserAvailable &&
          selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, activeThreadRef) ===
            "preview"
        : previewPanelOpen,
      rightPanelOpen,
      editableFocus: isEditableFocused(eventTarget),
      modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
      composerFocus:
        activeElement?.getAttribute("data-testid") === "composer-editor" &&
        isInSideChatPane(activeElement) === embedded,
      draftThreadRoute: routeKind === "draft",
      turnRunning: phase === "running" || phase === "connecting",
      composerEmpty: composerShortcutEmpty({
        editingQueuedMessage: queuedRunEdit.isEditing,
        pendingQuestion: pendingUserInputs.length > 0,
        hasNonPromptContent: composerDraftHasNonPromptContent(
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        ),
        preparingImages: countPreparingComposerImages(composerDraftTargetKey) > 0,
        pendingDraftWork: pendingDraftWork.has(composerDraftTargetKey),
        dictating: composerRef.current?.isVoiceInputActive() ?? false,
        prompt: promptRef.current,
      }),
      composerRequiresModifier: composerRequiresModifier(settings.sendShortcut, promptRef.current),
      assistantSelection:
        ownerDocument.querySelector('[data-assistant-cite-action="enabled"]') !== null,
      isWeb: !isElectron,
      isDesktop: isElectron,
    };
  };
  const getShortcutContextStable = useStableCallback(getShortcutContext);
  const retainedSkillMentions = useAtomValue(serverEnvironment.skillMentionsAtom(environmentId));
  const timelineSkills = activeProviderStatus
    ? resolveProviderMentionSkillsForCwd(activeProviderStatus, gitCwd, retainedSkillMentions)
    : EMPTY_PROVIDER_SKILLS;
  const timelineSlashCommands = activeProviderStatus
    ? resolveProviderSlashCommandsForCwd(activeProviderStatus, gitCwd)
    : EMPTY_PROVIDER_SLASH_COMMANDS;
  const threadFindEnabled = isServerThread && serverConfig?.threadFind === true;
  const isThreadFindActive = useThreadFindOpen(activeThreadRef, threadFindEnabled);
  const [viewChoice, setViewChoice] = useState<ThreadViewChoice | null>(null);
  const shellLive = useEnvironmentShellStatus(environmentId) === "live";
  const frontPage = activeThreadShell?.frontPage ?? null;
  if (activeThreadShell !== null && activeThreadKey !== null) {
    const next = threadViewChoice(viewChoice, {
      threadKey: activeThreadKey,
      frontPage,
      messageLink: citationRequest?.key ?? null,
      findOpen: isThreadFindActive,
      live: shellLive,
    });
    if (next !== viewChoice) setViewChoice(next);
  }
  const showView = (view: ThreadView) =>
    setViewChoice((choice) =>
      choice?.threadKey === activeThreadKey ? { ...choice, view, settled: true } : choice,
    );
  const offersViewSwitch = !embedded;
  const shownFrontPage =
    offersViewSwitch &&
    viewChoice?.threadKey === activeThreadKey &&
    viewChoice.view === "page" &&
    activeThreadRef !== null
      ? frontPage
      : null;
  const changeViewStable = useStableCallback((view: ThreadView) => {
    if (activeThreadKey !== null) closeThreadFindIn(activeThreadKey);
    showView(view);
  });
  const openThreadFindStable = useStableCallback((threadRef: ScopedThreadRef) => {
    if (threadFindEnabled && scopedThreadKey(threadRef) === activeThreadKey) {
      openThreadFind(activeThreadKey);
    }
  });

  const turnNavigationRef = useRef<TimelineTurnNavigation>(null);
  const closePopoutTab: ChatShortcutHandler = ({ event }) => {
    if (!activeThreadRef || !rightPanelOpen) return false;
    if (event.repeat || panelTabsRef.current?.closeSelectedTabs()) return;
    if (activeRightPanelSurface)
      void closeThreadSurface(activeThreadRef, activeRightPanelSurface.id);
    else toggleSidePane();
  };
  const openPopoutTabMenu: ChatShortcutHandler = ({ event }) => {
    if (!rightPanelOpen || !panelTabsRef.current) return false;
    if (!event.repeat) panelTabsRef.current.openAddSurfaceMenu();
  };

  const findStepRef = useChatShortcuts({
    enabled: activeThreadId !== null && !backgroundThread,
    embedded,
    composerElement: composerOverlayElement,
    keybindings,
    scriptKeybindings,
    getShortcutContext,
    threadFindActive: isThreadFindActive,
    threadFindKey: threadFindEnabled ? activeThreadKey : null,
    composerRef,
    branchToolbarRef,
    closeThreadFind: () => {
      if (activeThreadKey !== null) closeThreadFindIn(activeThreadKey);
      focusComposerStable();
    },
    commands: {
      ...terminalShortcuts,
      ...rightPanelShortcuts,
      ...(poppedOut
        ? {
            "rightPanel.toggleMaximized": toggleMaximized,
            "rightPanel.close": closePopoutTab,
            "tab.close": closePopoutTab,
            "rightPanel.new": openPopoutTabMenu,
            "tab.new": openPopoutTabMenu,
          }
        : {}),
      ...threadLifecycleShortcuts,
      "thread.copyReference": ({ event }) => {
        if (!layoutPaneFocusedRef.current) {
          const focusedContent = selectFocusedTab(useLayoutStore.getState().layout)?.content;
          if (focusedContent?.kind === "surface") {
            const { threadRef, surfaceId } = focusedContent;
            if (
              selectThreadRightPanelState(
                useRightPanelStore.getState().byThreadKey,
                threadRef,
              ).surfaces.find((surface) => surface.id === surfaceId)?.kind === "pull-request"
            ) {
              return false;
            }
          }
        }
        if (readActiveThreadReferenceCopyTarget() === null) return false;
        if (!event.repeat) copyActiveThreadReference();
      },
      "thread.previousTurn": ({ event }) =>
        !event.isComposing &&
        event.keyCode !== 229 &&
        turnNavigationRef.current?.step("previous") === true,
      "thread.nextTurn": ({ event }) =>
        !event.isComposing &&
        event.keyCode !== 229 &&
        turnNavigationRef.current?.step("next") === true,
      "chat.find": () => {
        if (!isServerThread || serverConfig?.threadFind !== true || activeThreadKey === null)
          return false;
        openThreadFind(activeThreadKey);
      },
      "composer.cycleHost": ({ event }) => {
        if (!canChangeEnvironment) return false;
        if (event.repeat) return;
        const currentId = readPendingEnvironmentChange()?.environmentId ?? environmentId;
        const index = logicalProjectEnvironments.findIndex(
          (env) => env.environmentId === currentId,
        );
        const next = logicalProjectEnvironments[(index + 1) % logicalProjectEnvironments.length];
        if (next) onEnvironmentChangeStable(next.environmentId);
      },
      "thread.steerQueuedMessage": ({ event }) => {
        if (event.isComposing || event.keyCode === 229) return false;
        // Leave Ctrl+Enter to dictation submission on non-Mac platforms.
        if (
          (composerRef.current?.isVoiceInputActive() || hasPresentedActiveVoiceInput()) &&
          event.key === "Enter" &&
          event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          !event.altKey &&
          !isMacPlatform(navigator.platform)
        ) {
          return false;
        }
        return steerNextQueuedMessage(event.repeat);
      },
      "thread.editQueuedMessage": ({ event }) =>
        routeKind !== "draft" &&
        composerRef.current?.isCaretAtStart() === true &&
        queuedRunsControlRef.current?.editLatest(event.repeat) === true,
      "thread.stop": ({ event }) => {
        if (!canInterruptRunningThread) return false;
        // Leave Escape to dictation while it runs.
        if (
          event.key === "Escape" &&
          (composerRef.current?.isVoiceInputActive() ||
            hasPresentedActiveVoiceInput() ||
            backgroundVoiceInput())
        ) {
          return false;
        }
        if (!event.repeat && composerRef.current?.requestStop() !== true) void onInterruptStable();
      },
    },
    fallback: (command) => {
      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject || !canOperateTerminal) return undefined;
      const script = activeProjectScripts.find((entry) => entry.id === scriptId);
      return script ? () => void runProjectScriptStable(script) : undefined;
    },
  });

  usePasteToFocusComposer(embedded ? null : activeThreadId, composerRef);
  // A delegated task is a remote thread's subagent.
  const isSubagentThread =
    activeThread?.lineage.relationshipToParent === "subagent" || delegatedFrom !== null;
  // Side chats do not nest or start from subagents, and older servers would fork a listed thread.
  const sideChatsOffered =
    !embedded &&
    // A pop-out shows one conversation.
    !poppedOut &&
    canOperateThread &&
    activeThread?.lineage.sideChat !== true &&
    !isSubagentThread &&
    serverConfig?.environment.capabilities.sideChats === true;
  const sideChat = useSideChat({
    threadRef: sideChatsOffered && isServerThread ? activeThreadRef : null,
    readSettings: () => ({
      runtimeMode,
      modelSelection: composerRef.current?.getSendContext().selectedModelSelection,
    }),
    onError: (message) => {
      if (activeThread) setThreadError(activeThread.id, message);
    },
  });
  // An embedded thread's commands run in its host's terminal, which is the host's checkout.
  const runsOutsideHostCheckout =
    embedded && (activeThread?.worktreePath ?? null) !== panelHostWorktreePath;
  // Main-thread surfaces show this reason; `/side` sent anyway gets it as a toast.
  const sideChatDisabledReason =
    activeThread?.lineage.sideChat === true
      ? gt`Side chats cannot start side chats.`
      : isSubagentThread
        ? gt`Subagent threads cannot start side chats.`
        : serverConfig === null
          ? gt`Side chats are not ready yet. Try again in a moment.`
          : serverConfig.environment.capabilities.sideChats !== true
            ? gt`Update this environment's T3 Code server to use side chats.`
            : poppedOut
              ? gt`Return to the main window to start a side chat.`
              : sideChatsOffered && !isServerThread
                ? gt`Side chats start after the first message.`
                : sideChat.available &&
                    orchestrationV2WorktreePending(
                      activeThread?.worktreePath ?? null,
                      serverProjection?.runs ?? [],
                    )
                  ? gt`Available once the thread's worktree is set up.`
                  : null;
  // The citation goes to the side chat's own draft, unsent; this thread's draft stays as it is.
  const askInSideChatStable = useStableCallback((citation: AssistantCitation) =>
    sideChat.openDraft(formatAssistantCitationForComposer(citation)),
  );
  const sendSideChatStable = useStableCallback(sideChat.open);
  const openNewSideChatStable = useStableCallback(() => void sideChat.open());
  const { onConfirmRevertStable, onForkFromRunStable, onRevertTimelineTurnStable } =
    useTimelineRewind({
      environmentId,
      routeThreadRef,
      routeThreadKey,
      currentRouteThreadKeyRef,
      serverProjection,
      activeThread,
      timelineMessages,
      phase,
      isSendBusy,
      isRevertingCheckpoint,
      supportsConversationRollback,
      activeEnvironmentUnavailable,
      activeEnvironmentUnavailableLabel,
      promptRef,
      composerRef,
      composerDraftTarget,
      setThreadError,
    });
  const canForkInView = !embedded || sideThreadKind === "side-chat";
  const forkEnabled = Boolean(
    activeThread &&
    canRunThreadCommand &&
    canOperateThread &&
    canForkInView &&
    !activeEnvironmentUnavailable,
  );
  const forkTargetAtom = environmentThreadDetails.latestForkTargetAtom(
    forkEnabled ? routeThreadDetailRef : null,
  );
  const canStillFork = useStableCallback(
    (draftKey: string) => forkEnabled && composerDraftTargetKey === draftKey,
  );
  const forkTarget = useAtomValue(forkTargetAtom);
  const forkLatest = useStableCallback(async (consumeCommand: () => boolean) => {
    const target = await resolveLatestForkTarget(
      appAtomRegistry,
      forkTargetAtom,
      threadEnvironment.loadEarlierHistory,
    );
    if (currentRouteThreadKeyRef.current !== routeThreadKey) return;
    if (!target || !canStillFork(composerDraftTargetKey))
      toastManager.add({ type: "info", title: messages(FORK_UNAVAILABLE) });
    else if (consumeCommand()) await onForkFromRunStable(target);
  });
  const onForkLatest = forkTarget ? forkLatest : undefined;
  const onCompactContext = () => {
    if (compactDisabled) return;
    void sendStandaloneCommand("/compact", gt`Failed to compact context.`);
  };

  const {
    getModelDisabledReason,
    handleRuntimeModeChangeStable,
    onEnvModeChangeStable,
    onProviderModelSelectStable,
    onStartFromOriginChange,
    openProviderSetupStable,
  } = useComposerSelection({
    environmentId,
    composerDraftTarget,
    draftThread,
    activeThread,
    activeRuntime,
    activeProjectSettings,
    settings,
    providerStatuses,
    lockedProvider,
    supportsProviderSwitchingViaHandoff,
    multipleModelSelections,
    runtimeMode,
    isLocalDraftThread,
    canOverrideServerThreadEnvMode,
    setPendingServerThreadEnvModeEntry,
    setPendingServerThreadStartFromOriginByThreadId,
    scheduleComposerFocus: scheduleComposerFocusStable,
  });
  const { onResume, isResuming } = useComposerResume({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread,
    resumableRunId,
    hasHeldQueuedRuns,
    canResume: canResume && missingWorkspace === null,
    isSendBusy,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    runtimeMode,
    localCheckoutBranchMismatch,
    composerRef,
    persistThreadSettingsForNextTurn,
    clearUsageLimitsFor,
    scrollToEnd,
    setThreadError,
  });
  // Retry a failed run: send its prompt again, with its stored attachments and
  // context, under the composer's current model. Attachments were claimed into
  // this thread when first sent, so the server passes them through as they are.
  const failedRunId =
    isServerThread && serverRuntime?.status === "failed"
      ? (activeThreadShell?.latestRun?.runId ?? null)
      : null;
  const failedRunMessage =
    failedRunId === null
      ? null
      : (timelineMessages.findLast(
          (message) => message.role === "user" && message.runId === failedRunId,
        ) ?? null);
  const { onSend, withdrawQueuedSend, captureDetachedSend, onRetryFailedRun, retryingFailedRunId } =
    useComposerSend({
      environmentId,
      workspaceMissing: missingWorkspace !== null,
      routeThreadKey,
      currentRouteThreadKeyRef,
      draftId,
      draftThread,
      activeThread,
      activeThreadKey,
      activeThreadBranch,
      activeProject,
      activeProjectIsScratch,
      activeProjectDefaultModelSelection,
      activeMessageCount,
      isServerThread,
      isLocalDraftThread,
      isGitRepo,
      managedWorkspaces,
      knownIsGitRepo,
      phase,
      failedRunId,
      failedRunMessage,
      runtimeMode,
      sendEnvMode,
      worktreeRepositories,
      startFromOrigin,
      localCheckoutBranchMismatch,
      providerInstanceEntries,
      composerRef,
      composerDraftTarget,
      promptRef,
      composerImagesRef,
      composerFilesRef,
      composerTerminalContextsRef,
      feedbackUploadsInFlightRef,
      queuedRunEdit,
      isRevertingCheckpoint,
      threadDetailLoading,
      activeEnvironmentUnavailable,
      offlineSendsQueue,
      threadOutboxPending: activeThreadOutbox.length > 0,
      inlineReplyStore,
      isSendBusy,
      sendQueuesBehindSetup,
      isDraftHeroState,
      panelAnimationsActive,
      panelAnimationDurationMs,
      keepFullHistory,
      freshSessionAvailable: freshSessionCommandAvailable,
      onForkLatest,
      resumeCompactionTokens,
      usageLimitsKey,
      usageLimitsOffered,
      openUsageLimits,
      clearUsageLimitsFor,
      autoPlacement: automaticEnvironment,
      refreshBeforeSend,
      readPendingEnvironmentChange,
      pendingApprovals,
      respondingRequestIds,
      activePendingUserInput,
      onAdvanceActivePendingUserInput,
      onRespondToApproval: onRespondToApprovalStable,
      beginLocalDispatch,
      resetLocalDispatch,
      beginWorktreeSetup,
      captureDraftHeroComposerRect,
      setDockedDraftHeroThreadKey,
      setSetupQueueSendThreadKey,
      setOptimisticUserMessages,
      showConversation: () => showView("chat"),
      optimisticBlobPreviews: {
        track: (message) => optimisticBlobPreviews.track(threadId, message),
        release: (message) => optimisticBlobPreviews.release(threadId, message),
      },
      setFeedbackSubmissionsByThreadKey,
      setThreadError,
      setKeepFullHistory,
      anchorNewTurn,
      acknowledgeActiveThreadWoke,
      onSideChat: sideChat.available ? sendSideChatStable : undefined,
      sideChatDisabledReason,
      handleNewThreadInActiveProject,
      persistThreadSettingsForNextTurn,
      linkCheckoutPullRequest,
      layoutTabId: layoutPane.tabId,
    });
  const withdrawQueuedSendStable = useStableCallback(withdrawQueuedSend);

  const onRetryFailedRunStable = useStableCallback(onRetryFailedRun);
  const canRetryFailedRun =
    canOperateThread &&
    failedRunMessage !== null &&
    visibleThreadError !== null &&
    visibleThreadError === serverRuntime?.lastError &&
    localServerError === null;
  const trayStatusItems = useChatBannerLane({
    environmentId,
    activeProviderStatus,
    selectedModel: composerSelectedModelSelection?.model ?? activeThread?.modelSelection.model,
    providerStatuses,
    usageLimitSources: serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES,
    canSwitchProvider: lockedProvider === null || supportsProviderSwitchingViaHandoff,
    providerStatus: visibleProviderStatus,
    providerStatusDismissalKey,
    onOpenProviderSetup: openProviderSetupStable,
    onOpenTerminal: () => setTerminalOpenStable(true),
    onProviderModelSelect: onProviderModelSelectStable,
    limitsAvailable: usageLimitsOffered && usageLimitsKey !== null,
    threadId: activeThread?.id ?? null,
    threadError: workspaceError && threadErrorIsServerRuntimeError ? null : timelineThreadError,
    threadErrorClass: threadErrorIsServerRuntimeError
      ? (serverRuntime?.lastErrorClass ?? null)
      : null,
    threadErrorCode: threadErrorIsServerRuntimeError
      ? (serverRuntime?.lastErrorCode ?? null)
      : null,
    threadErrorDetail: localServerError === null ? codexRetryNotice : null,
    threadErrorBannerKey,
    onRetry: !canRetryFailedRun
      ? null
      : failedRunId !== null && retryableWorkspacePreparationRunIds.has(failedRunId)
        ? () => onRetryWorkspacePreparationStable(failedRunId)
        : () => void onRetryFailedRunStable(),
    retrying: retryingFailedRunId !== null,
    setThreadError,
    setThreadErrorBannerDismissTick,
  });
  // The empty list is the shared constant, so an empty tray keeps the composer element memoized.
  const trayBannerItems =
    trayStatusItems.length === 0 && composerBannerItems.length === 0
      ? EMPTY_COMPOSER_BANNER_ITEMS
      : [...trayStatusItems, ...composerBannerItems];

  const onWorktreeSetupWorkLocally = () => {
    if (!worktreeSetup || worktreeSetup.phase !== "running" || !draftId) {
      return;
    }
    void cancelWorktreeSetup().then((cancelled) => {
      if (cancelled) setWorkLocallyResendDraftId(draftId);
    });
  };
  const onWorktreeSetupWorkLocallyStable = useStableCallback(onWorktreeSetupWorkLocally);
  const onComposerSendStable = useStableCallback(onSend);
  const sendPreviewAnnotation = (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => {
    void onSend(undefined, "auto", "foreground", { annotation, image });
  };
  const sendPreviewAnnotationStable = useStableCallback(sendPreviewAnnotation);
  const onComposerResumeStable = useStableCallback(onResume);
  const onComposerCompactContextStable = useStableCallback(onCompactContext);
  // Rebuilt on every item update but only read from key handlers, so the composer can skip those.
  const readPromptHistoryStable = useStableCallback(readPromptHistory);
  // Read from the projection the footer renders, so the scroll below sees the new message.
  const pendingGuestMessageIds =
    serverProjection?.thread.guestShare?.messages.flatMap((message) =>
      message.status === "pending" ? [message.id] : [],
    ) ?? [];
  const pendingGuestMessageCount = pendingGuestMessageIds.length;
  const pendingGuestMessageKey = pendingGuestMessageIds.join(",");
  const previousPendingGuestMessagesRef = useRef({
    threadKey: routeThreadKey,
    key: pendingGuestMessageKey,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the timeline list to the end when a new pending guest message joins its footer
  useEffect(() => {
    const previous = previousPendingGuestMessagesRef.current;
    previousPendingGuestMessagesRef.current = {
      threadKey: routeThreadKey,
      key: pendingGuestMessageKey,
    };
    // Opening another thread is not a new message; its own scroll position wins.
    if (previous.threadKey !== routeThreadKey) return;
    // Pending guest messages sit in the list footer, which the list does not follow on its own.
    // The follow flag reflects the owner's position before the footer grew; a live measure may not.
    // Any new id counts, even when another one was resolved in the same update.
    const previousIds = new Set(previous.key.split(","));
    const hasNewMessage = pendingGuestMessageKey
      .split(",")
      .some((id) => id !== "" && !previousIds.has(id));
    if (hasNewMessage && timelineLiveFollowEnabled) scrollToEnd(true);
  }, [routeThreadKey, pendingGuestMessageKey, timelineLiveFollowEnabled, scrollToEnd]);
  const onExpandTimelineImage = (preview: ExpandedImagePreview) => {
    openExpandedImagePreview(routeThreadKey, preview, true);
  };
  const onExpandTimelineImageStable = useStableCallback(onExpandTimelineImage);
  const onExpandDraftImage = useStableCallback((preview: ExpandedImagePreview) => {
    openExpandedImagePreview(routeThreadKey, preview);
  });
  const canAttachPreviewFile =
    canOperateThread &&
    supportsAttachmentUploads &&
    !isProviderSubagent &&
    activeThreadRef !== null;
  const onAttachPreviewFile = useStableCallback(async (readFile: () => Promise<File>) => {
    const composer = composerRef.current;
    if (!canAttachPreviewFile || !composer?.acceptsNewAttachments) return;
    const draftKey = composer.getAttachmentTargetKey();
    // Claims the clicked draft so it cannot be sent or stashed while the file is read.
    pendingDraftWork.begin(draftKey);
    let staged = false;
    const attach = async () => {
      const file = await readFile();
      if (
        currentRouteThreadKeyRef.current !== routeThreadKey ||
        composerRef.current?.getAttachmentTargetKey() !== draftKey ||
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      )
        return;
      const staging = composerRef.current?.attachFilesToThread(routeThreadRef, [file], {
        focus: false,
        reservedDraftKey: draftKey,
      });
      if (staging) {
        staged = await staging;
        return;
      }
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The chat isn't ready to accept input right now.`,
      });
    };
    // A .finally() call, since the React Compiler cannot compile try/finally.
    await attach()
      .catch((error: unknown) => {
        if (
          currentRouteThreadKeyRef.current !== routeThreadKey ||
          composerRef.current?.getAttachmentTargetKey() !== draftKey
        )
          return;
        toastManager.add({
          type: "error",
          title: gt`Unable to add to chat`,
          description: thrownErrorMessage(error, messages) ?? gt`The attachment is unavailable.`,
        });
      })
      .finally(() => {
        if (!staged) invalidatePendingSubmit(draftKey);
        pendingDraftWork.end(draftKey);
      });
  });
  const steerShortcuts = effectiveShortcutsForCommand(keybindings, "thread.steerQueuedMessage", {
    context: { terminalFocus: false },
  });
  const steerShortcut =
    (steerShortcuts[0]?.key === "enter" &&
    steerShortcuts[0].modKey &&
    steerShortcuts[0].shiftKey &&
    !steerShortcuts[0].altKey &&
    !steerShortcuts[0].ctrlKey &&
    !steerShortcuts[0].metaKey
      ? steerShortcuts.find(
          (shortcut) =>
            shortcut.key === "enter" &&
            shortcut.ctrlKey &&
            !shortcut.metaKey &&
            !shortcut.shiftKey &&
            !shortcut.altKey,
        )
      : undefined) ??
    steerShortcuts[0] ??
    null;
  const queuedRunsControl =
    isServerThread && activeThread ? (
      <>
        <QueuedRunsControl
          ref={queuedRunsControlRef}
          canOperateThread={canOperateThread}
          steerShortcut={steerShortcut}
          editShortcutLabel={shortcutLabelForCommand(keybindings, "thread.editQueuedMessage", {
            context: { composerFocus: true },
          })}
          environmentId={activeThread.environmentId}
          threadId={activeThread.id}
          optimisticMessages={optimisticUserMessages}
          editingRunId={queuedRunEdit.editingRunId}
          isSavingEdit={queuedRunEdit.isSaving}
          workspaceMissing={missingWorkspace !== null}
          editBlockedReason={queuedRunEditBlockedReason(
            { openQuestionCount: pendingUserInputs.length },
            messages,
          )}
          onEditQueuedRun={queuedRunEdit.beginEdit}
          onCancelEdit={queuedRunEdit.cancelEdit}
          onRemovePending={withdrawQueuedSendStable}
          timestampFormat={timestampFormat}
          onOpenThread={onOpenRelatedThreadStable}
          onImageExpand={onExpandDraftImage}
        />
      </>
    ) : null;
  // Transient send blockers must also hold surface annotations until the chat can send.
  const chatSendReady =
    !isSendBusy &&
    !isRevertingCheckpoint &&
    !threadDetailLoading &&
    clientSettingsHydrated &&
    !activeEnvironmentUnavailable &&
    !activePendingUserInput &&
    !feedbackUploading;
  // The thread's surface tabs reach this chat through its bridge: diffs and
  // files refresh on its workspace changes, browser annotations send from its
  // composer, terminal selections go into it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the mounted chat bridge to the external surface registry and releases it on cleanup
  useEffect(() => {
    if (!activeThreadRef) return;
    return publishThreadChatBridge(activeThreadRef, {
      workspace: { detailRef: routeThreadDetailRef, visit: workspaceVisit },
      filesHead,
      sendReady: chatSendReady,
      sendAnnotation: (annotation, image) => {
        sendPreviewAnnotationStable(annotation, image);
      },
      addTerminalContext: addTerminalContextToDraftStable,
      terminalLaunchContext: activeTerminalLaunchContext ?? null,
      attachFile: canAttachPreviewFile ? onAttachPreviewFile : undefined,
    });
  }, [
    activeTerminalLaunchContext,
    activeThreadRef,
    addTerminalContextToDraftStable,
    canAttachPreviewFile,
    onAttachPreviewFile,
    chatSendReady,
    filesHead,
    routeThreadDetailRef,
    workspaceVisit,
    sendPreviewAnnotationStable,
  ]);
  // `chatSendReady` (above) holds every state that makes `onSend` bail and wait.
  const draftSendReady = isLocalDraftThread && chatSendReady;
  const resendAfterWorkLocallyStable = useStableCallback(() => {
    setWorkLocallyResendDraftId(null);
    void onComposerSendStable();
  });
  const workLocallyResendReady =
    workLocallyResendDraftId !== null && workLocallyResendDraftId === draftId && draftSendReady;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- switches the draft to local mode, then resends the waiting message once sending is idle
  useEffect(() => {
    if (
      !workLocallyResendReady ||
      sendInFlightRef.current ||
      feedbackUploadsInFlightRef.current.has(routeThreadKey)
    ) {
      return;
    }
    if (sendEnvMode !== "local") {
      setDraftThreadContext(composerDraftTarget, {
        envMode: "local",
        startFromOrigin: false,
        workspaceExplicit: true,
      });
      return;
    }
    resendAfterWorkLocallyStable();
  }, [
    composerDraftTarget,
    feedbackUploadsInFlightRef,
    resendAfterWorkLocallyStable,
    sendInFlightRef,
    routeThreadKey,
    sendEnvMode,
    setDraftThreadContext,
    workLocallyResendReady,
  ]);
  // Send on the no-projects home lands here with the message carried in;
  // send it once, as soon as the same readiness holds.
  const sendOnOpenDraftId = useDraftSendOnOpenStore((store) => store.draftId);
  const sendOnOpenReady =
    sendOnOpenDraftId !== null && sendOnOpenDraftId === draftId && draftSendReady;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- delivers the pending cross-pane send request to the mounted composer once its provider is ready
  useEffect(() => {
    if (
      !sendOnOpenReady ||
      sendInFlightRef.current ||
      feedbackUploadsInFlightRef.current.has(routeThreadKey)
    ) {
      return;
    }
    useDraftSendOnOpenStore.setState({ draftId: null });
    // Out of the commit: sending flushes the composer synchronously.
    queueMicrotask(() => void onComposerSendStable());
  }, [
    routeThreadKey,
    sendOnOpenReady,
    sendInFlightRef,
    feedbackUploadsInFlightRef,
    onComposerSendStable,
  ]);

  const shownThreadSyncPhase = activeEnvironmentUnavailable ? null : delayedThreadSyncPhase;
  const hasThreadNow =
    attentionNow !== null || workNow !== null || goalNow !== null || shownThreadSyncPhase !== null;
  const showComposerTasks =
    composerTasks?.type === "todo_list" &&
    shouldShowComposerTasks({
      steps: composerTasks.steps,
      planRunSettled: isLatestRunSettled(activeActivityRun ?? activeLatestRun, activeRuntime),
      isSendBusy,
    });
  const queuedRunCount = serverProjection ? getUserQueuedThreadRuns(serverProjection).length : 0;
  // The queue control is mounted for every server thread but joins the footer only while it shows
  // something, by its own rule: an optimistic message stops counting once the server has it.
  const hasQueuedTurns =
    queuedRunCount > 0 ||
    optimisticUserMessages.some(
      (message) =>
        message.inputIntent === "queued_turn" &&
        !serverProjection?.messages.some((committed) => committed.id === message.id),
    );
  const threadOwesWorkStable = useStableCallback(
    () => hasQueuedTurns || backgroundWorkHoldsCompletion(pendingBackgroundTasks),
  );
  const scrollToEndSummary = [
    childInputNow?.waitingLabel ?? null,
    queuedRunCount === 0
      ? null
      : gt`${plural(
          { count: queuedRunCount },
          {
            one: gtPart`${{ count: queuedRunCount }} queued`,
            other: gtPart`${{ count: queuedRunCount }} queued`,
          },
        )}`,
  ].filter((part) => part !== null);

  const pendingSidebarFileDrops = useSidebarPendingFileDropStore((state) => state.pending);
  const consumePendingFileDrop = useSidebarPendingFileDropStore(
    (state) => state.consumePendingFileDrop,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands pending sidebar file drops to the composer's imperative API once it mounts
  useEffect(() => {
    if (pendingSidebarFileDrops.length === 0) return;
    if (
      !pendingSidebarFileDrops.some((drop) =>
        isSameFileDropTarget(composerDraftTarget, drop.target),
      )
    ) {
      return;
    }
    if (!activeThread) return;
    if (!composerRef.current) {
      const raf = window.requestAnimationFrame(() => {
        if (!composerRef.current) return;
        const files = consumePendingFileDrop(composerDraftTarget);
        if (files !== null) composerRef.current?.addDroppedFiles(files);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    const files = consumePendingFileDrop(composerDraftTarget);
    if (files !== null) composerRef.current.addDroppedFiles(files);
  }, [
    activeThread,
    composerDraftTarget,
    composerRef,
    consumePendingFileDrop,
    pendingSidebarFileDrops,
  ]);

  const addDroppedFilesToComposer = useStableCallback(
    (files: Parameters<ChatComposerHandle["addDroppedFiles"]>[0]) =>
      composerRef.current?.addDroppedFiles(files),
  );
  const addDroppedFoldersToComposer = useStableCallback(
    (folders: Parameters<ChatComposerHandle["addDroppedFolders"]>[0]) =>
      composerRef.current?.addDroppedFolders(folders),
  );
  const handleUnreadyDroppedImages = () => {
    if (activeThreadId) {
      setThreadError(
        activeThreadId,
        messages(msg("The pasted image has not finished copying. Paste again in a moment.")),
      );
    }
  };
  const handleUnreadyDroppedImagesStable = useStableCallback(handleUnreadyDroppedImages);

  if (!activeThread) {
    return embedded ? null : <NoActiveThreadState />;
  }

  // The end of the timeline holds the thread's present and next turns: what it is doing now,
  // its lifecycle status, guest messages awaiting you, then your queued messages.
  // Built outside the condition, where the compiler memoizes it.
  const timelineFooterContent = (
    <TimelineFooter
      mergeBackPending={mergeBackPending}
      statusLine={threadStatusLine}
      guestThreadRef={pendingGuestMessageCount > 0 && isServerThread ? activeThreadRef : null}
      onImageExpand={onExpandTimelineImageStable}
      onFileOpen={openFileAttachmentStable}
    />
  );
  const timelineFooter =
    !mergeBackPending &&
    !hasThreadNow &&
    threadStatusLine === null &&
    pendingGuestMessageCount === 0 &&
    !hasQueuedTurns
      ? null
      : timelineFooterContent;

  const panelToggleControlProps = {
    threadPanelOpen,
    threadPanelPresentation,
    threadPanelPopoverHandle,
    threadPanelShortcutLabel: shortcutLabelForCommand(keybindings, "threadPanel.toggle"),
    onToggleThreadPanel: toggleThreadPanelStable,
    ...(poppedOut
      ? {
          terminalAvailable: activeProject !== null,
          terminalOpen: terminalUiState.terminalOpen,
          terminalShortcutLabel: shortcutLabelForCommand(keybindings, "terminal.toggle"),
          onToggleTerminal: toggleTerminalVisibilityStable,
          rightPanelAvailable: true,
          rightPanelOpen,
          rightPanelShortcutLabel: shortcutLabelForCommand(keybindings, "rightPanel.toggle"),
          onToggleRightPanel: toggleSidePane,
        }
      : {}),
  } satisfies PanelLayoutControlsProps;
  const panelToggleControls = (
    <PanelLayoutControls
      {...panelToggleControlProps}
      showThreadPanelControl={!inlineRightPanelOwnsTitleBar}
    />
  );
  const threadPanelHeaderControl = (
    <ChatPaneHeaderControls local>
      <PanelLayoutControls {...panelToggleControlProps} />
    </ChatPaneHeaderControls>
  );
  const panelLayoutControls = (
    <ChatPaneHeaderControls measureRef={measureHeaderControls}>
      {panelToggleControls}
    </ChatPaneHeaderControls>
  );
  const workspaceFileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: setIsWorkspaceFileDragActive,
    addFiles: addDroppedFilesToComposer,
    addFolders: addDroppedFoldersToComposer,
    onUnreadyImages: handleUnreadyDroppedImagesStable,
  });

  // The details fragment's compiler cache depends on these values instead of the whole thread.
  const {
    environmentId: detailsEnvironmentId,
    id: detailsThreadId,
    projectId: detailsProjectId,
    worktreePath: detailsWorktreePath,
  } = activeThread;
  const detailsTaskList = embedded ? null : findLatestTaskList(serverProjection);

  const content = (
    <div
      ref={setWorkspaceLayoutElement}
      className="@container/header-actions relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
    >
      {embedded ? null : (
        <DeviceSetupDialogHost threadKey={activeThreadKey} threadRef={activeThreadRef} />
      )}
      {rightPanelControlsAtRoot && !embedded && !poppedOut ? panelLayoutControls : null}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col overflow-x-clip",
          !embedded && "pane-mobile-chrome",
          popoutFullWidth && "hidden",
        )}
        data-chat-column
        data-chat-column-maximized-away={popoutFullWidth ? "true" : undefined}
        inert={popoutFullWidth}
        style={
          {
            "--chat-header-height": embedded ? "0px" : "var(--workspace-topbar-height)",
          } as CSSProperties
        }
        onMouseUp={preventMiddleClickPasteOutsideEditable}
      >
        {embedded ? null : (
          <ChatPaneHeader
            ref={threadPanelPopoverAnchorRef}
            reserveNativeControlsInset={
              reserveTitleBarControlInset && !inlineRightPanelOwnsTitleBar
            }
          >
            {isElectron && rightPanelControlsAtRoot && !poppedOut ? (
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none h-[var(--workspace-topbar-height)] w-28 [-webkit-app-region:no-drag]",
                  layoutPane.split
                    ? "absolute top-[var(--workspace-pane-local-controls-top)] right-[var(--workspace-pane-local-controls-right)]"
                    : "fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)]",
                )}
              />
            ) : null}
            {!rightPanelControlsAtRoot && !rightPanelControlsInPanel ? panelLayoutControls : null}
            {inlineRightPanelOwnsTitleBar && !poppedOut ? threadPanelHeaderControl : null}
            <ChatHeader
              activeThreadEnvironmentId={activeThread.environmentId}
              activeThreadId={activeThread.id}
              isServerThread={isServerThread}
              frontPage={frontPage}
              view={shownFrontPage === null ? "chat" : "page"}
              onViewChange={changeViewStable}
              activeThreadTitle={activeThread.title}
              activeThreadPlacement={activeThreadShell?.placement ?? null}
              activeThreadMove={activeThreadShell?.move ?? null}
              activeProject={activeProject ?? null}
              originTitle={originLink?.title ?? null}
              originDescription={originLink?.description ?? null}
              onOpenOrigin={openOriginStable}
              originKind={originLink?.kind ?? null}
              originRef={originRef}
              rightPanelOpen={inlineRightPanelOwnsTitleBar}
              trailingInset={
                !rightPanelControlsAtRoot && !rightPanelControlsInPanel ? headerControlsInset : null
              }
              hiddenTerminal={hiddenTerminalChip}
              onNewSideChat={sideChat.available ? openNewSideChatStable : undefined}
              {...(activeDraftLogicalProjectKey
                ? { onOpenProjectSettings: handleOpenDraftProjectSettingsStable }
                : {})}
              {...(threadFindEnabled ? { onFindInThread: openThreadFindStable } : {})}
              onRevealPage={revealHtmlRenderStable}
              onSendPageMessage={sendAppMessageStable}
            />
          </ChatPaneHeader>
        )}

        <div className="relative flex min-h-0 min-w-0 flex-1">
          <ThreadFindCanvas
            findOptions={{
              skills: timelineSkills,
              progressive: serverConfig?.threadFindProgressive === true,
              serverSkills: serverConfig?.threadFindServerSkills === true,
              providerInstanceId: activeProviderInstanceId,
              thread: activeThreadRef,
              enabled: threadFindEnabled,
            }}
            store={chatCanvasStore}
            rightPanelOpen={rightPanelOpen}
            threadRef={detailsCardThread}
            preview={canvasPreview}
            detailsCardTopInset={isThreadFindActive ? THREAD_FIND_BAR_RESERVED_HEIGHT : 0}
            composerOverlayElement={isDraftHeroState ? null : composerOverlayElement}
            data-chat-workspace-drop-target="true"
            onDragEnter={workspaceFileDropHandlers.onDragEnter}
            onDragOver={workspaceFileDropHandlers.onDragOver}
            onDragLeave={workspaceFileDropHandlers.onDragLeave}
            onDrop={workspaceFileDropHandlers.onDrop}
          >
            <ThreadFind stepRef={findStepRef} onClose={focusComposerStable} />
            <div
              {...conversationArea}
              onPointerDownCapture={(event) => {
                if (!event.isPrimary || event.button !== 0) return;
                lockSelectionDuringTimelineDrag(composerOverlayElement, view);
              }}
              // The timeline reaches up under the pane header (index.css).
              className="relative flex min-h-0 flex-1 flex-col bg-background [--timeline-top-inset:var(--pane-header-overlap,0px)]"
              style={{ "--chat-composer-inset": `${composerTimelineInset}px` } as CSSProperties}
            >
              {shownFrontPage !== null && activeThreadRef !== null ? (
                <ThreadFrontPage
                  key={activeThreadKey}
                  threadRef={activeThreadRef}
                  frontPage={shownFrontPage}
                  bottomInset={composerTimelineInset}
                  onSendMessage={sendAppMessageStable}
                  onAsksShown={setAsksOnPage}
                  requests={
                    <FrontPageRequests
                      threadRef={activeThreadRef}
                      approvals={pendingApprovals.filter(
                        ({ requestId }) => !heldApprovalRequestIds.has(requestId),
                      )}
                      childApprovals={childThreadApprovals}
                      detailRef={routeThreadDetailRef}
                      workspaceRoot={activeWorkspaceRoot}
                      canOperateThread={canOperateThread}
                      respondingRequestIds={respondingRequestIds}
                      onRespond={onRespondToApprovalStable}
                      onOpenThread={onOpenRelatedThreadStable}
                    />
                  }
                />
              ) : (
                <ThreadWorkspaceMutationIdProvider workspace={threadWorkspace}>
                  <ThreadTimeline
                    turnNavigationRef={turnNavigationRef}
                    inlineReplyStore={inlineReplyStore}
                    key={timelineInstance.revision}
                    pendingApprovals={pendingApprovals}
                    childThreadApprovals={childThreadApprovals}
                    heldApprovalRequestIds={heldApprovalRequestIds}
                    respondingRequestIds={respondingRequestIds}
                    resolvedApprovalDecisions={resolvedApprovalDecisions}
                    onRespondToApproval={onRespondToApprovalStable}
                    onApprovalAnswered={onApprovalAnsweredStable}
                    canOperateThread={canOperateThread}
                    threadDetailRef={routeThreadDetailRef}
                    entriesInput={timelineEntriesInput}
                    draftEntries={isServerThread ? null : draftTimelineEntries}
                    activeThreadKey={activeThreadKey}
                    syncing={threadSyncPhase !== null}
                    detailLoading={threadDetailLoading}
                    citationRequest={citationRequest}
                    citationHistory={citationHistory}
                    onCiteAssistantText={citeAssistantTextStable}
                    getShortcutContext={getShortcutContextStable}
                    {...(sideChat.available && sideChatDisabledReason === null
                      ? { onAskAssistantTextInSideChat: askInSideChatStable }
                      : {})}
                    onReplyToResponse={replyToResponseStable}
                    {...(activeProject && !runsOutsideHostCheckout
                      ? { onRunShellCommand: parentPanel?.runShellCommand ?? runShellCommandStable }
                      : {})}
                    isWorking={isWorking}
                    runlessWorkActive={runlessWorkStartedAt !== null}
                    isCompacting={isCompacting}
                    pendingRequest={timelinePendingRequest}
                    usageLimit={timelineUsageLimit}
                    threadErrorMessage={timelineThreadError}
                    onFocusComposer={focusComposerAtEndStable}
                    awaitingUser={
                      activePendingApproval !== null
                        ? "approval"
                        : activePendingUserInput !== null ||
                            // A secret request has no runtime request; the shell carries it.
                            activeThreadShell?.hasPendingUserInput === true
                          ? "input"
                          : null
                    }
                    awaitingRequestId={
                      activePendingApproval?.requestId ?? activePendingUserInput?.requestId ?? null
                    }
                    activeTurnStartedAt={activeWorkStartedAt}
                    providerStartingLabel={
                      placementWait !== null
                        ? messages(
                            msg({
                              context: "thread status: placed thread waits for a free agent slot",
                            })`Waiting for room`,
                          )
                        : providerStartingRun?.providerStartingLabelMsg
                          ? messages(providerStartingRun.providerStartingLabelMsg)
                          : null
                    }
                    providerStarting={
                      placementWait === null && providerStartingRun?.providerStartingLabelMsg
                        ? (providerStartingRun.providerStarting ?? null)
                        : null
                    }
                    worktreeSetup={worktreeSetup}
                    onCancelWorktreeSetup={onCancelWorktreeSetupStable}
                    retryableWorkspacePreparationRunIds={retryableWorkspacePreparationRunIds}
                    onRetryWorkspacePreparation={onRetryWorkspacePreparationStable}
                    {...(draftId
                      ? { onWorktreeSetupWorkLocally: onWorktreeSetupWorkLocallyStable }
                      : {})}
                    {...(onOpenWorktreeSetupTerminal ? { onOpenWorktreeSetupTerminal } : {})}
                    isPreparingWorktree={isPreparingWorktree}
                    footer={timelineFooter}
                    listRef={legendListRef}
                    runs={serverProjection?.runs ?? []}
                    latestRun={activeActivityRun}
                    usageLimitRunId={usageLimitRunId}
                    announcedRun={announcedRun(activeActivityRun, serverProjection?.runs ?? [])}
                    detailBehindShell={isDetailBehindShell(
                      activeLatestRun,
                      activeThreadShell?.latestRun ?? null,
                    )}
                    runningRunId={activeRunningTurnId}
                    turnDiffSummaries={turnDiffSummaries}
                    activeThreadEnvironmentId={
                      displayedThreadRef?.environmentId ?? activeThread.environmentId
                    }
                    routeThreadKey={displayedTimelineKey}
                    displayThreadKey={displayedTimelineKey}
                    announceTurnStatus={!isProviderSubagent}
                    onOpenToolDiff={parentPanel?.openToolDiff ?? onOpenToolDiffStable}
                    {...(canForkInView ? { onForkFromRun: onForkFromRunStable } : {})}
                    onOpenThread={onOpenRelatedThreadStable}
                    subagentRequests={subagentRequests}
                    // The header's parent tab already names a subagent's parent here. One on another
                    // machine is named with that machine, which the tab has no room for.
                    parentThreadLink={
                      originLink?.kind === "subagent" && originEnvironmentId === null
                        ? null
                        : timelineOriginLink
                    }
                    workflowOpening={workflowOpening}
                    threadAsks={serverProjection?.thread.asks}
                    supportsConversationRollback={supportsConversationRollback}
                    threadStartCheckpointAvailable={threadStartCheckpointAvailable}
                    availableRevertTurnCounts={availableRevertTurnCounts}
                    onRevertToTurnCount={onRevertTimelineTurnStable}
                    onUseArtifactTemplate={insertArtifactTemplateStable}
                    onSendAppMessage={sendAppMessageStable}
                    isRevertingCheckpoint={isRevertingCheckpoint}
                    onImageExpand={onExpandTimelineImageStable}
                    onFileOpen={openFileAttachmentStable}
                    onFileDownload={downloadFileAttachmentStable}
                    markdownCwd={gitCwd ?? undefined}
                    resolvedTheme={resolvedTheme}
                    timestampFormat={timestampFormat}
                    workspaceRoot={activeWorkspaceRoot}
                    skills={timelineSkills}
                    slashCommands={timelineSlashCommands}
                    anchorMessageId={timelineAnchorMessageId}
                    onAnchorReady={onTimelineAnchorReadyStable}
                    onAnchorSizeChanged={onTimelineAnchorSizeChangedStable}
                    contentInsetEndAdjustment={composerTimelineInset}
                    liveFollowEnabled={timelineLiveFollowEnabled}
                    onIsAtEndChange={onIsAtEndChangeStable}
                    onViewportAttach={attachTimelineViewport}
                    onFooterGrow={onTimelineFooterGrowStable}
                    hideEmptyPlaceholder={isDraftHeroState || threadDetailLoading}
                    emptyPlaceholderInset={composerReservedHeight}
                    topFadeEnabled
                    {...(threadHistoryControls === undefined
                      ? {}
                      : { historyControls: threadHistoryControls })}
                  />
                </ThreadWorkspaceMutationIdProvider>
              )}

              <ScrollToEndButton
                visible={showScrollToBottom && !isThreadFindActive && shownFrontPage === null}
                bottom={scrollToEndClearance + 4}
                summary={scrollToEndSummary}
                pendingApprovalCount={visiblePendingApprovalCount}
                pendingSubagentApprovalCount={childThreadApprovals.length}
                onScrollToEnd={() => {
                  if (visiblePendingApprovalCount === 0 && childThreadApprovals.length > 0) {
                    const target = legendListRef.current
                      ?.getScrollableNode()
                      ?.querySelector<HTMLElement>("[data-approval-request-id]");
                    if (target) {
                      target.scrollIntoView({ block: "center", behavior: "smooth" });
                      return;
                    }
                  }
                  scrollToEnd(true);
                }}
              />
            </div>

            {/* Input bar — docked at the bottom; an empty draft centers its headline above it. */}
            <div
              {...workspaceAreaProps(
                "composer",
                2,
                showProviderSubagentBar ? "Subagent" : undefined,
              )}
              ref={(overlay: HTMLDivElement | null) => {
                setComposerOverlayElement(overlay);
                attachFollowComposerOverlay(overlay);
              }}
              inert={isRevertingCheckpoint}
              data-chat-composer-overlay="true"
              className={cn(
                TIMELINE_SELECTION_DRAG_LOCK_CLASS,
                isDraftHeroState
                  ? "pointer-events-none absolute inset-0 z-20 flex flex-col justify-end pt-1.5 [container:draft-hero/size] sm:pt-2"
                  : "pointer-events-none absolute inset-x-0 bottom-0 z-20 flex max-h-full flex-col pt-1.5 sm:pt-2",
              )}
            >
              {isDraftHeroState ? null : (
                <div
                  aria-hidden
                  data-chat-composer-backdrop="true"
                  className="chat-composer-backdrop pointer-events-none absolute inset-x-0 top-0 bottom-0 z-0"
                />
              )}
              {isDraftHeroState ? (
                // A short split pane has no room above the composer.
                <div className="chat-composer-lane flex min-h-0 w-full flex-1 items-center overflow-hidden py-4 [@container_draft-hero_(max-height:440px)]:not-has-data-[new-thread-worlds]:hidden [@container_draft-hero_(max-height:260px)]:hidden">
                  <div
                    className="pointer-events-auto mx-auto flex max-h-full min-h-0 w-full max-w-(--chat-content-max-width) flex-col items-center gap-1.5"
                    style={
                      forceExpandedMobileComposer
                        ? { viewTransitionName: MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME }
                        : undefined
                    }
                  >
                    <DraftHeroHeadline
                      draftId={draftId}
                      activeProjectRef={activeProjectRef}
                      activeProjectTitle={activeProject?.title ?? null}
                    />
                  </div>
                </div>
              ) : null}
              <div
                ref={draftHeroTransitionGroupRef}
                // Bounded to the pane down to the queue list, so the list shrinks and scrolls
                // before a question card is pushed out the top.
                className={cn(
                  "chat-composer-lane relative z-10 w-full",
                  !isDraftHeroState && "flex min-h-0 flex-col",
                )}
              >
                <div
                  data-chat-composer-stack="true"
                  data-sidebar-slide-track="center"
                  className="group/composer-stack pointer-events-auto relative z-10 mx-auto flex min-h-0 w-full max-w-(--chat-content-max-width) flex-col"
                >
                  {/* A side chat shares its parent's environment, which already shows this strip. */}
                  {embedded ? null : (
                    <EnvironmentNetworkStatus
                      environmentId={activeThread.environmentId}
                      onOpenConnections={() => void navigate({ to: "/settings/connections" })}
                    />
                  )}
                  <DurableOutboxStrip
                    entries={activeThreadOutbox}
                    connected={!activeEnvironmentUnavailable}
                    onRestore={restoreOutboxMessageToComposer}
                  />
                  {isServerThread && activeThreadRef !== null ? (
                    <div className="not-empty:mb-2">
                      <PageSelectionBar key={activeThreadKey} threadRef={activeThreadRef} />
                    </div>
                  ) : null}
                  <div
                    ref={draftHeroComposerAnchorRef}
                    className={cn(
                      "relative z-10 flex min-h-0 flex-col",
                      // Only while the transition runs: the name makes this a stacking context.
                      forceExpandedMobileComposer &&
                        "in-data-[mobile-composer-route-transition=true]:[view-transition-name:t3-mobile-composer]",
                    )}
                  >
                    <ComposerSurface.Shell
                      contextRow={showComposerContextStrip}
                      className="min-h-0"
                    >
                      <div
                        ref={setComposerBannerHost}
                        data-composer-stack-role="notices"
                        className="not-has-data-[composer-banner-surface=attached]:hidden"
                      />
                      <div
                        ref={setComposerRequestCardHost}
                        data-chat-composer-request-host="true"
                        data-composer-stack-role="request"
                        className="empty:hidden"
                      />
                      {hasThreadNow || showComposerTasks ? (
                        <div
                          data-composer-stack-role="status"
                          className="flex w-full min-w-0 flex-col not-has-data-[composer-banner-surface=attached]:not-has-data-[chat-composer-tasks]:hidden"
                        >
                          {hasThreadNow ? (
                            <ComposerBanner.Dock>
                              <ThreadNow
                                key={routeThreadKey}
                                attention={attentionNow}
                                work={workNow}
                                syncPhase={shownThreadSyncPhase}
                                loadError={threadLoadError}
                                goal={goalNow}
                              />
                            </ComposerBanner.Dock>
                          ) : null}
                          {showComposerTasks && composerTasks?.type === "todo_list" ? (
                            <ComposerTaskStatus
                              key={composerTasks.planId}
                              steps={composerTasks.steps}
                            />
                          ) : null}
                        </div>
                      ) : null}
                      {hasQueuedTurns ? (
                        <div
                          data-composer-stack-role="queue"
                          className="flex min-h-0 flex-col empty:hidden"
                        >
                          {queuedRunsControl}
                        </div>
                      ) : null}
                      <ComposerSurface.Host
                        inert={queuedRunEdit.isSaving}
                        aria-busy={queuedRunEdit.isSaving}
                      >
                        <div className="relative z-10 rounded-[inherit]">
                          {showProviderSubagentBar ? (
                            <ProviderSubagentBar
                              provider={selectedProviderEntry ?? null}
                              showInstanceBadge={
                                selectedProviderEntry !== undefined &&
                                shouldShowInstanceBadge(
                                  selectedProviderEntry,
                                  providerInstanceEntries,
                                )
                              }
                              modelLabel={providerSubagentModelLabel}
                              effortLabel={providerSubagentEffortLabel}
                              environmentId={environmentId}
                              status={providerSubagentStatus}
                              onOpenParent={
                                originLink?.open === undefined ? null : openOriginStable
                              }
                              actions={
                                selectedProviderEntry?.driverKind === "antigravity" ? (
                                  <NativeChildWorkDialog
                                    environmentId={environmentId}
                                    threadId={threadId}
                                  />
                                ) : null
                              }
                            />
                          ) : null}
                          {!composerMounted ? null : (
                            <ChatComposer
                              embedded={embedded}
                              onPromptEdit={prepareWorktreeOnEdit}
                              onWorkspaceRequest={
                                isServerThread ? openStartedWorkspaceStable : undefined
                              }
                              canOperateThread={canOperateThread}
                              reportedModelSelection={reportedModelSelection}
                              multipleModelSelections={multipleModelSelections}
                              supportsMultipleModels={
                                serverConfig?.environment.capabilities.requiredWorktreeBootstrap ===
                                true
                              }
                              onMultipleModelSelectionsChange={setMultipleModelSelectionsStable}
                              composerRef={composerRef}
                              composerDraftTarget={composerDraftTarget}
                              environmentId={environmentId}
                              attachmentUploadsCapabilityKnown={attachmentUploadsCapabilityKnown}
                              supportsAttachmentUploads={supportsAttachmentUploads}
                              supportsQuestionAttachments={supportsQuestionAttachments}
                              maxFileAttachmentBytes={maxFileAttachmentBytes}
                              indirectUploadRoute={indirectRoute}
                              routeKind={routeKind}
                              routeThreadRef={routeThreadRef}
                              draftId={draftId}
                              activeThreadId={activeThreadId}
                              activeThread={activeThread}
                              activeThreadRuns={serverProjection?.runs ?? EMPTY_RUNS}
                              readPromptHistory={readPromptHistoryStable}
                              forceExpandedOnMobile={
                                forceExpandedMobileComposer && isDraftHeroState
                              }
                              projectSelectionRequired={
                                isLocalDraftThread && activeProject === null
                              }
                              phase={phase}
                              canSteer={canSteer}
                              canInterrupt={canInterruptRunningThread}
                              canPauseTurn={canPauseCodexTurn}
                              isSendBusy={
                                (isSendBusy && !sendQueuesBehindSetup) ||
                                (setupQueueSendThreadKey !== null &&
                                  setupQueueSendThreadKey === activeThreadKey) ||
                                queuedRunEdit.isSaving ||
                                isResuming
                              }
                              canResume={canResume && missingWorkspace === null}
                              isRevertingCheckpoint={isRevertingCheckpoint}
                              hasExternalSendableContent={
                                !queuedRunEdit.isEditing && hasInlineReplyContent
                              }
                              sendDisabledReason={
                                !canOperateThread
                                  ? gt`This connection cannot change threads.`
                                  : ((missingWorkspace && !queuedRunEdit.isEditing
                                      ? gt`Workspace folder missing`
                                      : null) ??
                                    threadHandoffSendBlockReason(activeThreadShell, messages) ??
                                    (isEnvironmentChanging
                                      ? gt`Preparing machine`
                                      : isRevertingCheckpoint
                                        ? gt`Rewinding conversation`
                                        : feedbackUploading
                                          ? gt`Sending feedback`
                                          : threadLoadError !== null
                                            ? gt`Could not load conversation`
                                            : threadDetailLoading
                                              ? gt`Messages loading`
                                              : worktreeSetupBlocksSend
                                                ? gt`Preparing worktree`
                                                : projectCloneSendBlockReason))
                              }
                              isPreparingWorktree={isPreparingWorktree && !sendQueuesBehindSetup}
                              scrollToEndShown={showScrollToBottom && !isThreadFindActive}
                              bannerItems={trayBannerItems}
                              resumeCompactionTokens={resumeCompactionTokens}
                              keepFullHistory={keepFullHistory}
                              onToggleKeepFullHistory={toggleKeepFullHistoryStable}
                              sideChatAvailable={sideChat.available}
                              sideChatDisabledReason={sideChatDisabledReason}
                              onForkLatest={onForkLatest}
                              onFreshSession={
                                freshSessionCommandAvailable ? armFreshSessionStable : undefined
                              }
                              onUsageLimitsCommand={
                                usageLimitsOffered && usageLimitsKey !== null
                                  ? openUsageLimits
                                  : undefined
                              }
                              environmentUnavailable={
                                offlineSendsQueue ? null : activeEnvironmentUnavailableState
                              }
                              activePendingApproval={activePendingApproval}
                              pendingApprovals={pendingApprovals}
                              onHeldRequestIdsChange={onHeldRequestIdsChange}
                              pendingUserInputs={pendingUserInputs}
                              activePendingIsResponding={activePendingIsResponding}
                              respondingRequestIds={respondingRequestIds}
                              workspaceFileDragActive={isWorkspaceFileDragActive}
                              runtimeMode={runtimeMode}
                              defaultRuntimeMode={defaultRuntimeMode}
                              lockedProvider={modelPickerLockedProvider}
                              providerStatuses={providerStatuses as ServerProvider[]}
                              providerCatalogKnown={serverConfig !== null}
                              activeProjectDefaultModelSelection={
                                activeProjectDefaultModelSelection
                              }
                              activeThreadModelSelection={composerThreadModelSelection}
                              activeProjectId={activeProject?.id ?? null}
                              projectName={activeProject?.title}
                              compactThreadUnavailable={compactThreadUnavailable}
                              compactDisabled={compactDisabled}
                              resolvedTheme={resolvedTheme}
                              settings={settings}
                              keybindings={keybindings}
                              getShortcutContext={getShortcutContextStable}
                              terminalOpen={Boolean(terminalUiState.terminalOpen)}
                              gitCwd={gitCwd}
                              pullRequestProjectId={
                                supportsPullRequests ? (activeProject?.id ?? null) : null
                              }
                              pullRequestRepository={
                                supportsPullRequests ? activeProjectRepository : null
                              }
                              threadPullRequests={(activeThreadShell ?? activeThread)?.pullRequests}
                              bannerHost={composerBannerHost}
                              requestCardHost={composerRequestCardHost}
                              stashHost={composerStashHost}
                              trayControlsHost={composerTrayControlsHost}
                              onComposerOverlayHeightChange={publishComposerOverlayHeightStable}
                              promptRef={promptRef}
                              composerImagesRef={composerImagesRef}
                              composerFilesRef={composerFilesRef}
                              composerTerminalContextsRef={composerTerminalContextsRef}
                              onPageScrollKeyDown={onComposerPageScrollKeyDownStable}
                              onPageScrollKeyUp={onComposerPageScrollKeyUpStable}
                              onPageScrollRelease={onComposerPageScrollReleaseStable}
                              onCompactContext={onComposerCompactContextStable}
                              onSend={onComposerSendStable}
                              onSteerNextQueuedMessage={steerNextQueuedMessageStable}
                              threadOwesWork={threadOwesWorkStable}
                              captureDetachedSend={captureDetachedSend}
                              onResume={onComposerResumeStable}
                              onInterrupt={onInterruptStable}
                              onSelectActivePendingUserInputOption={
                                onSelectActivePendingUserInputOptionStable
                              }
                              onAdvanceActivePendingUserInput={
                                onAdvanceActivePendingUserInputStable
                              }
                              onSkipActivePendingUserInput={onSkipActivePendingUserInput}
                              onDismissActivePendingUserInput={onDismissUserInputStable}
                              onPreviousActivePendingUserInputQuestion={
                                onPreviousActivePendingUserInputQuestionStable
                              }
                              onChangeActivePendingUserInputCustomAnswer={
                                onChangeActivePendingUserInputCustomAnswer
                              }
                              onProviderModelSelect={onProviderModelSelectStable}
                              onOpenProviderSetup={openProviderSetupStable}
                              getModelDisabledReason={getModelDisabledReason}
                              handleRuntimeModeChange={handleRuntimeModeChangeStable}
                              focusComposer={focusComposerStable}
                              scheduleComposerFocus={scheduleComposerFocusStable}
                              setThreadError={setThreadError}
                              onExpandImage={onExpandDraftImage}
                              onFileOpen={openFileAttachmentStable}
                              editingQueuedAttachments={queuedRunEdit.editingAttachments}
                              removedEditingQueuedAttachments={
                                queuedRunEdit.removedEditingAttachments
                              }
                              onRemoveEditingQueuedAttachment={
                                queuedRunEdit.removeEditingAttachment
                              }
                              onRestoreEditingQueuedAttachment={
                                queuedRunEdit.restoreEditingAttachment
                              }
                              canMoveEditingQueuedMessageToStash={queuedRunEdit.canMoveEditToStash}
                              onMoveEditingQueuedMessageToStash={queuedRunEdit.removeEditedRun}
                            />
                          )}
                        </div>
                      </ComposerSurface.Host>
                      <div className="min-h-0 shrink-0">
                        <div
                          data-terminal-open={terminalUiState.terminalOpen ? "true" : undefined}
                          className="relative z-0"
                        >
                          {composerMounted && (
                            <div className="pointer-events-auto">
                              <BranchToolbar
                                onOpenWorkspaceDetails={
                                  workspaceInDetails ? openWorkspaceDetailsStable : undefined
                                }
                                forceNewWorktree={multipleModelSelections !== null}
                                newThread={isDraftHeroState && !composerIsTriage}
                                ref={branchToolbarRef}
                                environmentId={activeThread.environmentId}
                                threadId={activeThread.id}
                                projectId={activeThread.projectId}
                                worktreePath={activeThread.worktreePath}
                                isServerThread={isServerThread}
                                showGitControls={workspaceModesOffered}
                                showBranchControls={isGitRepo}
                                managedWorkspaces={managedWorkspaces}
                                {...(routeKind === "draft" && draftId ? { draftId } : {})}
                                onEnvModeChange={onEnvModeChangeStable}
                                startFromOrigin={startFromOrigin}
                                onStartFromOriginChange={onStartFromOriginChange}
                                envMode={envMode}
                                {...(canOverrideServerThreadEnvMode
                                  ? {
                                      activeThreadBranchOverride: activeThreadBranch,
                                      onActiveThreadBranchOverrideChange:
                                        setPendingServerThreadBranch,
                                    }
                                  : {})}
                                envLocked={workspaceLocked}
                                machineLocked={machineLocked}
                                onComposerFocusRequest={scheduleComposerFocusStable}
                                {...(canCheckoutPullRequestIntoThread
                                  ? { onCheckoutPullRequestRequest: openPullRequestDialogStable }
                                  : {})}
                                {...(canChangeEnvironment
                                  ? { onEnvironmentChange: onEnvironmentChangeStable }
                                  : {})}
                                autoEnvironmentLabel={autoEnvironmentLabel}
                                onAutoEnvironment={
                                  placementAvailable ? onAutoEnvironmentStable : undefined
                                }
                                placementCandidates={placementPreview.data?.preview?.candidates}
                                availableEnvironments={logicalProjectEnvironments}
                                jjCwd={vcsKind === "jj" ? gitCwd : null}
                                environmentUnavailable={activeEnvironmentUnavailableState !== null}
                                afterBranch={
                                  <div ref={setComposerStashHost} className="flex shrink-0" />
                                }
                                trailing={
                                  <div
                                    ref={setComposerTrayControlsHost}
                                    className="ms-auto flex min-w-0 flex-1 justify-end"
                                  />
                                }
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    </ComposerSurface.Shell>
                    <div
                      aria-hidden
                      className="h-[calc(env(safe-area-inset-bottom)+1rem)] shrink-0 sm:h-[calc(env(safe-area-inset-bottom)+1.125rem)]"
                    />
                  </div>
                </div>
              </div>
            </div>

            {canOperatePreview && activeThreadRef && activeEnvironmentServerBrowser ? (
              <PreviewSessionSync threadRef={activeThreadRef} />
            ) : null}
            {activeThreadRef && shownPreviewMiniPlayer && !embedded ? (
              <ThreadPreviewMiniPlayerHost
                key={`${activeThreadKey}:${previewMiniPlayerSourceKey(shownPreviewMiniPlayer.source)}`}
                threadRef={activeThreadRef}
                miniPlayer={shownPreviewMiniPlayer}
              />
            ) : null}

            {embedded ? null : (
              <>
                <BranchRestoreConfirmHost
                  threadKey={activeThreadKey}
                  threadBranch={localCheckoutBranchMismatch?.threadBranch ?? ""}
                  canWriteSourceControl={canWriteSourceControl}
                  onConfirm={handleSwitchCheckoutToThreadStable}
                />

                <ThreadDetailsPanelHost
                  ref={threadDetailsPanelRef}
                  anchor={threadPanelPopoverAnchorRef}
                  handle={threadPanelPopoverHandle}
                  forceNewWorktree={multipleModelSelections !== null}
                  environmentId={detailsEnvironmentId}
                  threadId={detailsThreadId}
                  projectId={detailsProjectId}
                  worktreePath={detailsWorktreePath}
                  isServerThread={isServerThread}
                  {...(draftId ? { draftId } : {})}
                  composerDraftTarget={composerDraftTarget}
                  activeProjectName={activeProject?.title}
                  activeProjectScripts={activeProject ? activeProjectScripts : undefined}
                  preferredScriptId={
                    activeProject ? (lastInvokedScriptByProjectId[activeProject.id] ?? null) : null
                  }
                  keybindings={keybindings}
                  availableEditors={availableEditors}
                  showOpenInPicker={showOpenInPicker}
                  openInShortcutEnabled={
                    !(
                      rightPanelOpen &&
                      renderedRightPanelSurface?.kind === "file" &&
                      renderedRightPanelSurface.attachment === undefined
                    )
                  }
                  gitCwd={gitCwd}
                  workspace={threadWorkspace}
                  isGitRepo={isGitRepo}
                  vcsKind={vcsKind}
                  gitShortcutListening={panelGitHostsShortcut && !backgroundThread}
                  onGitShortcutHostChange={setPanelGitHostsShortcut}
                  offersWorkspaceModes={workspaceModesOffered}
                  envLocked={workspaceLocked}
                  machineLocked={machineLocked}
                  availableEnvironments={logicalProjectEnvironments}
                  autoEnvironmentLabel={autoEnvironmentLabel}
                  onAutoEnvironment={placementAvailable ? onAutoEnvironmentStable : undefined}
                  {...(canChangeEnvironment
                    ? { onEnvironmentChange: onEnvironmentChangeStable }
                    : {})}
                  onEnvModeChange={onEnvModeChangeStable}
                  envMode={envMode}
                  {...(canOverrideServerThreadEnvMode
                    ? {
                        activeThreadBranchOverride: activeThreadBranch,
                        onActiveThreadBranchOverrideChange: setPendingServerThreadBranch,
                      }
                    : {})}
                  startFromOrigin={startFromOrigin}
                  onStartFromOriginChange={onStartFromOriginChange}
                  {...(canCheckoutPullRequestIntoThread
                    ? { onCheckoutPullRequestRequest: openPullRequestDialogStable }
                    : {})}
                  onComposerFocusRequest={scheduleComposerFocusStable}
                  {...(isGitRepo ? { onOpenChanges: openChangesFromThreadPanelStable } : {})}
                  onRunProjectScript={runProjectScriptStable}
                  onAddProjectScript={saveProjectScriptStable}
                  onUpdateProjectScript={updateProjectScriptStable}
                  onDeleteProjectScript={deleteProjectScriptStable}
                  onCompactContext={onComposerCompactContextStable}
                  compactUnavailableReason={compactUnavailableReason}
                  usage={{
                    providerInstanceId: activeProviderInstanceId,
                    model: activeUsageModel,
                    sources: usageLimitSources,
                    contextWindow: contextWindowIsSelectedProviders ? activeContextWindow : null,
                  }}
                  taskList={detailsTaskList}
                />

                <PullRequestThreadDialogHost
                  threadKey={activeThreadKey}
                  environmentId={detailsEnvironmentId}
                  threadId={detailsThreadId}
                  cwd={activeProject?.workspaceRoot ?? null}
                  onPrepared={handlePreparedPullRequestThreadStable}
                />
              </>
            )}
          </ThreadFindCanvas>
        </div>
        {poppedOut && activeThreadRef && terminalUiState.terminalOpen ? (
          <ThreadTerminalTab threadRef={activeThreadRef} paneMode={false} />
        ) : null}
        {activeThreadRef && !embedded ? (
          <PanelTerminalReconciler threadRef={activeThreadRef} />
        ) : null}
      </div>

      {poppedOut && activeThreadRef && rightPanelPresent && rightPanelPresence.value ? (
        <ThreadSurfacePane
          threadRef={activeThreadRef}
          surfaceId={renderedRightPanelSurface?.id ?? null}
          popout={{
            ref: panelTabsRef,
            surfaces: rightPanelPresence.value.surfaces,
            open: rightPanelOpen,
            maximized: popoutFullWidth,
            onClose: toggleSidePane,
            layoutControls: (
              <>
                {!prefersPlanSidebarSheet && (
                  <RightPanelMaximizeControl
                    maximized={rightPanelMaximized}
                    onToggle={toggleMaximized}
                    shortcutLabel={shortcutLabelForCommand(
                      keybindings,
                      "rightPanel.toggleMaximized",
                    )}
                  />
                )}
                <PanelLayoutControls
                  {...panelToggleControlProps}
                  showThreadPanelControl={!popoutFullWidth}
                />
              </>
            ),
          }}
        />
      ) : null}
      <RevertConfirmHost
        threadKey={routeThreadKey}
        environmentId={environmentId}
        taskFolderPath={activeThreadWorktreePath}
        projection={checkpoints && checkpointScopes ? { checkpoints, checkpointScopes } : null}
        worktreePath={activeThread?.worktreePath ?? null}
        jjWorkingCopy={vcsKind === "jj"}
        onConfirm={onConfirmRevertStable}
      />
      {embedded ? null : <LinkPullRequestDialogHost hostThreadRef={routeThreadRef} />}
      {/* A side chat's files open over its parent. A workflow step's thread has no parent chat. */}
      {!activeThreadRef ||
      (parentPanel && scopedThreadKey(parentPanel.hostRef) !== activeThreadKey) ? null : (
        <ThreadFilePreviewDialogHost
          threadRef={activeThreadRef}
          workspaceRoot={activeWorkspaceRoot}
          projectName={activeProject?.title ?? null}
          projectId={activeProject?.id}
          composerDraftTarget={composerDraftTarget}
          keybindings={keybindings}
          availableEditors={availableEditors}
          pendingSurfaceIds={pendingDialogFiles}
          onPendingChange={onDialogFilePendingChange}
          workspace={threadWorkspace}
          filesHead={filesHead}
        />
      )}
      {embedded || backgroundThread || poppedOut ? null : (
        <ThreadHandoffFollower shell={activeThreadShell} />
      )}
      <ThreadVisitWatermark threadRef={routeThreadRef} />
      <ExpandedImageDialogHost
        threadKey={routeThreadKey}
        onAttachFile={canAttachPreviewFile ? onAttachPreviewFile : undefined}
      />
      {gitCwd && isGitRepo && !panelGitHostsShortcut ? (
        <GitActionsControl
          presentation="shortcut"
          listenForShortcuts={!embedded && !backgroundThread}
          gitCwd={gitCwd}
          name={activeProject?.title ?? ""}
          activeThreadRef={activeThreadRef}
          {...(draftId ? { draftId } : {})}
        />
      ) : null}
    </div>
  );
  return (
    <FileMetadataThreadProvider
      threadRef={activeThreadRef}
      cwd={activeWorkspaceRoot}
      checkpoints={serverProjection?.checkpoints}
      checkpointScopes={serverProjection?.checkpointScopes}
    >
      {content}
    </FileMetadataThreadProvider>
  );
}

// Chromium on Linux pastes PRIMARY into the focused editable unless the middle mouseup is cancelled.
function preventMiddleClickPasteOutsideEditable(event: ReactMouseEvent) {
  if (event.button !== 1 || isEditableFocused(event.target)) return;
  event.preventDefault();
}

function TimelineFooter(props: {
  readonly mergeBackPending: boolean;
  readonly statusLine: ReactNode;
  readonly guestThreadRef: ScopedThreadRef | null;
  readonly onImageExpand: ComponentProps<typeof GuestPendingMessages>["onImageExpand"];
  readonly onFileOpen: ComponentProps<typeof GuestPendingMessages>["onFileOpen"];
}) {
  return (
    <>
      {props.mergeBackPending ? (
        <div className="chat-content-lane">
          <PendingMergeBackRow />
        </div>
      ) : null}
      {props.statusLine}
      {props.guestThreadRef === null ? null : (
        <GuestPendingMessages
          threadRef={props.guestThreadRef}
          onImageExpand={props.onImageExpand}
          onFileOpen={props.onFileOpen}
        />
      )}
    </>
  );
}

function PreviewSessionSync(props: { readonly threadRef: ScopedThreadRef }) {
  usePreviewSession(props.threadRef);
  return null;
}
