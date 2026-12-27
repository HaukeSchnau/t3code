import { AppIconBadge } from "@t3tools/contracts/environment";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PEER_LINK_NEEDS_YOU_ROUTE,
  PEER_LINK_REACHES_DEVICES_HEADER,
  type PeerLinkError,
  PeerLinkNeedsYouThreads,
} from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as LinkThreadHttp from "../peer/linkThreadHttp.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { forkParked } from "../serverActivation.ts";
import { appIconBadgeSetting } from "./appIconBadgeSetting.ts";
import * as LocalAgentAwareness from "./LocalAgentAwareness.ts";

/** How often a server set to `sum` reads the linked environments' threads. */
const LINKED_NEEDS_YOU_POLL_INTERVAL = Duration.seconds(30);
/** What each environment last said, so a restart here keeps the threads of one that sleeps. */
const LAST_READS_SECRET = "needs-you-linked-threads-v1";
const LastRead = Schema.Struct({
  ...PeerLinkNeedsYouThreads.fields,
  appIconBadge: Schema.optional(AppIconBadge),
});
type LastRead = typeof LastRead.Type;
const LastReads = Schema.fromJsonString(Schema.Record(Schema.String, LastRead));
const decodeLastReads = Schema.decodeEffect(LastReads);
const encodeLastReads = Schema.encodeEffect(LastReads);
const decodeThreads = Schema.decodeUnknownEffect(PeerLinkNeedsYouThreads);

/** This server's own threads that need the user, for the link's session of a server that sums them. */
export const route = HttpRouter.add(
  "GET",
  PEER_LINK_NEEDS_YOU_ROUTE,
  Effect.gen(function* () {
    const session = yield* LinkThreadHttp.admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(session)) return session;
    const awareness = yield* LocalAgentAwareness.LocalAgentAwareness;
    const { headers } = yield* HttpServerRequest.HttpServerRequest;
    const threads = yield* awareness.handOver(
      headers[PEER_LINK_REACHES_DEVICES_HEADER]?.split(",") ?? [],
    );
    // Not counted yet after a start: the reader keeps what it had.
    if (threads === null) return LinkThreadHttp.refusal(503, "not_counted");
    return LinkThreadHttp.withLinkExpiry(
      HttpServerResponse.jsonUnsafe(
        {
          threadIds: threads.map((thread) => thread.id),
          threads: threads.map(({ id, title, needs }) => ({ id, title, needs })),
        } satisfies PeerLinkNeedsYouThreads,
        { headers: LinkThreadHttp.NO_STORE },
      ),
      session.linkExpiresAt,
    );
  }),
);

/** The link no longer lets this server read the environment, unlike one that sleeps. */
const accessEnded = (error: PeerLinkError) =>
  error.reason === "expired" || error.reason === "unknown_link";

/**
 * One read of every linked environment's threads, which a server set to `sum` counts with its
 * own, each thread once. An environment that does not answer, such as one that sleeps, keeps
 * what it last said; one whose link ended or that is no longer linked drops out.
 */
