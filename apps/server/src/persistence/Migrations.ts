import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";
import { reconcileCapsuleMovesId, withoutRedesignCapsuleMoves } from "./reconcileCapsuleMovesId.ts";
import {
  reconcileScheduledTaskPendingOutcomeId,
  withScheduledTaskPendingOutcome,
} from "./reconcileScheduledTaskPendingOutcomeId.ts";

import Migration0001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration0002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration0003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration0004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration0005 from "./Migrations/005_Projections.ts";
import Migration0006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration0007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration0008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration0009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration0010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration0011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration0012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration0013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration0014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration0015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration0016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import Migration0017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration0018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import Migration0019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import Migration0020 from "./Migrations/020_AuthAccessManagement.ts";
import Migration0021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import Migration0022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import Migration0023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import Migration0024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import Migration0025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import Migration0026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import Migration0027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import Migration0028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import Migration0029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import Migration0030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import Migration0031 from "./Migrations/031_AuthAuthorizationScopes.ts";
import Migration0032 from "./Migrations/032_AuthPairingProofKeyThumbprint.ts";
import Migration0033 from "./Migrations/033_ProjectionThreadQueuedMessages.ts";
import Migration0034 from "./Migrations/034_BackfillProjectionThreadLatestTurnId.ts";
import Migration0035 from "./Migrations/035_ProjectionThreadWorkspaces.ts";
import Migration0036 from "./Migrations/036_ProjectionProviderUsageLimits.ts";
import Migration0037 from "./Migrations/037_ProviderTranscriptJournal.ts";
import Migration0038 from "./Migrations/038_OrchestrationCommandReceiptEnvelopes.ts";
import Migration0039 from "./Migrations/039_OrchestrationCommandPreprocessing.ts";
import Migration0040 from "./Migrations/040_OrchestrationSetupExecutionIdentity.ts";
import Migration0041 from "./Migrations/041_ProjectionThreadActivityTurnLookupIndex.ts";
import Migration0042 from "./Migrations/042_ProjectionThreadActivityRevision.ts";
import Migration0043 from "./Migrations/043_RepairProjectionThreadActivityMetadataAndIndexes.ts";
import Migration0044 from "./Migrations/033_ProjectionThreadsSettled.ts";
import Migration0045 from "./Migrations/034_ProjectionThreadsSnoozed.ts";
import Migration0046 from "./Migrations/035_ProjectionThreadTitleRegeneration.ts";
import Migration0047 from "./Migrations/036_ProjectionThreadsPinned.ts";
import Migration0048 from "./Migrations/037_ProjectionTurnsKeysetIndex.ts";
import Migration0049 from "./Migrations/038_ProjectionThreadsPinOrderKey.ts";
import Migration0050 from "./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts";
import Migration0051 from "./Migrations/040_ProjectionProjectFaviconPath.ts";
import Migration0052 from "./Migrations/052_ProjectionThreadTitleMode.ts";
import Migration0053 from "./Migrations/053_ProjectionProviderUsageHistory.ts";
import Migration0054 from "./Migrations/041_AuthSessionClientConnection.ts";
import Migration0055 from "./Migrations/042_ProjectionThreadLinkedPullRequest.ts";
import Migration0056 from "./Migrations/043_ProjectionThreadsUnsettledAt.ts";
import Migration0057 from "./Migrations/057_ProviderTranscriptJournalBatches.ts";
import Migration0058 from "./Migrations/058_ProjectionThreadTurnRetry.ts";
import Migration0059 from "./Migrations/059_ProjectionThreadActivityKindIndex.ts";
import Migration0060 from "./Migrations/060_ProjectionThreadRecentActivityIndex.ts";
import Migration0061 from "./Migrations/061_UpgradeCodexProjectDefaults.ts";
import Migration0062 from "./Migrations/044_ClearAutomaticProjectModelDefaults.ts";
import Migration0063 from "./Migrations/045_ProjectionProjectsAutoPull.ts";
import Migration0064 from "./Migrations/046_RepairAutomaticSettlementTimestamps.ts";
import Migration0065 from "./Migrations/047_ProjectionProjectIcon.ts";
import Migration0066 from "./Migrations/063_ProjectionThreadProviderUnavailable.ts";
import Migration0067 from "./Migrations/067_ProjectionMessageOrigins.ts";
import Migration0068 from "./Migrations/068_ProjectionSkillScopes.ts";
import Migration0069 from "./Migrations/048_ProjectionThreadBranchPullRequest.ts";
import Migration0070 from "./Migrations/049_ProjectionThreadsActiveOrderKey.ts";
import Migration0071 from "./Migrations/050_ProjectionThreadPullRequests.ts";
import Migration0072 from "./Migrations/051_ProjectionThreadMessageContext.ts";
import Migration0073 from "./Migrations/052_ProjectionThreadTitleState.ts";
import Migration0074 from "./Migrations/053_PullRequestFilesViewed.ts";
import Migration0075 from "./Migrations/075_ProjectionQueuedMessageContext.ts";
import Migration0076 from "./Migrations/076_DropProviderUsageLimitsProjection.ts";
import Migration0077 from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import Migration0078 from "./Migrations/055_OrchestrationV2.ts";
import Migration0079 from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import Migration0080 from "./Migrations/080_AgentWatches.ts";
import Migration0081 from "./Migrations/081_SkillPackThreadSelections.ts";
import Migration0082 from "./Migrations/057_ScheduledTaskWebhooks.ts";
import Migration0083 from "./Migrations/058_WebhookRelayDeliveries.ts";
import Migration0084 from "./Migrations/059_McpAppModelContext.ts";
import Migration0085 from "./Migrations/060_ThreadSnapshotWindowIndexes.ts";
import Migration0086 from "./Migrations/061_PullRequestReviewGuides.ts";
import Migration0087 from "./Migrations/062_ThreadFailureLookupIndex.ts";
import Migration0088 from "./Migrations/063_DropUnusedV1Projections.ts";
import Migration0089 from "./Migrations/064_CanonicalizeThreadPullRequestLinks.ts";
import Migration0090 from "./Migrations/065_CodexUsageNativeTurnIndex.ts";
import Migration0091 from "./Migrations/066_RepairClientSettlementTimestamps.ts";
import Migration0092 from "./Migrations/067_WebhookDedupe.ts";
import Migration0093 from "./Migrations/068_ShellStopRequestIndex.ts";
import Migration0094 from "./Migrations/069_ThreadMessageSearch.ts";
import Migration0095 from "./Migrations/095_HtmlRenderState.ts";
import Migration0096 from "./Migrations/070_PeerLinks.ts";
import Migration0097 from "./Migrations/071_PeerLinkFence.ts";
import Migration0098 from "./Migrations/072_WaitingLinkRequestIndex.ts";
import Migration0099 from "./Migrations/099_ScheduledTaskFailureTracking.ts";
import Migration0100 from "./Migrations/073_ActiveTurnItemIndexes.ts";
import Migration0101 from "./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts";
import Migration0102 from "./Migrations/075_SubagentDeliveryState.ts";
import Migration0103 from "./Migrations/076_ProjectionProjectsPinArchive.ts";
import Migration0104 from "./Migrations/077_RepairBooleanSettledOverride.ts";
import Migration0105 from "./Migrations/078_DropOrchestrationEventCorrelationIndex.ts";
import Migration0106 from "./Migrations/079_DelegatedRecoveryIndexes.ts";
import Migration0107 from "./Migrations/080_ScheduledTaskThreadMode.ts";
import Migration0108 from "./Migrations/081_ProjectionMessageSearchText.ts";
import Migration0109 from "./Migrations/109_ScheduledTaskOnceRunAt.ts";
import Migration0110 from "./Migrations/110_FollowUps.ts";
import Migration0111 from "./Migrations/111_DropSkillPacks.ts";
import Migration0112 from "./Migrations/112_HtmlRenders.ts";
import Migration0113 from "./Migrations/113_NeedsYouLedger.ts";
import Migration0114 from "./Migrations/114_ProjectionProjectsWorld.ts";
import Migration0115 from "./Migrations/115_ProjectionRunsActiveStatus.ts";
import Migration0116 from "./Migrations/116_ScheduledTaskPlacement.ts";
import Migration0117 from "./Migrations/082_TurnItemConversationIndex.ts";
import Migration0118 from "./Migrations/083_CommandReadIndexes.ts";
import Migration0119 from "./Migrations/084_LastExecutedRunIndex.ts";
import Migration0120 from "./Migrations/085_TurnItemCounts.ts";
import Migration0121 from "./Migrations/086_QueuedTurnInputIndex.ts";
import Migration0122 from "./Migrations/087_ProjectionProjectsCustomTitle.ts";
import Migration0123 from "./Migrations/088_TurnItemTypeStatusIndex.ts";
import Migration0124 from "./Migrations/089_ShellThreadReadIndexes.ts";
import Migration0125 from "./Migrations/090_AuthConnectDevices.ts";
import Migration0126 from "./Migrations/091_AuthConnectDeniedRequests.ts";
import Migration0127 from "./Migrations/092_QueuedTurnInputIndexJsonValid.ts";
import Migration0128 from "./Migrations/093_ProviderTurnAttemptIndex.ts";
import Migration0129 from "./Migrations/094_TurnItemMessageOrdinalIndex.ts";
import Migration0130 from "./Migrations/095_TurnItemInlineWorkOutput.ts";
import Migration0131 from "./Migrations/096_RepairStaleTitleRegeneration.ts";
import Migration0132 from "./Migrations/097_IssueTrackerBindings.ts";
import Migration0133 from "./Migrations/098_ActiveShellIndexIndexes.ts";
import Migration0134 from "./Migrations/099_BackgroundRecoveryIndexes.ts";
import Migration0135 from "./Migrations/100_TurnStartReadIndexes.ts";
import Migration0136 from "./Migrations/101_DelegatedTaskReadIndexes.ts";
import Migration0137 from "./Migrations/102_ThreadItemCounts.ts";
import Migration0138 from "./Migrations/103_IssueTrackerAdditionalScopes.ts";
import Migration0139 from "./Migrations/104_ProjectionProjectsTrackedFolders.ts";
import Migration0140 from "./Migrations/105_TaskFolders.ts";
import Migration0141 from "./Migrations/106_WorktreePathKeyIndex.ts";
import Migration0142 from "./Migrations/107_DeferredSlashCommandIndex.ts";
import Migration0143 from "./Migrations/108_AgentFeedback.ts";
import Migration0144 from "./Migrations/109_IssueTrackerAccounts.ts";
import Migration0145 from "./Migrations/110_Workflows.ts";
import Migration0146 from "./Migrations/111_SupersededRunAttemptIndex.ts";
import Migration0147 from "./Migrations/147_FollowUpTasks.ts";
import Migration0148 from "./Migrations/148_HtmlRenderGrants.ts";
import Migration0149 from "./Migrations/112_LayoutCommandApprovals.ts";
import Migration0150 from "./Migrations/113_WorkflowSkippedRuns.ts";
import Migration0151 from "./Migrations/114_WorkflowRunIndexes.ts";
import Migration0152 from "./Migrations/115_WorkflowRunTags.ts";
import Migration0153 from "./Migrations/116_ForkHistoryMembership.ts";
import Migration0154 from "./Migrations/117_WorkflowMailSender.ts";
import Migration0155 from "./Migrations/118_WorkflowPools.ts";
import Migration0156 from "./Migrations/119_WorkflowRunSubject.ts";
import Migration0157 from "./Migrations/120_PeerLinkReachabilityErrors.ts";
import Migration0158 from "./Migrations/121_AgentFeedbackErrorCode.ts";
import Migration0159 from "./Migrations/122_WorkflowOpenedRunReceipts.ts";
import Migration0160 from "./Migrations/123_WorkflowRunTagIndex.ts";
import Migration0161 from "./Migrations/124_PullRequestThreadIndex.ts";
import Migration0162 from "./Migrations/125_WorkflowRunReferenceLookup.ts";
import Migration0163 from "./Migrations/163_CapsuleMoves.ts";
import Migration0164 from "./Migrations/126_ScheduledTaskPendingOutcome.ts";
import Migration0165 from "./Migrations/165_FollowUpNews.ts";
import Migration0166 from "./Migrations/166_PlacementFamilyPeaks.ts";
import Migration0167 from "./Migrations/127_ScheduledRunPromptIndex.ts";
import Migration0168 from "./Migrations/128_RunRestartContinuationIndex.ts";
import Migration0169 from "./Migrations/129_PendingSettleScripts.ts";
import Migration0170 from "./Migrations/130_CleanMessageSearchIndex.ts";
import Migration0171 from "./Migrations/131_WorkflowRunResultPreviews.ts";
import Migration0172 from "./Migrations/132_DropCommandReceiptSequenceIndex.ts";
import Migration0173 from "./Migrations/133_StripStoredToolOutputImageBytes.ts";
import Migration0174 from "./Migrations/174_ForkedThreadStaleAsks.ts";
import Migration0175 from "./Migrations/175_ThreadOpenAskIndex.ts";
import Migration0176 from "./Migrations/134_RefreshLinkLabelSearchText.ts";
import Migration0177 from "./Migrations/135_ScheduledTaskGateScript.ts";
import Migration0178 from "./Migrations/136_DropUnusedNodeAndTurnItemIndexes.ts";
import Migration0179 from "./Migrations/137_EffectClaimIndex.ts";
import Migration0180 from "./Migrations/138_ActiveShellIndexDelegatedFrom.ts";
import Migration0181 from "./Migrations/139_TurnItemFoldPlanningIndexes.ts";
import Migration0182 from "./Migrations/140_LimitRecoveryWakeIndex.ts";
import Migration0183 from "./Migrations/141_PendingHandoffIndex.ts";
import Migration0184 from "./Migrations/142_ThreadWorktreeLookupIndex.ts";
import Migration0185 from "./Migrations/143_IssueThreadIndex.ts";
import Migration0186 from "./Migrations/144_ScheduledTaskSendMode.ts";
import Migration0187 from "./Migrations/145_SubagentResultTransferIndex.ts";
import Migration0188 from "./Migrations/146_EffectOutboxPruneIndex.ts";
import Migration0189 from "./Migrations/147_WorkflowStepThreadIndex.ts";
import Migration0190 from "./Migrations/148_HomeWidgets.ts";
import Migration0191 from "./Migrations/149_HomeWidgetInlineWorkOutput.ts";
import Migration0192 from "./Migrations/192_CapsuleMovesRootIndex.ts";
import Migration0193 from "./Migrations/193_PlacementRoomWaits.ts";

