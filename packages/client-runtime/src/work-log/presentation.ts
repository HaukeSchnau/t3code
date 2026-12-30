import type { AssetImageDimensions, AssetResource } from "@t3tools/contracts/assets";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  isToolLifecycleItemType,
  type RuntimeItemStatus,
  type ToolActivitySource,
  type ToolActivitySurface,
  type ToolActivityIcon,
} from "@t3tools/contracts/providerRuntime";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import {
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  type T3McpToolDefinition,
  type T3McpToolSummaryAction,
} from "@t3tools/shared/t3McpToolPresentation";
import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { resolveMediaSource } from "@t3tools/client-runtime/media-source";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { viewedImageMarkdownSource } from "@t3tools/shared/markdownLinks";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import {
  classifyToolActivity,
  collectToolFilePaths,
  fileChangeOperation,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivity";
import { toolOutputIndicatesFailure } from "@t3tools/shared/toolOutput";
import {
  summarizeT3ToolCalls,
  t3ToolOutcomeLabel,
  t3ToolResultIndicatesFailure,
  type T3ToolSummaryCall,
} from "@t3tools/client-runtime/t3ToolSummary";
import { type ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import { mSource, msg, plural, part } from "gt-i18n";
import { t3ToolSentence } from "./t3ToolSentences.ts";
import type { M } from "gt-i18n";

export type WorkLogToolLifecycleStatus = RuntimeItemStatus | "stopped" | "idle";

export function toolItemForDisplay(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution":
    case "dynamic_tool": {
      const { output: _output, ...displayItem } = item;
      return displayItem;
    }
    case "file_change": {
      const { diffStr, oldStr: _oldStr, newStr: _newStr, ...displayItem } = item;
      // A failed edit's diffStr holds the provider's error, not a diff.
      return item.status === "failed" && diffStr?.trim()
        ? { ...displayItem, diffStr }
        : displayItem;
    }
    default:
      return item;
  }
}

type CompactionLabelItem = Pick<
  Extract<OrchestrationV2TurnItem, { type: "compaction" }>,
  "status" | "beforeTokenCount" | "afterTokenCount"
>;

export function contextCompactionTokenCounts(
  item: CompactionLabelItem,
  locale?: string,
): { readonly before: string; readonly after: string } | null {
  if (
    isOrchestrationV2WorkActive(item.status) ||
    item.status === "failed" ||
    item.status === "cancelled" ||
    item.status === "interrupted" ||
    item.beforeTokenCount === undefined ||
    item.afterTokenCount === undefined
  ) {
    return null;
  }
  return {
    before: formatTokens(item.beforeTokenCount, locale),
    after: formatTokens(item.afterTokenCount, locale),
  };
}

export function formatMcpServerDisplayName(server: string): string {
  const trimmed = server.trim();
  const pluginScoped = /^plugin:[^:]+:([^:\s].*)$/.exec(trimmed);
  if (pluginScoped?.[1]) return pluginScoped[1].trim();
  const pluginBare = /^plugin:([^:\s][^:]*)$/.exec(trimmed);
  if (pluginBare?.[1]) return pluginBare[1].trim();
  return trimmed;
}

const INLINE_PLUGIN_MCP_SERVER_RE = /\bplugin:[^\s:"'`,;()[\]{}]+:([^\s:"'`,;()[\]{}]+)/g;

export function formatSystemNoticeDisplayText(
  message: string,
  mcpSignIn?: { readonly server: string } | undefined,
): string {
  let formatted = message;
  const server = mcpSignIn?.server;
  if (server) {
    const displayName = formatMcpServerDisplayName(server);
    if (displayName && displayName !== server) {
      formatted = formatted.replaceAll(server, displayName);
    }
  }
  return formatted.replace(INLINE_PLUGIN_MCP_SERVER_RE, "$1");
}

export function contextCompactionLabel(
  item: CompactionLabelItem,
  resolve: M = mSource,
  locale?: string,
): string {
  if (item.status === "failed") return resolve(msg("Context compaction failed"));
  if (item.status === "cancelled" || item.status === "interrupted")
    return resolve(msg("Context compaction stopped"));
  if (isOrchestrationV2WorkActive(item.status)) return resolve(msg("Compacting context"));
  const tokens = contextCompactionTokenCounts(item, locale);
  return tokens
    ? resolve(
        msg`Context compacted ${{ before: tokens.before }} → ${{ after: tokens.after }} tokens`,
      )
    : resolve(msg("Context compacted"));
}

export function providerErrorPresentation(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "error" }>,
  resolve: M = mSource,
  locale?: string,
): { readonly label: string; readonly detail: string } {
  if (item.retry === undefined) {
    return {
      label:
        item.failure.class === "usage_limit"
          ? resolve(msg("Usage limit reached"))
          : item.title?.trim() || resolve(msg("Provider error")),
      detail: item.failure.message,
    };
  }
  const progress =
    item.retry.maxAttempts === null
      ? `${item.retry.attempt}`
      : `${item.retry.attempt}/${item.retry.maxAttempts}`;
  const counts = { progress, attempt: item.retry.attempt };
  const label =
    item.status === "running"
      ? resolve(msg`Retrying provider (${{ progress }})`)
      : item.status === "completed"
        ? resolve(
            msg`${plural(
              { attempt: counts.attempt },
              {
                one: part`Provider recovered (${{ progress: counts.progress }} retry)`,
                other: part`Provider recovered (${{ progress: counts.progress }} retries)`,
              },
            )}`,
          )
        : item.status === "failed"
          ? item.failure.class === "usage_limit"
            ? resolve(
                msg`${plural(
                  { attempt: counts.attempt },
                  {
                    one: part`Usage limit reached after ${{ progress: counts.progress }} retry`,
                    other: part`Usage limit reached after ${{ progress: counts.progress }} retries`,
                  },
                )}`,
              )
            : resolve(
                msg`${plural(
                  { attempt: counts.attempt },
                  {
                    one: part`Provider error after ${{ progress: counts.progress }} retry`,
                    other: part`Provider error after ${{ progress: counts.progress }} retries`,
                  },
                )}`,
              )
          : resolve(msg`Provider retry stopped (${{ progress }})`);
  const retryDelay =
    item.status === "running" && item.retry.retryDelayMs !== null && item.retry.retryDelayMs > 0
      ? item.retry.retryDelayMs < 1_000
        ? ` ${resolve(msg`Waiting ${{ delay: item.retry.retryDelayMs }}ms before retry.`)}`
        : ` ${resolve(
            msg`Waiting ${{ delay: new Intl.NumberFormat(locale ?? "en-US", { maximumFractionDigits: 1, useGrouping: false }).format(item.retry.retryDelayMs / 1_000) }}s before retry.`,
          )}`
      : "";
  return {
    label,
    detail: `${item.failure.message}${retryDelay}`,
  };
}

export interface WorkLogPresentationEntry {
  readonly questionAnswer?: import("@t3tools/contracts/providerPolicy").UserInputAttachmentAnswerPayload;
  readonly id: string;
  readonly createdAt: string;
  readonly label: string;
  readonly tone: "thinking" | "tool" | "info" | "error";
  readonly command?: string;
  readonly rawCommand?: string;
  readonly detail?: string;
  readonly viewedImagePath?: string;
  readonly changedFiles?: ReadonlyArray<string>;
  readonly toolTitle?: string;
  readonly toolData?: unknown;
  readonly requestKind?: string;
  readonly itemType?: OrchestrationV2TurnItem["type"];
  readonly toolLifecycleStatus?: WorkLogToolLifecycleStatus;
  readonly structuredPayload?: OrchestrationV2TurnItem;
  readonly toolSource?: ToolActivitySource;
  readonly toolSurface?: ToolActivitySurface;
  readonly toolIcon?: ToolActivityIcon;
}

export type ToolGroupAction =
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "read"
  | "edit"
  | "command"
  | "thread-create"
  | "browser"
  | "device"
  | "file-search"
  | "code-search"
  | "search"
  | "other"
  | "update";

export type ToolGroupSummaryKind =
  | "pull-request"
  | ToolGroupAction
  | "dynamic-tool"
  | "reasoning"
  | "agent-tool"
  | "tone-tool"
  | "mixed";

export function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

function workEntryToolName(
  entry: Pick<WorkLogPresentationEntry, "label" | "toolTitle" | "toolData" | "structuredPayload">,
): string | undefined {
  const item = entry.structuredPayload;
  if (item?.type === "dynamic_tool" && item.toolName) return item.toolName;
  const data = asRecord(entry.toolData);
  if (typeof data?.server === "string" && typeof data.tool === "string") {
    return `${data.server}.${data.tool}`;
  }
  if (typeof data?.toolName === "string") return data.toolName;
  return resolveT3McpToolDefinition(entry.toolTitle) ? entry.toolTitle : entry.label;
}

function workEntryToolInput(
  entry: Pick<WorkLogPresentationEntry, "toolData" | "structuredPayload">,
): unknown {
  const item = entry.structuredPayload;
  const data = asRecord(entry.toolData);
  return item?.type === "dynamic_tool"
    ? item.input
    : (data?.arguments ?? data?.input ?? data?.rawInput);
}

function workEntryToolOutput(
  entry: Pick<WorkLogPresentationEntry, "toolData" | "structuredPayload">,
): unknown {
  const item = entry.structuredPayload;
  const data = asRecord(entry.toolData);
  return item?.type === "dynamic_tool"
    ? item.output
    : (data?.output ?? data?.result ?? data?.rawOutput ?? data?.content);
}

function t3ToolStatusKey(status: string | undefined) {
  return status === "inProgress" ||
    status === "completed" ||
    status === "failed" ||
    status === "declined" ||
    status === "stopped"
    ? status
    : "other";
}

function resolveT3McpToolPresentation(
  definition: T3McpToolDefinition | null,
  status: string | undefined,
  data: unknown,
  call: T3ToolSummaryCall,
  resolve: M,
) {
  if (!definition) return null;
  const detail = definition.labels[3];

  const actionKind =
    definition.summaryAction === "link-pr" ||
    definition.summaryAction === "unlink-pr" ||
    definition.summaryAction === "list-prs" ||
    definition.summaryAction === "watch-pr" ||
    definition.summaryAction === "unwatch-pr"
      ? definition.summaryAction
      : undefined;
  const payload = asRecord(data);
  const input =
    asRecord(payload?.arguments) ?? asRecord(payload?.input) ?? asRecord(payload?.rawInput);
  const urlTarget =
    typeof input?.url === "string" ? sourceControlClients.parseChangeRequestUrl(input.url) : null;
  const number = urlTarget?.link.number ?? input?.number;
  const { shortLabel } = (urlTarget?.definition ?? sourceControlClients.get(undefined))
    .changeRequest;
  const pullRequestNumber =
    actionKind !== undefined &&
    actionKind !== "list-prs" &&
    typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
      ? number
      : null;
  const sentence = t3ToolSentence(definition.labels);
  const statusKey = t3ToolStatusKey(status);
  // A tool added to the shared table after `t3ToolSentences.ts` was generated.
  const [action, running, completed] = definition.labels;
  const fallbackVerb =
    status === "inProgress"
      ? running
      : status === "completed"
        ? completed
        : status === "failed"
          ? `Failed to ${action.toLowerCase()}`
          : status === "declined"
            ? `Declined to ${action.toLowerCase()}`
            : status === "stopped"
              ? `Stopped ${running.toLowerCase()}`
              : running;
  const outcomeLabel =
    status === "completed"
      ? t3ToolOutcomeLabel(
          definition.summaryAction,
          call,
          resolve,
          pullRequestNumber === null ? undefined : { label: shortLabel, number: pullRequestNumber },
        )
      : undefined;
  const displayName =
    outcomeLabel ??
    (sentence === undefined
      ? `${fallbackVerb} ${pullRequestNumber === null ? detail : `${shortLabel} #${pullRequestNumber}`}`
      : pullRequestNumber !== null && sentence.changeRequest !== undefined
        ? resolve(
            sentence.changeRequest({
              status: statusKey,
              changeRequest: shortLabel,
              number: String(pullRequestNumber),
            }),
          )
        : resolve(sentence.detail({ status: statusKey })));
  return {
    displayName,
    icon: definition.icon,
    ...(actionKind === undefined ? {} : { action: actionKind }),
  };
}

export function liveActivityToolStatus(status: string | undefined, presentTense: boolean) {
  if (
    status === "completed" ||
    status === "failed" ||
    status === "declined" ||
    status === "stopped" ||
    status === "idle"
  ) {
    return status;
  }
  if (presentTense || status === "inProgress") return "inProgress";
  return "completed";
}

export function workEntryCommandDescription(entry: WorkLogPresentationEntry, resolve: M) {
  const item = entry.structuredPayload;
  if (item?.type !== "command_execution") return undefined;
  const label = item.description?.trim();
  if (!label) return undefined;
  const status = entry.toolLifecycleStatus;
  if (status === "declined") return resolve(msg`Declined · ${{ label }}`);
  if (status === "stopped") return resolve(msg`Stopped · ${{ label }}`);
  if (status === "inProgress") return resolve(msg`Running · ${{ label }}`);
  if (workEntryDisplayIndicatesToolFailure(entry)) return resolve(msg`Failed · ${{ label }}`);
  return label;
}

export function genericCommandStatusLabel(
  status: ReturnType<typeof liveActivityToolStatus>,
  resolve: M = mSource,
) {
  return resolve(
    status === "inProgress"
      ? msg("Running command")
      : status === "failed"
        ? msg("Failed command")
        : status === "declined"
          ? msg("Declined command")
          : status === "stopped"
            ? msg("Stopped command")
            : msg("Ran command"),
  );
}

const GENERIC_COMMAND_TITLES = new Set(["Ran command", "Run command", "Command"]);

export function commandlessCommandLabel(
  entry: Pick<
    WorkLogPresentationEntry,
    "itemType" | "command" | "toolTitle" | "label" | "structuredPayload"
  >,
  status: ReturnType<typeof liveActivityToolStatus>,
  resolve: M = mSource,
): string | null {
  if (entry.itemType !== "command_execution" || entry.command?.trim()) return null;
  // The provider's own title, before a client substitutes its translated fallback.
  const title = (
    entry.structuredPayload ? entry.structuredPayload.title : entry.toolTitle || entry.label
  )?.trim();
  return !title || GENERIC_COMMAND_TITLES.has(normalizeCompactToolLabel(title))
    ? genericCommandStatusLabel(status, resolve)
    : null;
}

export function resolveWorkEntryToolPresentation(
  entry: Pick<
    WorkLogPresentationEntry,
    "label" | "toolTitle" | "toolData" | "toolLifecycleStatus" | "structuredPayload"
  >,
  fallbackStatus?: "inProgress" | "completed",
  resolve: M = mSource,
) {
  const definition = resolveT3McpToolDefinition(
    workEntryToolName(entry),
    workEntryToolInput(entry),
  );
  const output = workEntryToolOutput(entry);
  const failed = definition !== null && t3ToolResultIndicatesFailure(output);
  const status = entry.toolLifecycleStatus ?? fallbackStatus;
  return resolveT3McpToolPresentation(
    definition,
    failed ? "failed" : status,
    entry.toolData,
    { input: workEntryToolInput(entry), output, outcome: "completed" },
    resolve,
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function workLogEntryIsToolLike(entry: WorkLogPresentationEntry): boolean {
  if (entry.tone === "tool" || entry.tone === "thinking" || entry.tone === "error") return true;
  if (entry.command !== undefined && entry.command.trim().length > 0) return true;
  if (entry.requestKind !== undefined) return true;
  return entry.itemType !== undefined && isToolLifecycleItemType(entry.itemType);
}

function workEntryIndicatesToolFailureFromOutput(
  entry: WorkLogPresentationEntry,
  includeCommand: boolean,
): boolean {
  if (
    entry.tone === "error" ||
    entry.toolLifecycleStatus === "failed" ||
    entry.toolLifecycleStatus === "declined"
  ) {
    return true;
  }
  // Reasoning detail is the model's own prose (often tens of KB), not tool
  // output: scanning it is slow on long threads and misreads phrases like
  // "that exit code 2 is expected" as a failed tool.
  if (!workLogEntryIsToolLike(entry) || entry.itemType === "reasoning") return false;
  if (
    resolveT3McpToolDefinition(workEntryToolName(entry)) &&
    t3ToolResultIndicatesFailure(workEntryToolOutput(entry))
  ) {
    return true;
  }
  const item = entry.structuredPayload;
  if (item?.type === "command_execution") {
    // The exit code outranks text in the output or the command itself.
    if (item.exitCode !== undefined) return item.exitCode !== 0;
    if (item.outputIndicatesFailure) return true;
    if (item.output && toolOutputIndicatesFailure(item.output.slice(0, 32_768))) {
      return true;
    }
  }
  const output = includeCommand
    ? [entry.detail, entry.command].filter(Boolean).join("\n")
    : (entry.detail ?? "");
  return output.length > 0 && toolOutputIndicatesFailure(output);
}

// Rows are re-derived on every timeline update but entries are reused while
// their item is unchanged, so these per-entry checks are computed once.
const entryChecks = new WeakMap<
  WorkLogPresentationEntry,
  { failure?: boolean; displayFailure?: boolean; action?: ToolGroupAction }
>();

function checksFor(entry: WorkLogPresentationEntry) {
  let checks = entryChecks.get(entry);
  if (!checks) {
    checks = {};
    entryChecks.set(entry, checks);
  }
  return checks;
}

export function workEntryIndicatesToolFailure(entry: WorkLogPresentationEntry): boolean {
  return (checksFor(entry).failure ??= workEntryIndicatesToolFailureFromOutput(entry, true));
}

export function workEntryDisplayIndicatesToolFailure(entry: WorkLogPresentationEntry): boolean {
  return (checksFor(entry).displayFailure ??= workEntryIndicatesToolFailureFromOutput(
    entry,
    false,
  ));
}

export function isCommandCompletion(item: OrchestrationV2TurnItem | undefined): boolean {
  return (
    item?.type === "notification" && item.source.kind === "command" && item.outcome === "completed"
  );
}

export function workEntryIsFoldableTrailingActivity(entry: WorkLogPresentationEntry): boolean {
  return entry.toolLifecycleStatus !== "inProgress" && !workEntryDisplayIndicatesToolFailure(entry);
}

const HIDEABLE_TOOL_CALL_ITEM_TYPES: ReadonlySet<WorkLogPresentationEntry["itemType"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
]);

export function workEntryHiddenByToolCallVisibility(
  entry: WorkLogPresentationEntry,
  visibility: ToolCallVisibility,
): boolean {
  if (visibility === "showAll" || !HIDEABLE_TOOL_CALL_ITEM_TYPES.has(entry.itemType)) return false;
  if (visibility !== "hideSuccessful") return true;
  return entry.toolLifecycleStatus === "completed" && !workEntryDisplayIndicatesToolFailure(entry);
}

function workLogEntryIsLocalCodeSearch(entry: WorkLogPresentationEntry): boolean {
  return (
    entry.itemType === "file_search" ||
    (entry.itemType === "web_search" &&
      /\bgrep\b/i.test(normalizeCompactToolLabel(entry.toolTitle ?? entry.label)))
  );
}

export function workEntryFileAction(entry: WorkLogPresentationEntry) {
  const item = entry.structuredPayload;
  if (item?.type !== "file_change") return undefined;
  const action = fileChangeOperation(item);
  return action === "create" || action === "edit" ? action : undefined;
}

export function workEntryFileLabel(
  entry: WorkLogPresentationEntry,
  resolve: M,
  label = entry.changedFiles?.[0],
): string | undefined {
  const action = workEntryFileAction(entry);
  if (!action || !label) return undefined;
  const status = entry.toolLifecycleStatus;
  if (status === "declined") return resolve(msg`Declined · ${{ path: label }}`);
  if (status === "stopped") return resolve(msg`Stopped · ${{ path: label }}`);
  if (status === "failed")
    return action === "create"
      ? resolve(msg`Failed to create ${{ label }}`)
      : resolve(msg`Failed to edit ${{ label }}`);
  if (status === "inProgress")
    return action === "create"
      ? resolve(msg`Creating ${{ label }}`)
      : resolve(msg`Editing ${{ label }}`);
  if (status === "completed")
    return action === "create"
      ? resolve(msg`Created ${{ label }}`)
      : resolve(msg`Edited ${{ label }}`);
  return undefined;
}

export function toolGroupAction(entry: WorkLogPresentationEntry): ToolGroupAction {
  return (checksFor(entry).action ??= computeToolGroupAction(entry));
}

/**
 * The entry a live row names: the latest running one. A provider can mark a whole batch of calls
 * running at once, and a file read or search ends almost as soon as it starts, so one that still
 * looks running beside another running tool is waiting for it and gives way.
 */
export function latestRunningWork<T>(
  items: ReadonlyArray<T>,
  runningEntryOf: (item: T) => WorkLogPresentationEntry | null,
): T | undefined {
  let latest: T | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    const entry = runningEntryOf(item);
    if (entry === null) continue;
    const action = toolGroupAction(entry);
    const lookup = action === "read" || action === "file-search" || action === "code-search";
    if (latest === undefined) {
      if (!lookup) return item;
      latest = item;
    } else if (!lookup && action !== "update") {
      return item;
    }
  }
  return latest;
}

function computeToolGroupAction(entry: WorkLogPresentationEntry): ToolGroupAction {
  if (entry.itemType === "thread_created") return "thread-create";
  const presentation = resolveWorkEntryToolPresentation(entry);
  if (presentation?.action !== undefined) return presentation.action;
  if (presentation?.icon === "browser") return "browser";
  if (presentation?.icon === "device") return "device";
  if (entry.requestKind === "file-read" || entry.viewedImagePath !== undefined) return "read";
  if (entry.itemType === "approval_request" || entry.itemType === "user_input_request") {
    return workLogEntryIsToolLike(entry) ? "other" : "update";
  }
  const item = entry.structuredPayload;
  if (item?.type === "file_search" && item.title && item.pattern) {
    // File globs and content searches historically share the same wire item type.
    const globLabel = formatSearchToolLabel({ globPattern: item.pattern });
    if (globLabel && (item.title === globLabel || item.title.startsWith(`${globLabel} in `))) {
      return "file-search";
    }
  }
  const data = asRecord(entry.toolData) ?? {};
  const toolName =
    item?.type === "dynamic_tool"
      ? item.toolName
      : typeof data.toolName === "string"
        ? data.toolName
        : entry.toolTitle;
  const classified = classifyToolActivity({
    itemType:
      entry.itemType === "command_execution" ||
      entry.itemType === "file_change" ||
      entry.itemType === "web_search"
        ? entry.itemType
        : entry.itemType === "dynamic_tool"
          ? "dynamic_tool_call"
          : undefined,
    title: entry.toolTitle ?? entry.label,
    data: {
      ...data,
      ...(toolName ? { toolName } : {}),
    },
  });
  if (classified === "read") return "read";
  if (classified === "file_change" || entry.itemType === "file_change") return "edit";
  if (classified === "command" || entry.itemType === "command_execution" || entry.command) {
    return "command";
  }
  if (classified === "search") {
    return entry.itemType === "web_search" && !workLogEntryIsLocalCodeSearch(entry)
      ? "search"
      : "code-search";
  }
  if (workLogEntryIsLocalCodeSearch(entry)) return "code-search";
  if (entry.itemType === "web_search") return "search";
  if ((entry.changedFiles?.length ?? 0) > 0) return "edit";
  return workLogEntryIsToolLike(entry) ? "other" : "update";
}

export function workEntryViewedImagePath(entry: WorkLogPresentationEntry): string | null {
  // The file may not exist until the call runs, and an open row never retries a failed asset URL.
  return entry.toolLifecycleStatus === "failed" || entry.toolLifecycleStatus === "inProgress"
    ? null
    : viewedImagePathOf(entry);
}

/** The size the image's tool call recorded, used until the asset URL brings the file's own. */
export function workEntryViewedImageDimensions(
  entry: WorkLogPresentationEntry,
): AssetImageDimensions | undefined {
  const item = entry.structuredPayload;
  return item?.type === "dynamic_tool" ? item.viewedImageDimensions : undefined;
}

function viewedImagePathOf(entry: WorkLogPresentationEntry): string | null {
  return (
    viewedImagePreviewPath(entry.viewedImagePath) ??
    (toolGroupAction(entry) === "read" ? viewedImagePreviewPath(entry.detail) : undefined) ??
    null
  );
}

/** The server's copy of a viewed image, taken when the agent viewed it. */
export function workEntryObservedImage(
  entry: WorkLogPresentationEntry,
): ChatImageAttachment | undefined {
  return entry.structuredPayload?.type === "dynamic_tool"
    ? entry.structuredPayload.observedImage
    : undefined;
}

export interface ViewedImage {
  readonly path: string;
  /** Only running Reads opened it, so its file may not exist yet; show a placeholder, not a request. */
  readonly pending: boolean;
  readonly dimensions?: AssetImageDimensions;
  /** The server's copy from the path's latest view (patches/codex-observed-image-preview.md). */
  readonly observedImage: ChatImageAttachment | undefined;
}

/** Distinct images the agent opened across a tool group, in viewing order, with running Reads. */
export function workEntriesViewedImages(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): ViewedImage[] {
  const imagesByPath = new Map<string, ViewedImage>();
  for (const entry of entries) {
    if (entry.toolLifecycleStatus === "failed") continue;
    const path = viewedImagePathOf(entry);
    if (path === null) continue;
    const pending = entry.toolLifecycleStatus === "inProgress";
    const earlier = imagesByPath.get(path);
    const dimensions = workEntryViewedImageDimensions(entry) ?? earlier?.dimensions;
    imagesByPath.set(path, {
      path,
      pending: (earlier?.pending ?? true) && pending,
      ...(dimensions ? { dimensions } : {}),
      observedImage: workEntryObservedImage(entry) ?? earlier?.observedImage,
    });
  }
  return [...imagesByPath.values()];
}

export interface ViewedImageAsset {
  readonly resource: Extract<AssetResource, { readonly _tag: "media-file" | "attachment" }>;
  readonly alt: string;
  readonly srcFragment: string;
}

export function resolveViewedImageAsset(
  path: string,
  input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot?: string | null | undefined;
    /** Preferred over `source`, which may have changed or been deleted since. */
    readonly observedImage?: ChatImageAttachment | undefined;
  },
): ViewedImageAsset | null {
  if (input.observedImage !== undefined) {
    return {
      resource: { _tag: "attachment", attachmentId: input.observedImage.id },
      alt: input.observedImage.name,
      srcFragment: "",
    };
  }
  const source = viewedImageMarkdownSource(path);
  const imageSource = classifyMarkdownImageSource(source, input.workspaceRoot ?? ".");
  if (imageSource._tag !== "WorkspaceFile") return null;
  const resolvedFilePath =
    input.workspaceRoot == null && imageSource.path.startsWith("./")
      ? imageSource.path.slice(2)
      : imageSource.path;

  const media = resolveMediaSource(source, {
    threadId: input.threadId,
    workspaceRoot: input.workspaceRoot,
    resolvedFilePath,
  });
  if (media === null || media.access !== "environment") return null;
  return { resource: media.resource, alt: media.name, srcFragment: media.srcFragment };
}

