import { parseActiveThreadPath } from "../keyboard/hardwareKeyboardCommands";

function dataFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const content = (request as { readonly content?: unknown }).content;
  if (typeof content !== "object" || content === null) {
    return null;
  }
  // On iOS expo reads `data` from Expo's own push format only; what a server sends straight to
  // APNs arrives as the trigger's payload.
  const trigger = (request as { readonly trigger?: { readonly payload?: unknown } | null }).trigger;
  const data = (content as { readonly data?: unknown }).data ?? trigger?.payload;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

/**
 * One notification as it was shown. A thread's alerts replace one another under one identifier, so
 * when it arrived tells a tap on a later one from a repeat of the first.
 */
function shownIdFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  const date = (notification as { readonly date?: unknown }).date;
  return typeof identifier === "string" ? `${identifier}@${String(date)}` : null;
}

function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }
  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

/**
 * The link of the summary after a night to Needs you, which here opens without the list's filters:
 * the server counted without them.
 */
const NEEDS_YOU_DEEP_LINK = "/triage";
const ALL_NEEDS_YOU_ROUTE = "/triage?all=1";

function normalizeDeepLink(value: string): string | null {
  if (value === NEEDS_YOU_DEEP_LINK) return ALL_NEEDS_YOU_ROUTE;
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") {
    return null;
  }

  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

/** Encoded like the links in alerts; navigation paths leave characters such as `:` plain. */
export function threadDeepLinkOnScreen(pathname: string): string | null {
  const thread = parseActiveThreadPath(pathname);
  return thread && encodeThreadDeepLink(thread);
}

export function extractAgentNotificationDeepLink(response: unknown): string | null {
  const data = dataFromNotificationResponse(response);
  const deepLink = data?.deepLink;
  if (typeof deepLink === "string") {
    const normalizedDeepLink = normalizeDeepLink(deepLink);
    if (normalizedDeepLink) {
      return normalizedDeepLink;
    }
  }

  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (typeof environmentId === "string" && typeof threadId === "string") {
    return encodeThreadDeepLink({ environmentId, threadId });
  }
  return null;
}

/**
 * Notification actions the native module answers in the background
 * (modules/t3-agent-notifications/ios/AgentReplyHandler.swift). expo-notifications still reports
 * them here, and as the last response on the next launch, but they must not open the thread.
 */
export const NATIVE_AGENT_NOTIFICATION_ACTIONS: ReadonlySet<string> = new Set([
  "AGENT_REPLY",
  "AGENT_RETRY",
]);

function actionIdentifierFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const actionIdentifier = (response as { readonly actionIdentifier?: unknown }).actionIdentifier;
  return typeof actionIdentifier === "string" ? actionIdentifier : null;
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (deepLink: string) => void;
}): void {
  const actionIdentifier = actionIdentifierFromNotificationResponse(input.response);
  if (actionIdentifier !== null && NATIVE_AGENT_NOTIFICATION_ACTIONS.has(actionIdentifier)) {
    return;
  }
  const responseId = shownIdFromNotificationResponse(input.response);
  if (responseId && input.handledResponseIds.has(responseId)) {
    return;
  }
  const deepLink = extractAgentNotificationDeepLink(input.response);
  if (deepLink) {
    input.navigate(deepLink);
  }
  if (responseId) {
    input.handledResponseIds.add(responseId);
  }
}
