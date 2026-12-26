import type { OrchestrationV2ProviderFailureClass } from "@t3tools/contracts/orchestrationV2";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import { parseReadableError } from "@t3tools/client-runtime/work-log/presentation";
import { getMessages, msg, mSource } from "gt-react";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { CircleAlertIcon } from "lucide-react";
import { OpenAI } from "../Icons";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import type { MessageResolver } from "../../i18n/messages";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ThreadErrorDetail } from "./ThreadErrorDetail";

export function copyAdminRequest() {
  void writeTextToClipboard(CHATGPT_WORKSPACE_ADMIN_REQUEST, {
    target: "admin request",
    unavailableMessage: msg("Clipboard API is unavailable while copying admin request."),
    failureMessage: msg("Failed to copy admin request to the clipboard."),
  }).then(
    async () => {
      const m = await getMessages();
      toastManager.add({
        type: "success",
        title: m(msg("Request copied")),
        description: m(msg("Send it to your workspace admin.")),
      });
    },
    async () =>
      toastManager.add({
        type: "error",
        title: (await getMessages())(msg("Could not copy the request")),
      }),
  );
}

export function getThreadErrorBannerMessage(error: string): string {
  return parseReadableError(error).summary;
}

export function getThreadErrorBannerKey(
  threadKey: string,
  error: string | null,
  source: string | null = null,
): string | null {
  return error === null ? null : `${threadKey}\u0000${source ?? ""}\u0000${error}`;
}

export function shouldShowThreadErrorBanner(
  threadKey: string,
  error: string | null,
  isDismissed: boolean,
): boolean {
  return getThreadErrorBannerKey(threadKey, error) !== null && !isDismissed;
}

const sessionDismissedThreadErrorBannerKeys = new Set<string>();

export function dismissThreadErrorBannerForSession(bannerKey: string | null): void {
  if (bannerKey !== null) {
    sessionDismissedThreadErrorBannerKeys.add(bannerKey);
  }
}

export function isThreadErrorBannerDismissedForSession(bannerKey: string | null): boolean {
  return bannerKey !== null && sessionDismissedThreadErrorBannerKeys.has(bannerKey);
}

/**
 * The thread's last error as a tray notice. Structured errors show their message;
 * exact diagnostics open in the notice's details popover. Retry sends the failed
 * run's prompt again when the thread can run.
 */
export function threadErrorBannerItem(
  {
    bannerKey,
    error,
    errorClass,
    errorCode,
    detail = null,
    onDismiss,
    onRetry,
    retrying = false,
  }: {
    bannerKey: string | null;
    error: string | null;
    errorClass?: OrchestrationV2ProviderFailureClass | null;
    errorCode?: string | null;
    /** What happens next, shown below the provider's message. */
    detail?: string | null;
    onDismiss?: () => void;
    onRetry?: (() => void) | null;
    retrying?: boolean;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem | null {
  if (!error) return null;
  const message = getThreadErrorBannerMessage(error);
  const workspaceLimit = errorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || errorCode === CHATGPT_USAGE_LIMIT_CODE;
  return {
    // Only a server runtime error has a session dismissal key; a local one is cleared instead.
    id: `thread-error:${bannerKey ?? error}`,
    variant: errorClass === "usage_limit" || chatGptLimit ? "warning" : "error",
    icon: chatGptLimit ? <OpenAI aria-hidden="true" /> : <CircleAlertIcon />,
    title: chatGptLimit ? resolve(msg("ChatGPT usage limit reached")) : resolve(msg("Run failed")),
    description: workspaceLimit
      ? resolve(
          msg(
            "You've reached your workspace's limit for using your ChatGPT plan in other apps. Copy a request to ask your workspace admin for increased usage limits.",
          ),
        )
      : chatGptLimit
        ? null
        : message,
    descriptionDetails:
      !chatGptLimit && message !== error ? (
        <span className="whitespace-pre-wrap">{error}</span>
      ) : undefined,
    actions: workspaceLimit ? (
      <Button variant="ghost-muted" size="xs" onClick={copyAdminRequest}>
        {resolve(msg("Copy request for admin"))}
      </Button>
    ) : chatGptLimit ? (
      <ChatGptUsageButton variant="ghost-muted" size="xs" />
    ) : onRetry ? (
      <Button size="xs" variant="ghost-muted" disabled={retrying} onClick={onRetry}>
        {retrying ? resolve(msg("Retrying...")) : resolve(msg("Retry"))}
      </Button>
    ) : undefined,
    children: detail ? <ThreadErrorDetail detail={detail} /> : undefined,
    dismissLabel: resolve(msg("Dismiss error")),
    ...(onDismiss ? { onDismiss } : {}),
  };
}