function toolGroupEntryFiles(
  action: "edit" | "read",
  entry: WorkLogPresentationEntry,
): ReadonlyArray<string> {
  if (action === "edit") return entry.changedFiles ?? [];
  const item = entry.structuredPayload;
  return collectToolFilePaths(
    item?.type === "dynamic_tool" ? { input: item.input } : entry.toolData,
  );
}

function toolGroupActionCount(
  action: ToolGroupAction,
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): number {
  if (action !== "edit" && action !== "read") return entries.length;
  const files = new Set<string>();
  let entriesWithoutFiles = 0;
  for (const entry of entries) {
    const entryFiles = toolGroupEntryFiles(action, entry);
    if (entryFiles.length === 0) {
      entriesWithoutFiles += 1;
    } else {
      for (const file of entryFiles) files.add(file);
    }
  }
  return files.size + entriesWithoutFiles;
}

/** A command that exits with an error still ran, so only a declined one counts as not happening. */
function toolGroupStepDidNotHappen(
  action: "edit" | "command",
  entry: WorkLogPresentationEntry,
): boolean {
  if (entry.toolLifecycleStatus === "declined") return true;
  if (entry.toolLifecycleStatus !== "failed") return false;
  // Claude reports a declined call as failed and marks it as never executed.
  return action === "edit" || entry.structuredPayload?.toolNonExecutionKind !== undefined;
}