export const makePoll = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const awareness = yield* LocalAgentAwareness.LocalAgentAwareness;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const stored = yield* secrets.get(LAST_READS_SECRET).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed({}),
        onSome: (bytes) => decodeLastReads(new TextDecoder().decode(bytes)),
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read the linked environments' last threads", { cause }).pipe(
        Effect.as({}),
      ),
    ),
  );
  const reads = new Map<string, LastRead>(Object.entries(stored));
  const publish = Effect.suspend(() =>
    awareness.setLinkedNeedsYouThreads(
      [...reads].flatMap(([environmentId, entry]) => {
        const known = new Map(entry.threads?.map((thread) => [thread.id, thread]));
        return entry.threadIds.map((id) => ({
          title: "",
          needs: [],
          ...known.get(id),
          id,
          environmentId: EnvironmentId.make(environmentId),
        }));
      }),
    ),
  );
  // Before the first read, which waits on environments that sleep.
  yield* publish;

  // The token goes only to the address that answered as the peer, never to a redirect's target.
  const peerHttpClient = HttpClient.transform(httpClient, (response) =>
    Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

  /** What the environment says now; `ended` once its link no longer reads it. */
  const read = Effect.fn("LinkedNeedsYou.read")(function* (
    environmentId: EnvironmentId,
    reachable: ReadonlyArray<string>,
  ) {
    const resolved = yield* links.resolve(environmentId, { keepAlive: false }).pipe(Effect.result);
    if (resolved._tag === "Failure") {
      return accessEnded(resolved.failure) ? ("ended" as const) : ("unknown" as const);
    }
    const link = resolved.success;
    // A server built before it does not serve its threads.
    if (link.capabilities.appIconBadge === undefined) return "ended" as const;
    const timeout = PeerLinks.probeTimeout(link.url);
    const response = yield* peerHttpClient
      .execute(
        HttpClientRequest.get(`${link.url}${PEER_LINK_NEEDS_YOU_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${link.token}`,
            // A machine that suspends when idle, such as the fleet's tower, counts an open
            // connection as activity; a socket kept alive after each read would hold it awake.
            connection: "close",
            ...(reachable.length === 0
              ? {}
              : { [PEER_LINK_REACHES_DEVICES_HEADER]: reachable.join(",") }),
          }),
        ),
      )
      .pipe(Effect.timeout(timeout));
    // The peer revoked the link's session or turned linking off.
    if (response.status === 401 || response.status === 403) return "ended" as const;
    if (response.status !== 200) return "unknown" as const;
    // A peer renews a link each time it is used, and says when it now ends.
    const renewed = Option.flatMap(
      Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
      DateTime.make,
    );
    if (Option.isSome(renewed)) yield* links.recordExpiry(environmentId, renewed.value);
    const body = yield* response.json.pipe(Effect.timeout(timeout), Effect.flatMap(decodeThreads));
    return { ...body, appIconBadge: link.capabilities.appIconBadge };
  });

  return Effect.gen(function* () {
    const linked = links.disabled === undefined ? yield* links.stored : [];
    const reachable = yield* awareness.reachableDevices;
    const before = new Map(reads);
    const current = new Set<string>(linked.map((link) => link.environmentId));
    for (const environmentId of reads.keys()) {
      if (!current.has(environmentId)) reads.delete(environmentId);
    }
    let resend = false;
    yield* Effect.forEach(
      linked,
      (link) =>
        read(link.environmentId, reachable).pipe(
          Effect.orElseSucceed(() => "unknown" as const),
          Effect.tap((outcome) =>
            Effect.sync(() => {
              if (outcome === "unknown") return;
              if (outcome === "ended") {
                reads.delete(link.environmentId);
                return;
              }
              // It set its own count on the icon until now: this server's count goes out again.
              const last = before.get(link.environmentId)?.appIconBadge;
              if (outcome.appIconBadge === "none" && last !== "none") resend = true;
              reads.set(link.environmentId, outcome);
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    yield* publish;
    if (resend) yield* awareness.resendCount;
    const changed =
      before.size !== reads.size ||
      [...reads].some(([environmentId, entry]) => {
        const previous = before.get(environmentId);
        return (
          previous === undefined ||
          previous.appIconBadge !== entry.appIconBadge ||
          previous.threadIds.join("|") !== entry.threadIds.join("|") ||
          JSON.stringify(previous.threads) !== JSON.stringify(entry.threads)
        );
      });
    if (!changed) return;
    yield* encodeLastReads(Object.fromEntries(reads)).pipe(
      Effect.flatMap((json) => secrets.set(LAST_READS_SECRET, new TextEncoder().encode(json))),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not save the linked environments' last threads", { cause }),
      ),
    );
  }).pipe(Effect.withSpan("LinkedNeedsYou.poll"));
});

/** Reads the linked environments' threads every 30 seconds on a server set to `sum`. */
export const start = Effect.gen(function* () {
  if ((yield* appIconBadgeSetting) !== "sum") return;
  const poll = yield* makePoll;
  yield* forkParked(
    poll.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Reading the linked environments' threads failed", { cause }),
      ),
      Effect.repeat(Schedule.spaced(LINKED_NEEDS_YOU_POLL_INTERVAL)),
    ),
  );
});
