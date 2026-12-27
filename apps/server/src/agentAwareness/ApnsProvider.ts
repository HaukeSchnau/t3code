// oxlint-disable effecttsgo/node-builtin-import -- APNs needs an ES256 JWT and HTTP/2, which Effect does not provide.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";

import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const LIVE_ACTIVITY_NAME = "AgentActivity";
const PROVIDER_TOKEN_TTL_MS = 45 * 60 * 1_000;
const STALE_AFTER_SECONDS = 10 * 60;
const DISMISS_AFTER_SECONDS = 5 * 60;
const CONTENTLESS_DISMISS_AFTER_SECONDS = 15;

export interface ApnsProviderCredentials {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: string;
}

interface ApnsTarget {
  readonly token: string;
  readonly bundleId: string;
  readonly environment: "sandbox" | "production";
}

/**
 * Notification categories the iOS app registers at launch (t3-agent-notifications). Each one
 * adds a text Reply action, which the app hands to the thread reply endpoint without opening.
 */
export type ApnsNotificationCategory = "AGENT_INPUT" | "AGENT_DONE";

export interface ApnsDeliveryResult {
  readonly ok: boolean;
  readonly status: number;
  readonly reason: string | null;
  readonly apnsId: string | null;
}

export class ApnsProviderConfigurationError extends Schema.TaggedError<ApnsProviderConfigurationError>()(
  "ApnsProviderConfigurationError",
  { message: Schema.String },
) {}

export class ApnsProviderDeliveryError extends Schema.TaggedError<ApnsProviderDeliveryError>()(
  "ApnsProviderDeliveryError",
  {
    message: Schema.String,
    tokenSuffix: Schema.String,
    cause: Schema.Defect(),
  },
) {}

function encodeBase64Url(value: string | Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}