function summarizeToolGroupAction(
  action: ToolGroupAction,
  entries: ReadonlyArray<WorkLogPresentationEntry>,
  resolve: M,
): string {
  if (action !== "edit" && action !== "command") {
    return toolGroupActionLabel(action, toolGroupActionCount(action, entries), resolve);
  }
  const happened = entries.filter((entry) => !toolGroupStepDidNotHappen(action, entry));
  if (happened.length > 0) {
    return toolGroupActionLabel(action, toolGroupActionCount(action, happened), resolve);
  }
  const count = toolGroupActionCount(action, entries);
  return action === "edit"
    ? resolve(
        msg`${plural(
          { count },
          {
            one: part`Tried to change ${{ count }} file`,
            other: part`Tried to change ${{ count }} files`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { count },
          {
            one: part`Tried to run ${{ count }} command`,
            other: part`Tried to run ${{ count }} commands`,
          },
        )}`,
      );
}

function toolGroupActionLabel(action: ToolGroupAction, count: number, resolve: M): string {
  switch (action) {
    case "link-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Linked ${{ count }} pull request`,
            other: part`Linked ${{ count }} pull requests`,
          },
        )}`,
      );
    case "unlink-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Unlinked ${{ count }} pull request`,
            other: part`Unlinked ${{ count }} pull requests`,
          },
        )}`,
      );
    case "watch-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Watching ${{ count }} pull request`,
            other: part`Watching ${{ count }} pull requests`,
          },
        )}`,
      );
    case "unwatch-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Stopped watching ${{ count }} pull request`,
            other: part`Stopped watching ${{ count }} pull requests`,
          },
        )}`,
      );
    case "list-prs":
      return resolve(
        msg`${plural(
          { count },
          {
            "=1": "Checked linked pull requests",
            other: part`Checked linked pull requests ${{ count }} times`,
          },
        )}`,
      );
    case "read":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Read ${{ count }} file`,
            other: part`Read ${{ count }} files`,
          },
        )}`,
      );
    case "edit":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Changed ${{ count }} file`,
            other: part`Changed ${{ count }} files`,
          },
        )}`,
      );
    case "command":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Ran ${{ count }} command`,
            other: part`Ran ${{ count }} commands`,
          },
        )}`,
      );
    case "thread-create":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Created ${{ count }} thread`,
            other: part`Created ${{ count }} threads`,
          },
        )}`,
      );
    case "device":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Used device controls ${{ count }} time`,
            other: part`Used device controls ${{ count }} times`,
          },
        )}`,
      );
    case "browser":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Used browser ${{ count }} time`,
            other: part`Used browser ${{ count }} times`,
          },
        )}`,
      );
    case "search":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Searched the web ${{ count }} time`,
            other: part`Searched the web ${{ count }} times`,
          },
        )}`,
      );
    case "file-search":
      return resolve(msg("Searched files"));
    case "code-search":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Searched code ${{ count }} time`,
            other: part`Searched code ${{ count }} times`,
          },
        )}`,
      );
    case "other":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Used ${{ count }} tool`,
            other: part`Used ${{ count }} tools`,
          },
        )}`,
      );
    case "update":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Received ${{ count }} update`,
            other: part`Received ${{ count }} updates`,
          },
        )}`,
      );
  }
}

function joinClauses(items: ReadonlyArray<string>, resolve: M, locale = "en"): string {
  if (items.length === 2) {
    return resolve(msg`${{ first: items[0]! }} and ${{ second: items[1]! }}`);
  }
  return formatConjunctionList(items, locale, resolve);
}

function t3ToolSummaryCall(entry: WorkLogPresentationEntry): T3ToolSummaryCall {
  return {
    input: workEntryToolInput(entry),
    output: workEntryToolOutput(entry),
    outcome:
      entry.toolLifecycleStatus === "failed" ||
      entry.toolLifecycleStatus === "declined" ||
      entry.tone === "error"
        ? "failed"
        : entry.toolLifecycleStatus === "completed"
          ? "completed"
          : "unfinished",
  };
}

function summaryActionPriority(action: ToolGroupAction | T3McpToolSummaryAction): number {
  switch (action) {
    case "command":
    case "edit":
    case "delegate":
    case "task-cancel":
    case "thread-create":
    case "thread-send":
    case "thread-interrupt":
    case "workflow-stop":
    case "background-wait":
    case "schedule-create":
    case "schedule-update":
    case "schedule-delete":
    case "schedule-run":
    case "thread-configure":
    case "thread-fork":
    case "thread-merge":
    case "thread-organize":
    case "thread-update":
    case "queue-edit":
    case "queue-cancel":
    case "queue-reorder":
    case "queue-steer":
    case "question-respond":
    case "worktree-handoff":
    case "home-file-keep":
    case "thread-move":
    case "project-create":
    case "project-update":
    case "project-delete":
    case "project-clone":
    case "environment-update":
    case "theme-set":
    case "widget-set":
    case "widget-delete":
    case "mcp-server-update":
    case "mcp-server-remove":
    case "attachment-prepare":
    case "attachment-discard":
    case "attachment-send":
      return 0;
    case "other":
    case "update":
    case "tool-search":
      return 2;
    default:
      return 1;
  }
}

// Approvals and completion notices report on other steps, so counting them inflates the total.
function summarizedSteps(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): ReadonlyArray<WorkLogPresentationEntry> {
  const steps = entries.filter(
    (entry) => entry.itemType !== "approval_request" && entry.itemType !== "notification",
  );
  return steps.length > 0 ? steps : entries;
}

export function summarizeToolGroup(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
  resolve: M = mSource,
  locale?: string,
): {
  summary: string;
  hasFailure: boolean;
} {
  const toolEntries = entries.filter((entry) => entry.itemType !== "reasoning");
  if (entries.length > 0 && toolEntries.length === 0) {
    return {
      summary:
        entries.length === 1
          ? resolve(msg({ context: "noun, a reasoning step" })`Thought`)
          : resolve(msg`Thought (×${{ count: entries.length }})`),
      hasFailure: false,
    };
  }
  entries = summarizedSteps(toolEntries);
  const groups = new Map<
    ToolGroupAction | T3McpToolSummaryAction,
    {
      action: ToolGroupAction;
      t3Action: T3McpToolSummaryAction | null;
      entries: WorkLogPresentationEntry[];
    }
  >();
  const sources = new Map<string, ToolActivitySource>();
  for (const entry of entries) {
    const t3Action = resolveT3McpSummaryAction(
      workEntryToolName(entry),
      t3ToolSummaryCall(entry).input,
    );
    if (entry.toolSource && t3Action === null) {
      sources.set(entry.toolSource.key, entry.toolSource);
      continue;
    }
    const action = toolGroupAction(entry);
    const key = t3Action ?? action;
    const group = groups.get(key);
    if (group) group.entries.push(entry);
    else groups.set(key, { action, t3Action, entries: [entry] });
  }
  const summaries = [...groups].map(([action, group], index) => ({
    index,
    count: group.entries.length,
    priority: summaryActionPriority(action),
    ...(group.t3Action
      ? summarizeT3ToolCalls(group.t3Action, group.entries.map(t3ToolSummaryCall), resolve)
      : {
          label: summarizeToolGroupAction(group.action, group.entries, resolve),
          failedCount: group.entries.filter(workEntryDisplayIndicatesToolFailure).length,
        }),
  }));
  const selected =
    summaries.length <= 3
      ? summaries
      : [...summaries]
          .sort((a, b) => a.priority - b.priority || a.index - b.index)
          .slice(0, 2)
          .sort((a, b) => a.index - b.index);
  const labels = selected.map(({ label }) => label);
  if (sources.size > 0) {
    const sourceValues = [...sources.values()];
    const sourceNames = [...new Set(sourceValues.map((source) => source.name))];
    const names = joinClauses(sourceNames, resolve, locale);
    const allIntegrations = sourceValues.every((source) => source.kind === "integration");
    labels.unshift(
      allIntegrations
        ? resolve(
            msg`${plural(
              { count: sourceNames.length },
              {
                "=1": part`Used ${{ names }} integration`,
                other: part`Used ${{ names }} integrations`,
              },
            )}`,
          )
        : resolve(msg`Used ${{ names }}`),
    );
  }
  const sourcedCount = entries.filter(
    (entry) =>
      entry.toolSource !== undefined &&
      resolveT3McpToolDefinition(workEntryToolName(entry)) === null,
  ).length;
  const remainingCount =
    entries.length - sourcedCount - selected.reduce((count, group) => count + group.count, 0);
  if (remainingCount > 0) {
    labels.push(
      resolve(
        msg`${plural(
          { count: remainingCount },
          {
            one: part`Performed ${{ count: remainingCount }} other action`,
            other: part`Performed ${{ count: remainingCount }} other actions`,
          },
        )}`,
      ),
    );
  }
  // German capitalizes nouns mid-sentence, so only the non-noun starts in the German
  // catalog's summary labels are lowercased; keep this list in step with that catalog.
  const isGerman = /^de(?:-|$)/i.test(locale ?? "");
  const lowercaseGermanLead =
    /^(?:An|Auf|Nach|Beobachtet|Eingereihte|Geplante|Offene|Verknüpft(?:e)?|Versucht|Set up)\b/u;
  const sentenceLabels = labels.map((label, index) =>
    index === 0 || (isGerman && !lowercaseGermanLead.test(label))
      ? label
      : label.charAt(0).toLowerCase() + label.slice(1),
  );
  const summary = joinClauses(sentenceLabels, resolve, locale);
  return { summary, hasFailure: summaries.some((group) => group.failedCount > 0) };
}

export function toolGroupSummaryKind(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): ToolGroupSummaryKind {
  const toolEntries = entries.filter((entry) => entry.itemType !== "reasoning");
  if (entries.length > 0 && toolEntries.length === 0) return "reasoning";
  entries = summarizedSteps(toolEntries);
  if (
    entries.length > 0 &&
    entries.every((entry) => resolveWorkEntryToolPresentation(entry)?.icon === "pull-request")
  )
    return "pull-request";
  const actions = new Set(entries.map(toolGroupAction));
  if (actions.size !== 1) return "mixed";
  const action = actions.values().next().value!;
  if (action !== "other") return action;
  const fallbackKinds = new Set(
    entries.map((entry): ToolGroupSummaryKind => {
      if (entry.itemType === "dynamic_tool") return "dynamic-tool";
      if (entry.itemType === "subagent") return "agent-tool";
      if (entry.tone === "thinking") return "agent-tool";
      if (entry.tone === "tool") return "tone-tool";
      return "other";
    }),
  );
  return fallbackKinds.size === 1 ? fallbackKinds.values().next().value! : "mixed";
}

const isBlank = (char: string) => char === "" || /\s/.test(char);
const isPunctuation = (char: string) => /[\p{P}\p{S}]/u.test(char);
const isPathSeparator = (char: string) => char === "/" || char === "\\";
const codeSpanPattern = /(?<!`)(`+)(?!`)[^]*?(?<!`)\1(?!`)/g;