const migrationEntries = [
  [1, "OrchestrationEvents", Migration0001],
  [2, "OrchestrationCommandReceipts", Migration0002],
  [3, "CheckpointDiffBlobs", Migration0003],
  [4, "ProviderSessionRuntime", Migration0004],
  [5, "Projections", Migration0005],
  [6, "ProjectionThreadSessionRuntimeModeColumns", Migration0006],
  [7, "ProjectionThreadMessageAttachments", Migration0007],
  [8, "ProjectionThreadActivitySequence", Migration0008],
  [9, "ProviderSessionRuntimeMode", Migration0009],
  [10, "ProjectionThreadsRuntimeMode", Migration0010],
  [11, "OrchestrationThreadCreatedRuntimeMode", Migration0011],
  [12, "ProjectionThreadsInteractionMode", Migration0012],
  [13, "ProjectionThreadProposedPlans", Migration0013],
  [14, "ProjectionThreadProposedPlanImplementation", Migration0014],
  [15, "ProjectionTurnsSourceProposedPlan", Migration0015],
  [16, "CanonicalizeModelSelections", Migration0016],
  [17, "ProjectionThreadsArchivedAt", Migration0017],
  [18, "ProjectionThreadsArchivedAtIndex", Migration0018],
  [19, "ProjectionSnapshotLookupIndexes", Migration0019],
  [20, "AuthAccessManagement", Migration0020],
  [21, "AuthSessionClientMetadata", Migration0021],
  [22, "AuthSessionLastConnectedAt", Migration0022],
  [23, "ProjectionThreadShellSummary", Migration0023],
  [24, "BackfillProjectionThreadShellSummary", Migration0024],
  [25, "CleanupInvalidProjectionPendingApprovals", Migration0025],
  [26, "CanonicalizeModelSelectionOptions", Migration0026],
  [27, "ProviderSessionRuntimeInstanceId", Migration0027],
  [28, "ProjectionThreadSessionInstanceId", Migration0028],
  [29, "ProjectionThreadDetailOrderingIndexes", Migration0029],
  [30, "ProjectionThreadShellArchiveIndexes", Migration0030],
  [31, "AuthAuthorizationScopes", Migration0031],
  [32, "AuthPairingProofKeyThumbprint", Migration0032],
  [33, "ProjectionThreadQueuedMessages", Migration0033],
  [34, "BackfillProjectionThreadLatestTurnId", Migration0034],
  [35, "ProjectionThreadWorkspaces", Migration0035],
  [36, "ProjectionProviderUsageLimits", Migration0036],
  [37, "ProviderTranscriptJournal", Migration0037],
  [38, "OrchestrationCommandReceiptEnvelopes", Migration0038],
  [39, "OrchestrationCommandPreprocessing", Migration0039],
  [40, "OrchestrationSetupExecutionIdentity", Migration0040],
  [41, "ProjectionThreadActivityTurnLookupIndex", Migration0041],
  [42, "ProjectionThreadActivityRevision", Migration0042],
  [43, "RepairProjectionThreadActivityMetadataAndIndexes", Migration0043],
  [44, "ProjectionThreadsSettled", Migration0044],
  [45, "ProjectionThreadsSnoozed", Migration0045],
  [46, "ProjectionThreadTitleRegeneration", Migration0046],
  [47, "ProjectionThreadsPinned", Migration0047],
  [48, "ProjectionTurnsKeysetIndex", Migration0048],
  [49, "ProjectionThreadsPinOrderKey", Migration0049],
  [50, "ProjectionProjectsDefaultThreadEnvMode", Migration0050],
  [51, "ProjectionProjectFaviconPath", Migration0051],
  [52, "ProjectionThreadTitleMode", Migration0052],
  [53, "ProjectionProviderUsageHistory", Migration0053],
  [54, "AuthSessionClientConnection", Migration0054],
  [55, "ProjectionThreadLinkedPullRequest", Migration0055],
  [56, "ProjectionThreadsUnsettledAt", Migration0056],
  [57, "ProviderTranscriptJournalBatches", Migration0057],
  [58, "ProjectionThreadTurnRetry", Migration0058],
  [59, "ProjectionThreadActivityKindIndex", Migration0059],
  [60, "ProjectionThreadRecentActivityIndex", Migration0060],
  [61, "UpgradeCodexProjectDefaults", Migration0061],
  [62, "ClearAutomaticProjectModelDefaults", Migration0062],
  [63, "ProjectionProjectsAutoPull", Migration0063],
  [64, "RepairAutomaticSettlementTimestamps", Migration0064],
  [65, "ProjectionProjectIcon", Migration0065],
  [66, "ProjectionThreadProviderUnavailable", Migration0066],
  [67, "ProjectionMessageOrigins", Migration0067],
  [68, "ProjectionSkillScopes", Migration0068],
  [69, "ProjectionThreadBranchPullRequest", Migration0069],
  [70, "ProjectionThreadsActiveOrderKey", Migration0070],
  [71, "ProjectionThreadPullRequests", Migration0071],
  [72, "ProjectionThreadMessageContext", Migration0072],
  [73, "ProjectionThreadTitleState", Migration0073],
  [74, "PullRequestFilesViewed", Migration0074],
  [75, "ProjectionQueuedMessageContext", Migration0075],
  [76, "DropProviderUsageLimitsProjection", Migration0076],
  [77, "ProjectionThreadsAutoSettleDisabledAt", Migration0077],
  // Upstream ids 54-56. V2 previews released OrchestrationV2 as 53 and 54;
  // reconcileV2PreviewMigration preserves their ledger.
  // Preserve this migration's schema. Future V2 schema changes need new migrations.
  [78, "OrchestrationV2", Migration0078],
  [79, "RemoveRedundantProjectionIndexes", Migration0079],
  [80, "AgentWatches", Migration0080],
  [81, "SkillPackThreadSelections", Migration0081],
  // Upstream ids 57-69.
  [82, "ScheduledTaskWebhooks", Migration0082],
  [83, "WebhookRelayDeliveries", Migration0083],
  [84, "McpAppModelContext", Migration0084],
  [85, "ThreadSnapshotWindowIndexes", Migration0085],
  [86, "PullRequestReviewGuides", Migration0086],
  [87, "ThreadFailureLookupIndex", Migration0087],
  [88, "DropUnusedV1Projections", Migration0088],
  [89, "CanonicalizeThreadPullRequestLinks", Migration0089],
  [90, "CodexUsageNativeTurnIndex", Migration0090],
  [91, "RepairClientSettlementTimestamps", Migration0091],
  [92, "WebhookDedupe", Migration0092],
  [93, "ShellStopRequestIndex", Migration0093],
  [94, "ThreadMessageSearch", Migration0094],
  [95, "HtmlRenderState", Migration0095],
  // Upstream ids 70-72.
  [96, "PeerLinks", Migration0096],
  [97, "PeerLinkFence", Migration0097],
  [98, "WaitingLinkRequestIndex", Migration0098],
  [99, "ScheduledTaskFailureTracking", Migration0099],
  // Upstream ids 73-81.
  [100, "ActiveTurnItemIndexes", Migration0100],
  [101, "ExcludeAttachmentPlaceholdersFromSearch", Migration0101],
  [102, "SubagentDeliveryState", Migration0102],
  [103, "ProjectionProjectsPinArchive", Migration0103],
  [104, "RepairBooleanSettledOverride", Migration0104],
  [105, "DropOrchestrationEventCorrelationIndex", Migration0105],
  [106, "DelegatedRecoveryIndexes", Migration0106],
  [107, "ScheduledTaskThreadMode", Migration0107],
  [108, "ProjectionMessageSearchText", Migration0108],
  [109, "ScheduledTaskOnceRunAt", Migration0109],
  [110, "FollowUps", Migration0110],
  [111, "DropSkillPacks", Migration0111],
  [112, "HtmlRenders", Migration0112],
  [113, "NeedsYouLedger", Migration0113],
  [114, "ProjectionProjectsWorld", Migration0114],
  [115, "ProjectionRunsActiveStatus", Migration0115],
  [116, "ScheduledTaskPlacement", Migration0116],
  // Upstream ids 82-111.
  [117, "TurnItemConversationIndex", Migration0117],
  [118, "CommandReadIndexes", Migration0118],
  [119, "LastExecutedRunIndex", Migration0119],
  [120, "TurnItemCounts", Migration0120],
  [121, "QueuedTurnInputIndex", Migration0121],
  [122, "ProjectionProjectsCustomTitle", Migration0122],
  [123, "TurnItemTypeStatusIndex", Migration0123],
  [124, "ShellThreadReadIndexes", Migration0124],
  [125, "AuthConnectDevices", Migration0125],
  [126, "AuthConnectDeniedRequests", Migration0126],
  [127, "QueuedTurnInputIndexJsonValid", Migration0127],
  [128, "ProviderTurnAttemptIndex", Migration0128],
  [129, "TurnItemMessageOrdinalIndex", Migration0129],
  [130, "TurnItemInlineWorkOutput", Migration0130],
  [131, "RepairStaleTitleRegeneration", Migration0131],
  [132, "IssueTrackerBindings", Migration0132],
  [133, "ActiveShellIndexIndexes", Migration0133],
  [134, "BackgroundRecoveryIndexes", Migration0134],
  [135, "TurnStartReadIndexes", Migration0135],
  [136, "DelegatedTaskReadIndexes", Migration0136],
  [137, "ThreadItemCounts", Migration0137],
  [138, "IssueTrackerAdditionalScopes", Migration0138],
  [139, "ProjectionProjectsTrackedFolders", Migration0139],
  [140, "TaskFolders", Migration0140],
  [141, "WorktreePathKeyIndex", Migration0141],
  [142, "DeferredSlashCommandIndex", Migration0142],
  [143, "AgentFeedback", Migration0143],
  [144, "IssueTrackerAccounts", Migration0144],
  [145, "Workflows", Migration0145],
  [146, "SupersededRunAttemptIndex", Migration0146],
  [147, "FollowUpTasks", Migration0147],
  [148, "HtmlRenderGrants", Migration0148],
  // Upstream ids 112-125.
  [149, "LayoutCommandApprovals", Migration0149],
  [150, "WorkflowSkippedRuns", Migration0150],
  [151, "WorkflowRunIndexes", Migration0151],
  [152, "WorkflowRunTags", Migration0152],
  [153, "ForkHistoryMembership", Migration0153],
  [154, "WorkflowMailSender", Migration0154],
  [155, "WorkflowPools", Migration0155],
  [156, "WorkflowRunSubject", Migration0156],
  [157, "PeerLinkReachabilityErrors", Migration0157],
  [158, "AgentFeedbackErrorCode", Migration0158],
  [159, "WorkflowOpenedRunReceipts", Migration0159],
  [160, "WorkflowRunTagIndex", Migration0160],
  [161, "PullRequestThreadIndex", Migration0161],
  [162, "WorkflowRunReferenceLookup", Migration0162],
  [163, "CapsuleMoves", Migration0163],
  // Upstream id 126, after fork 163.
  [164, "ScheduledTaskPendingOutcome", Migration0164],
  [165, "FollowUpNews", Migration0165],
  [166, "PlacementFamilyPeaks", Migration0166],
  // Upstream ids 127-133.
  [167, "ScheduledRunPromptIndex", Migration0167],
  [168, "RunRestartContinuationIndex", Migration0168],
  [169, "PendingSettleScripts", Migration0169],
  [170, "CleanMessageSearchIndex", Migration0170],
  [171, "WorkflowRunResultPreviews", Migration0171],
  [172, "DropCommandReceiptSequenceIndex", Migration0172],
  [173, "StripStoredToolOutputImageBytes", Migration0173],
  [174, "ForkedThreadStaleAsks", Migration0174],
  [175, "ThreadOpenAskIndex", Migration0175],
  [176, "RefreshLinkLabelSearchText", Migration0176],
  [177, "ScheduledTaskGateScript", Migration0177],
  [178, "DropUnusedNodeAndTurnItemIndexes", Migration0178],
  [179, "EffectClaimIndex", Migration0179],
  [180, "ActiveShellIndexDelegatedFrom", Migration0180],
  [181, "TurnItemFoldPlanningIndexes", Migration0181],
  [182, "LimitRecoveryWakeIndex", Migration0182],
  [183, "PendingHandoffIndex", Migration0183],
  [184, "ThreadWorktreeLookupIndex", Migration0184],
  [185, "IssueThreadIndex", Migration0185],
  [186, "ScheduledTaskSendMode", Migration0186],
  [187, "SubagentResultTransferIndex", Migration0187],
  [188, "EffectOutboxPruneIndex", Migration0188],
  [189, "WorkflowStepThreadIndex", Migration0189],
  [190, "HomeWidgets", Migration0190],
  [191, "HomeWidgetInlineWorkOutput", Migration0191],
  [192, "CapsuleMovesRootIndex", Migration0192],
  [193, "PlacementRoomWaits", Migration0193],
] as const;