export function makeApnsProviderToken(input: {
  readonly credentials: ApnsProviderCredentials;
  readonly issuedAtUnixSeconds: number;
}): string {
  const header = encodeBase64Url(JSON.stringify({ alg: "ES256", kid: input.credentials.keyId }));
  const payload = encodeBase64Url(
    JSON.stringify({ iss: input.credentials.teamId, iat: input.issuedAtUnixSeconds }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), {
    key: input.credentials.privateKey.replace(/\\n/g, "\n"),
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${encodeBase64Url(signature)}`;
}

function contentState(state: RelayAgentActivityAggregateState) {
  return {
    name: LIVE_ACTIVITY_NAME,
    props: JSON.stringify(state),
  };
}

export function makeLiveActivityPayload(input: {
  readonly event: "update" | "end";
  readonly state: RelayAgentActivityAggregateState | null;
  readonly nowEpochSeconds: number;
}) {
  if (input.event === "end") {
    return {
      aps: {
        timestamp: input.nowEpochSeconds,
        event: "end",
        ...(input.state ? { "content-state": contentState(input.state) } : {}),
        "dismissal-date":
          input.nowEpochSeconds +
          (input.state ? DISMISS_AFTER_SECONDS : CONTENTLESS_DISMISS_AFTER_SECONDS),
      },
    };
  }
  if (!input.state) {
    throw new Error("A Live Activity update requires content state.");
  }
  return {
    aps: {
      timestamp: input.nowEpochSeconds,
      event: "update",
      "content-state": contentState(input.state),
      "stale-date": input.nowEpochSeconds + STALE_AFTER_SECONDS,
    },
  };
}

/** Starts what an alert carries for a reply, since alerts name themselves. */
export const ALERT_REPLY_PREFIX = "alert:";

/** What an alert carries for a reply to send back: which alert it answers. */
const alertReplyToken = (subjectId: string) => `${ALERT_REPLY_PREFIX}${subjectId}`;

/**
 * What a reply from an alert answers: its ask, its request, or nothing that waits, as from a Done.
 * Notifications from before alerts named themselves carry the bare id of their ask.
 */
export function alertReplyTarget(token: string): {
  readonly kind: "ask" | "request" | "news";
  readonly id: string;
} {
  if (!token.startsWith(ALERT_REPLY_PREFIX)) return { kind: "ask", id: token };
  const subjectId = token.slice(ALERT_REPLY_PREFIX.length);
  const [, source, id = ""] = /^(?:remind:)?(ask|request):(.+)$/s.exec(subjectId) ?? [];
  return source === "ask" || source === "request"
    ? { kind: source, id }
    : { kind: "news", id: subjectId };
}

/** Whether the digest is that of the alert, or its reminder, about this request (`apnsCollapseId`). */
export const isAlertAbout = (collapseId: string, requestId: string) =>
  [`request:${requestId}`, `remind:request:${requestId}`].some(
    (subjectId) => apnsCollapseId(subjectId) === collapseId,
  );

export function makeNotificationPayload(input: {
  readonly title: string;
  readonly body: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly deepLink: string;
  /** The alert, for a reply from it, and the decision of the ask it is about. */
  readonly subjectId?: string | undefined;
  readonly askText?: string | undefined;
  readonly category?: ApnsNotificationCategory | undefined;
  // Time-sensitive alerts break through Focus. Needs the app's time-sensitive entitlement.
  readonly interruptionLevel?: "time-sensitive" | undefined;
  /** Threads that need the user, shown on the app icon. */
  readonly badge?: number | undefined;
  /** Replaces the thread's last alert without a sound, such as an ask after its run's "Done". */
  readonly silent?: boolean | undefined;
}) {
  return {
    aps: {
      alert: { title: input.title, body: input.body },
      ...(input.silent === true ? {} : { sound: "default" }),
      // Groups a thread's notifications on the lock screen and the watch.
      "thread-id": `${input.environmentId}/${input.threadId}`,
      ...(input.category ? { category: input.category } : {}),
      ...(input.interruptionLevel ? { "interruption-level": input.interruptionLevel } : {}),
      ...(input.badge === undefined ? {} : { badge: input.badge }),
    },
    environmentId: input.environmentId,
    threadId: input.threadId,
    deepLink: input.deepLink,
    // The phone sends `askId` back as it came, whatever the alert is about.
    ...(input.subjectId === undefined ? {} : { askId: alertReplyToken(input.subjectId) }),
    ...(input.askText === undefined ? {} : { askText: input.askText }),
  };
}

/** Sets the app icon's count without an alert. */
export function makeBadgeRequest(badge: number) {
  return {
    pushType: "alert",
    priority: "5",
    // APNs keeps one undelivered push per app for an offline phone; this one never takes the
    // place of a stored alert, which carries the count anyway.
    expiration: 0,
    payload: { aps: { badge } },
  } as const;
}

/**
 * Alerts with the same collapse key replace one another on the phone: all of a thread's, and a
 * retried alert and the copy APNs may already have delivered.
 */
export function apnsCollapseId(collapseKey: string): string {
  // APNs rejects collapse ids over 64 bytes.
  return NodeCrypto.createHash("sha256").update(collapseKey).digest("base64url").slice(0, 32);
}

export function makeApnsHeaders(input: {
  readonly target: ApnsTarget;
  readonly providerToken: string;
  readonly pushType: "alert" | "liveactivity";
  readonly priority: "5" | "10";
  readonly collapseId?: string | undefined;
  /** Epoch seconds until which APNs keeps it for an offline phone; 0 delivers now or never. */
  readonly expiration?: number | undefined;
}): NodeHttp2.OutgoingHttpHeaders {
  return {
    ":method": "POST",
    ":path": `/3/device/${input.target.token}`,
    authorization: `bearer ${input.providerToken}`,
    "apns-priority": input.priority,
    "apns-push-type": input.pushType,
    "apns-topic":
      input.pushType === "liveactivity"
        ? `${input.target.bundleId}.push-type.liveactivity`
        : input.target.bundleId,
    ...(input.collapseId === undefined ? {} : { "apns-collapse-id": input.collapseId }),
    ...(input.expiration === undefined ? {} : { "apns-expiration": String(input.expiration) }),
    "content-type": "application/json",
  };
}

function apnsOrigin(environment: ApnsTarget["environment"]): string {
  return environment === "production"
    ? "https://api.push.apple.com"
    : "https://api.sandbox.push.apple.com";
}

function responseHeader(headers: NodeHttp2.IncomingHttpHeaders, name: string): string | null {
  const value = headers[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return typeof value === "string" ? value : null;
}

const decodeApnsReason = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.optional(Schema.String) })),
);
const isApnsProviderConfigurationError = Schema.is(ApnsProviderConfigurationError);

function parseApnsReason(body: string): string | null {
  if (!body.trim()) return null;
  return decodeApnsReason(body).pipe(
    Option.map((decoded) => decoded.reason ?? body),
    Option.getOrElse(() => body),
  );
}

/** Every APNs request gets this long; then its HTTP/2 session closes, so nothing waits on it. */
export const APNS_REQUEST_DEADLINE = "15 seconds";

/**
 * One request on its own HTTP/2 session. Interrupting it (such as at the deadline) destroys the
 * session, so a stalled request never outlives its caller.
 */
export function sendApnsRequest(input: {
  readonly origin: string;
  readonly headers: NodeHttp2.OutgoingHttpHeaders;
  readonly payload: unknown;
  readonly tokenSuffix: string;
}): Effect.Effect<ApnsDeliveryResult, ApnsProviderDeliveryError> {
  return Effect.tryPromise({
    try: (signal) =>
      new Promise<ApnsDeliveryResult>((resolve, reject) => {
        const client = NodeHttp2.connect(input.origin);
        let settled = false;
        const finish = (action: () => void) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", abort);
          client.close();
          action();
        };
        const abort = () => {
          if (settled) return;
          settled = true;
          client.destroy();
          reject(signal.reason);
        };
        signal.addEventListener("abort", abort, { once: true });
        client.once("error", (cause) => finish(() => reject(cause)));
        const request = client.request(input.headers);
        let responseHeaders: NodeHttp2.IncomingHttpHeaders = {};
        let responseBody = "";
        request.setEncoding("utf8");
        request.on("response", (headers) => {
          responseHeaders = headers;
        });
        request.on("data", (chunk: string) => {
          responseBody += chunk;
        });
        request.once("error", (cause) => finish(() => reject(cause)));
        request.on("end", () => {
          // A stream that ends without an answer is a lost connection, not APNs refusing the token.
          if (responseHeaders[":status"] === undefined) {
            finish(() => reject(new Error("APNs ended the stream without answering")));
            return;
          }
          const status = Number(responseHeaders[":status"]);
          finish(() =>
            resolve({
              ok: status >= 200 && status < 300,
              status,
              reason: parseApnsReason(responseBody),
              apnsId: responseHeader(responseHeaders, "apns-id"),
            }),
          );
        });
        request.end(JSON.stringify(input.payload));
      }),
    catch: (cause) =>
      new ApnsProviderDeliveryError({
        message: "APNs delivery failed before a response was received.",
        tokenSuffix: input.tokenSuffix,
        cause,
      }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: APNS_REQUEST_DEADLINE,
      orElse: () =>
        Effect.fail(
          new ApnsProviderDeliveryError({
            message: `APNs did not answer within ${APNS_REQUEST_DEADLINE}.`,
            tokenSuffix: input.tokenSuffix,
            cause: "deadline",
          }),
        ),
    }),
  );
}

function configuredCredentialSource(
  env: NodeJS.ProcessEnv,
):
  | { readonly kind: "inline"; readonly value: string }
  | { readonly kind: "file"; readonly value: string }
  | null {
  const inline = env.T3CODE_APNS_PRIVATE_KEY?.trim();
  const file = env.T3CODE_APNS_PRIVATE_KEY_FILE?.trim();
  if (inline && file) {
    throw new ApnsProviderConfigurationError({
      message: "Set only one of T3CODE_APNS_PRIVATE_KEY or T3CODE_APNS_PRIVATE_KEY_FILE.",
    });
  }
  if (inline) return { kind: "inline", value: inline };
  if (file) return { kind: "file", value: file };
  return null;
}

export function resolveApnsProviderConfiguration(env: NodeJS.ProcessEnv): {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKeySource:
    | { readonly kind: "inline"; readonly value: string }
    | { readonly kind: "file"; readonly value: string };
} | null {
  const teamId = env.T3CODE_APNS_TEAM_ID?.trim();
  const keyId = env.T3CODE_APNS_KEY_ID?.trim();
  const privateKeySource = configuredCredentialSource(env);
  if (!teamId && !keyId && !privateKeySource) return null;
  if (!teamId || !keyId || !privateKeySource) {
    throw new ApnsProviderConfigurationError({
      message:
        "T3CODE_APNS_TEAM_ID, T3CODE_APNS_KEY_ID, and an APNs private key must be configured together.",
    });
  }
  return { teamId, keyId, privateKeySource };
}

export class ApnsProvider extends Context.Service<
  ApnsProvider,
  {
    readonly configured: boolean;
    readonly sendLiveActivity: (input: {
      readonly target: ApnsTarget;
      readonly event: "update" | "end";
      readonly state: RelayAgentActivityAggregateState | null;
    }) => Effect.Effect<ApnsDeliveryResult, ApnsProviderDeliveryError>;
    readonly sendNotification: (input: {
      readonly target: ApnsTarget;
      readonly title: string;
      readonly body: string;
      readonly environmentId: string;
      readonly threadId: string;
      readonly deepLink: string;
      readonly subjectId?: string | undefined;
      readonly askText?: string | undefined;
      readonly category?: ApnsNotificationCategory | undefined;
      readonly interruptionLevel?: "time-sensitive" | undefined;
      readonly badge?: number | undefined;
      readonly silent?: boolean | undefined;
      /** Epoch seconds after which it no longer arrives, such as when quiet hours start. */
      readonly expiration?: number | undefined;
      readonly collapseId: string;
    }) => Effect.Effect<ApnsDeliveryResult, ApnsProviderDeliveryError>;
    readonly sendBadge: (input: {
      readonly target: ApnsTarget;
      readonly badge: number;
    }) => Effect.Effect<ApnsDeliveryResult, ApnsProviderDeliveryError>;
  }
>()("t3/agentAwareness/ApnsProvider") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const configured = yield* Effect.try({
    try: () => resolveApnsProviderConfiguration(process.env),
    catch: (cause) =>
      isApnsProviderConfigurationError(cause)
        ? cause
        : new ApnsProviderConfigurationError({ message: String(cause) }),
  });
  const credentials = configured
    ? {
        teamId: configured.teamId,
        keyId: configured.keyId,
        privateKey:
          configured.privateKeySource.kind === "inline"
            ? configured.privateKeySource.value
            : yield* fileSystem.readFileString(configured.privateKeySource.value).pipe(
                Effect.mapError(
                  (cause) =>
                    new ApnsProviderConfigurationError({
                      message: `Could not load the APNs private key: ${String(cause)}`,
                    }),
                ),
              ),
      }
    : null;
  let cachedProviderToken: { readonly token: string; readonly createdAtMs: number } | null = null;

  const providerToken = (now: number) => {
    if (!credentials) throw new Error("APNs provider credentials are not configured.");
    if (cachedProviderToken && now - cachedProviderToken.createdAtMs < PROVIDER_TOKEN_TTL_MS) {
      return cachedProviderToken.token;
    }
    const token = makeApnsProviderToken({
      credentials,
      issuedAtUnixSeconds: Math.floor(now / 1_000),
    });
    cachedProviderToken = { token, createdAtMs: now };
    return token;
  };

  const send = Effect.fn("ApnsProvider.send")(function* (
    input: Omit<Parameters<typeof makeApnsHeaders>[0], "providerToken"> & {
      readonly payload: unknown;
    },
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* sendApnsRequest({
      origin: apnsOrigin(input.target.environment),
      headers: makeApnsHeaders({ ...input, providerToken: providerToken(now) }),
      payload: input.payload,
      tokenSuffix: input.target.token.slice(-8),
    });
  });

  return ApnsProvider.of({
    configured: credentials !== null,
    sendLiveActivity: Effect.fn("ApnsProvider.sendLiveActivity")(function* (input) {
      const nowEpochSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      return yield* send({
        target: input.target,
        pushType: "liveactivity",
        priority: input.event === "update" ? "5" : "10",
        payload: makeLiveActivityPayload({
          event: input.event,
          state: input.state,
          nowEpochSeconds,
        }),
      });
    }),
    sendNotification: Effect.fn("ApnsProvider.sendNotification")(function* (input) {
      return yield* send({
        target: input.target,
        pushType: "alert",
        priority: "10",
        collapseId: input.collapseId,
        expiration: input.expiration,
        payload: makeNotificationPayload(input),
      });
    }),
    sendBadge: Effect.fn("ApnsProvider.sendBadge")(function* (input) {
      return yield* send({ target: input.target, ...makeBadgeRequest(input.badge) });
    }),
  });
});

export const layer = Layer.effect(ApnsProvider, make);