// Removes the `**` pairs Markdown reads as bold and keeps code spans, exponents (`2**3`) and
// globstars (`src/**`). A pair whose ends could both be literal is bold around one word, or around
// a path with no other asterisk in it (`**/my dir/**`), unless its paragraph has another globstar:
// `**/*.ts, **/foo/** and dist/**` is three globs.
function stripBoldMarkers(text: string): string {
  if (!text.includes("**")) return text;
  const codeSpans = [...text.matchAll(codeSpanPattern)].map(
    (match) => [match.index, match.index + match[0].length] as const,
  );
  let codeSpan = 0;
  const removed = new Set<number>();
  let pathPairs: number[] = [];
  let pathRuns: number[] = [];
  let openers: Array<{
    index: number;
    end: number;
    certain: boolean;
    path: boolean;
    unclosed: boolean;
  }> = [];
  let scanned = 0;
  // A thought is read while it streams, so bold that has not closed yet is still bold.
  const endParagraph = () => {
    for (const opener of openers) if (opener.unclosed) removed.add(opener.index);
    if (pathRuns.every((index) => removed.has(index) || pathPairs.includes(index))) {
      for (const index of pathPairs) removed.add(index);
    }
    openers = [];
    pathPairs = [];
    pathRuns = [];
  };
  for (const match of text.matchAll(/(?<!\*)\*{2,3}(?!\*)/g)) {
    const index = match.index;
    const end = index + match[0].length;
    while (codeSpan < codeSpans.length && codeSpans[codeSpan]![1] <= index) codeSpan++;
    if (codeSpan < codeSpans.length && index > codeSpans[codeSpan]![0]) continue;
    if (/\n[ \t]*\n/.test(text.slice(scanned, index))) endParagraph();
    scanned = end;
    const prev = text[index - 1] ?? "";
    const next = text[end] ?? "";
    if (isPathSeparator(prev) || isPathSeparator(next)) pathRuns.push(index);
    // A backslash escapes the asterisk after it.
    if (prev === "\\" || (prev === "/" && isPathSeparator(next))) continue;
    const leftFlanking =
      !isBlank(next) && (!isPunctuation(next) || isBlank(prev) || isPunctuation(prev));
    const rightFlanking =
      !isBlank(prev) && (!isPunctuation(prev) || isBlank(next) || isPunctuation(next));
    const opener = openers.at(-1);
    if (opener && rightFlanking) {
      const inner = text.slice(opener.end, index);
      const certain = opener.certain || (!leftFlanking && prev !== "/");
      const aroundPath = opener.path && prev === "/" && !inner.includes("*");
      if (certain || !/\s/.test(inner) || aroundPath) {
        if (!certain && aroundPath) pathPairs.push(opener.index, index);
        else removed.add(opener.index).add(index);
        openers.pop();
        continue;
      }
    }
    if (!leftFlanking) continue;
    openers.push({
      index,
      end,
      // After a closing bracket it is an exponent: `(a+b)**2`.
      certain: !rightFlanking && !isPathSeparator(next) && !/[)\]}]/.test(prev),
      path: !rightFlanking && isPathSeparator(next),
      unclosed: isBlank(prev) && /[\p{L}\p{N}`]/u.test(next),
    });
  }
  endParagraph();
  let stripped = "";
  let from = 0;
  for (const index of [...removed].sort((a, b) => a - b)) {
    stripped += text.slice(from, index);
    from = index + 2;
  }
  return stripped + text.slice(from);
}

// Every `[` before the same `]` fails alike, so brackets that are no link are matched and kept whole:
// retrying from each one is quadratic.
const unlinkedText = (markdown: string) =>
  markdown
    .replace(
      /!?\[([^\]]*)(?:$|\](\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\))?)/g,
      (match, label: string, destination?: string) => (destination === undefined ? match : label),
    )
    .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+\.)[ \t]+/gm, "");

const plainText = (unlinked: string) =>
  stripBoldMarkers(unlinked)
    .replace(/`+|~~/g, "")
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+)(?<!\s)\*(?![\w*])/g, "$1$2")
    .replace(/(^|\W)_(?![\s_])((?:[^_\n]|(?<=\w)_(?=\w))+)(?<![\s_])_(?!\w)/g, "$1$2")
    .replace(/\s+/g, " ");