export const ORCHESTRATION_V2_MIGRATION_ID = 78;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Each of these scans or rewrites every turn item, event, or message: 139 took 38s on a 10 GB
// database while the rest took milliseconds. Startup screens warn before these, so tag new ones.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  85, 87, 89, 91, 93, 94, 98, 100, 108, 117, 120, 121, 123, 127, 129, 130, 134, 170, 173, 176, 181,
  191,
]);

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
type MigrationRow = { readonly id: number; readonly name: string };

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  ledger: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  // Fork (patches/fork-workflow.md): the history once runMigrations made the fork's ledger repairs.
  const recorded = withScheduledTaskPendingOutcome(withoutRedesignCapsuleMoves(ledger)).toSorted(
    (a, b) => a.id - b.id,
  );
  const unknown = recorded.findLast(
    ({ id }) => id >= ORCHESTRATION_V2_MIGRATION_ID && !manifestNames.has(id),
  );
  if (unknown) {
    return {
      reason: `This T3 Code build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  // Preview ids move before the migrator skips everything up to the highest recorded id.
  const history =
    throughId < ORCHESTRATION_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (history === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const latest = history.at(-1)?.id ?? 0;
  const names = new Map(history.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id < ORCHESTRATION_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history, latest, preview: history !== recorded };
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0, preview: false };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  const divergent = result.history.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    return expected === name ? [] : [`${id}:${name} (this build: ${expected ?? "unknown"})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return { latest: result.latest, preview: result.preview };
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest: latestRecordedId, preview } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (preview || latestRecordedId < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  if (toMigrationInclusive === undefined || toMigrationInclusive >= ORCHESTRATION_V2_MIGRATION_ID) {
    // Each writes only to a ledger that needs its repair, which checkMigrations already assumed.
    yield* reconcileCapsuleMovesId();
    yield* reconcileScheduledTaskPendingOutcomeId();
  }
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  yield* Effect.gen(function* () {
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) ? { long: true } : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