const maxThoughtPrefix = 1024;

function firstSentence(text: string): string | undefined {
  // CJK sentences end in full-width marks with no space after them.
  const end = /[.?!]["'”’)]?(?=\s)|[。！？]["'”’）」』]?/.exec(text);
  return end ? text.slice(0, end.index + end[0].length) : undefined;
}

const leadingHeadingPattern = /^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)/;
const headingLinePattern = /^ {0,3}\*\*([^*\r\n]+)\*\*[ \t]*\r?$/;
const fenceLinePattern = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})+)? {0,3}(`{3,}|~{3,})/;

// Some providers concatenate every `**Heading**` section of a thought into one reasoning item;
// track the newest completed heading outside fenced code blocks.
function latestThoughtHeading(markdown: string): string | undefined {
  let heading = leadingHeadingPattern.exec(markdown)?.[1];
  if (heading === undefined) return undefined;
  let fence: { marker: string; indent: number } | undefined;
  let lineStart = 0;
  let lineEnd = markdown.indexOf("\n");
  // Skip the final unterminated line: it may still be streaming (`**Note:**` before ` more text`).
  while (lineEnd !== -1) {
    const line = markdown.slice(lineStart, lineEnd);
    // A list item's fence ends when a nonblank line leaves the item.
    if (fence?.indent && line.slice(0, fence.indent).trim()) fence = undefined;
    const content = line.slice(fence?.indent ?? 0);
    const match = fenceLinePattern.exec(content);
    if (match) {
      const marker = match[2]!;
      const indent = match[1]?.length ?? 0;
      const info = content.slice(match[0].length);
      if (!fence) {
        if (marker[0] === "~" || !info.includes("`")) fence = { marker, indent };
      } else if (!indent && marker.startsWith(fence.marker) && info.trim() === "") {
        fence = undefined;
      }
    } else if (!fence) {
      heading = headingLinePattern.exec(line)?.[1] ?? heading;
    }
    lineStart = lineEnd + 1;
    lineEnd = markdown.indexOf("\n", lineStart);
  }
  return heading;
}

export function liveThoughtLine(detail: string, sliceSource?: (text: string) => string): string {
  const heading = latestThoughtHeading(detail);
  const source = heading ?? detail;
  const markdown = sliceSource ? sliceSource(source) : source;
  if (heading !== undefined) return plainText(unlinkedText(markdown)).trim();
  // Streaming thoughts grow without bound, so read prefixes ending at a blank line, doubling in
  // length, until one shows the first sentence. Only links and code spans reach across a blank
  // line, so a prefix with none left open reads the same as the whole text up to its end. A prefix
  // that fails this costs a full parse on top, so prefixes stay short enough for that to be cheap.
  const blankLine = /\n[ \t]*\n/g;
  while (
    blankLine.exec(markdown) &&
    blankLine.lastIndex <= maxThoughtPrefix &&
    blankLine.lastIndex * 2 < markdown.length
  ) {
    const prefix = markdown.slice(0, blankLine.lastIndex);
    blankLine.lastIndex *= 2;
    if (!/[.?!][^\s\p{L}\p{N}.?!]*\s|[。！？]/u.test(prefix)) continue;
    const unlinked = unlinkedText(prefix);
    if (unlinked.includes("[")) continue;
    // Code spans only decide which `**` are kept, so they matter only when the prefix has some.
    if (unlinked.includes("**") && unlinked.replace(codeSpanPattern, "").includes("`")) continue;
    const sentence = firstSentence(plainText(unlinked).trimStart());
    if (sentence !== undefined) return sentence;
  }
  const text = plainText(unlinkedText(markdown)).trim();
  return firstSentence(text) ?? text;
}

/** A running command's time so far, in whole seconds so the ticking label never shows tenths. */
export function formatRunningFor(elapsedMs: number, resolve: M = mSource): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  const duration =
    seconds < 60 ? resolve(msg`${{ seconds }}s`) : formatDuration(seconds * 1_000, resolve);
  return resolve(
    msg({ context: "how long a running command has run so far" })`for ${{ duration }}`,
  );
}

function normalizeFailureComparisonText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s"'`()[\]{}.,;:!?—–-]+/gu, " ")
    .trim();
}

/**
 * Providers such as Claude Code emit a synthetic assistant reply carrying the same
 * error text as the failed turn result (sometimes differing by a redaction bracket or
 * 500-char truncation). Match conservatively so real partial replies are never hidden.
 */
export function isDuplicateFailureMessage(failureMessage: string, candidateText: string): boolean {
  const normFailure = normalizeFailureComparisonText(failureMessage);
  const normCandidate = normalizeFailureComparisonText(candidateText);
  if (normFailure.length === 0 || normCandidate.length === 0) return false;
  if (normFailure === normCandidate) return true;
  const shorterNorm = Math.min(normFailure.length, normCandidate.length);
  const longerNorm = Math.max(normFailure.length, normCandidate.length);
  if (shorterNorm < 40) return false;
  if (!normFailure.startsWith(normCandidate) && !normCandidate.startsWith(normFailure)) {
    return false;
  }
  const shorterRaw = Math.min(failureMessage.trim().length, candidateText.trim().length);
  return shorterNorm / longerNorm >= 0.75 || shorterRaw >= 400;
}

export interface ReadableErrorParts {
  readonly summary: string;
  readonly guidance: string | null;
  readonly details: string | null;
}

const EMBEDDED_ERROR_STATUS = /^(?:API Error|Error|HTTP)\s*:?\s*(\d{3})\b/iu;
const DIAGNOSTIC_PAREN_MARKER =
  /\b(?:providers?=|model=|last (?:upstream )?error:|error_description|request_id=|trace_id=|cf-ray|upstream\s+error)|\[REDACTED\]/iu;
const GUIDANCE_SENTENCE_BREAK =
  /\.\s+(?=(?:This |If |Please |Try |Check |Retry |Wait |Contact |Start |Run |You ))/u;
const LONG_ERROR_CHAR_THRESHOLD = 260;
const LONG_ERROR_LINE_THRESHOLD = 4;
const LONG_ERROR_SUMMARY_MAX_CHARS = 180;

function extractJsonErrorFields(payload: unknown): {
  readonly message: string | null;
  readonly type: string | null;
} | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  const nested =
    typeof record.error === "object" && record.error !== null
      ? (record.error as Record<string, unknown>)
      : null;
  const rawMessage =
    nested && typeof nested.message === "string" && nested.message.trim().length > 0
      ? nested.message
      : typeof record.message === "string" && record.message.trim().length > 0
        ? record.message
        : null;
  const rawType =
    nested && typeof nested.type === "string" && nested.type.trim().length > 0
      ? nested.type.trim()
      : nested && typeof nested.code === "string" && nested.code.trim().length > 0
        ? nested.code.trim()
        : typeof record.type === "string" &&
            record.type.trim().length > 0 &&
            record.type.trim().toLowerCase() !== "error"
          ? record.type.trim()
          : null;
  return rawMessage !== null || rawType !== null ? { message: rawMessage, type: rawType } : null;
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function compactSummaryLine(trimmed: string): string {
  const firstLine = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const candidate = firstLine ?? trimmed;
  if (candidate.length <= LONG_ERROR_SUMMARY_MAX_CHARS) return candidate;
  const sentenceEnd = /[.?!](?=\s)/u.exec(candidate.slice(0, LONG_ERROR_SUMMARY_MAX_CHARS));
  if (sentenceEnd && sentenceEnd.index >= 24) {
    return candidate.slice(0, sentenceEnd.index + 1);
  }
  const cut = candidate.slice(0, LONG_ERROR_SUMMARY_MAX_CHARS);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace >= 40 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * Separates raw API, gateway, and JSON errors into a scannable summary, optional
 * human guidance, and full raw diagnostics. Short plain errors stay single-part
 * (`details: null`) so callers render them with zero extra chrome.
 */
export function parseReadableError(raw: string): ReadableErrorParts {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { summary: raw, guidance: null, details: null };
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const fields = extractJsonErrorFields(JSON.parse(trimmed));
      if (fields?.message !== null && fields?.message !== undefined) {
        return {
          summary: fields.message,
          guidance: null,
          details: trimmed !== fields.message.trim() ? trimmed : null,
        };
      }
      if (fields?.type) {
        return { summary: fields.type, guidance: null, details: trimmed };
      }
    } catch {
      // Fall through to non-JSON parsing.
    }
  }

  const jsonStart = trimmed.indexOf("{");
  const jsonEnd = trimmed.lastIndexOf("}");
  if (jsonStart > 0 && jsonEnd > jsonStart) {
    try {
      const fields = extractJsonErrorFields(JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)));
      if (fields !== null) {
        const prefix = trimmed.slice(0, jsonStart).trim();
        const status = EMBEDDED_ERROR_STATUS.exec(prefix)?.[1] ?? null;
        const core = fields.message?.trim() || fields.type;
        if (core) {
          const after = trimmed
            .slice(jsonEnd + 1)
            .replace(/^[\s.;:]+/u, "")
            .trim();
          const summaryBase = status ? `API Error ${status}: ${core}` : core;
          const shortParentheticalAfter = after.startsWith("(") && after.length <= 48;
          return {
            summary: shortParentheticalAfter ? `${summaryBase} ${after}` : summaryBase,
            guidance: !shortParentheticalAfter && after.length > 0 ? after : null,
            details: trimmed,
          };
        }
      }
    } catch {
      // Embedded braces were not valid JSON; continue.
    }
  }

  let searchFrom = 0;
  while (searchFrom < trimmed.length) {
    const openIndex = trimmed.indexOf(" (", searchFrom);
    if (openIndex < 0) break;
    const parenStart = openIndex + 1;
    const closeIndex = findMatchingParen(trimmed, parenStart);
    const segment =
      closeIndex > parenStart
        ? trimmed.slice(parenStart, closeIndex + 1)
        : trimmed.slice(parenStart);
    if (!DIAGNOSTIC_PAREN_MARKER.test(segment)) {
      searchFrom = parenStart + 1;
      continue;
    }
    const head = trimmed.slice(0, openIndex).trimEnd();
    if (head.length < 8) {
      searchFrom = parenStart + 1;
      continue;
    }
    let after = "";
    if (closeIndex > parenStart) {
      after = trimmed
        .slice(closeIndex + 1)
        .replace(/^[\s.;:]+/u, "")
        .trim();
    } else {
      const guidanceBreak = GUIDANCE_SENTENCE_BREAK.exec(segment);
      if (guidanceBreak) {
        after = segment.slice(guidanceBreak.index + guidanceBreak[0].length).trim();
      }
    }
    const shortParentheticalAfter = after.startsWith("(") && after.length <= 48;
    return {
      summary: shortParentheticalAfter ? `${head} ${after}` : head,
      guidance: !shortParentheticalAfter && after.length > 0 ? after : null,
      details: trimmed,
    };
  }

  const lines = trimmed.split(/\r?\n/u);
  if (trimmed.length > LONG_ERROR_CHAR_THRESHOLD || lines.length > LONG_ERROR_LINE_THRESHOLD) {
    const summary = compactSummaryLine(trimmed);
    if (summary !== trimmed) {
      return { summary, guidance: null, details: trimmed };
    }
  }

  return { summary: raw, guidance: null, details: null };
}
