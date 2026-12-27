import { type AppIconBadge } from "@t3tools/contracts/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError, type PeerLink } from "@t3tools/contracts/peerLink";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeMemorySecretStore } from "../auth/ServerSecretStore.testkit.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as ApnsProvider from "./ApnsProvider.ts";
import { makePoll } from "./LinkedNeedsYou.ts";
import * as LocalAgentAwareness from "./LocalAgentAwareness.ts";

const linkTo = (name: string): PeerLink => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  urls: [`https://${name}.test`],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2026-12-31T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
});

const notUsed = () => Effect.die("not used");

/** How a linked environment answers; one that is not listed sleeps. */
type Peer =
  | {
      readonly threadIds: ReadonlyArray<string>;
      readonly threads?: ReadonlyArray<{
        readonly id: string;
        readonly title: string;
        readonly needs: ReadonlyArray<{
          readonly id: string;
          readonly since: number;
          readonly text: string;
        }>;
      }>;
      readonly appIconBadge?: AppIconBadge;
      readonly status?: number;
      readonly renewedUntil?: string;
    }
  | { readonly refused: PeerLinkError["reason"] };

const makePeers = Effect.gen(function* () {
  const linked = yield* Ref.make<ReadonlyArray<string>>(["srv-1", "tower"]);
  const peers = yield* Ref.make<Readonly<Record<string, Peer>>>({});
  const resolveOptions = yield* Ref.make<ReadonlyArray<boolean | undefined>>([]);
  const requests = yield* Ref.make<
    ReadonlyArray<{
      readonly connection: string | undefined;
      readonly redirect: unknown;
      readonly reaches: string | undefined;
    }>
  >([]);
  const renewals = yield* Ref.make<ReadonlyArray<string>>([]);
  const links = PeerLinks.PeerLinks.of({
    stored: Ref.get(linked).pipe(Effect.map((names) => names.map(linkTo))),
    resolve: (environmentId, options) =>
      Effect.gen(function* () {
        yield* Ref.update(resolveOptions, (all) => [...all, options?.keepAlive]);
        const peer = (yield* Ref.get(peers))[environmentId];
        if (peer === undefined) {
          return yield* new PeerLinkError({ reason: "unreachable", message: "It sleeps." });
        }
        if ("refused" in peer) {
          return yield* new PeerLinkError({ reason: peer.refused, message: "Refused." });
        }
        return {
          link: linkTo(environmentId),
          url: `https://${environmentId}.test`,
          token: "link-token",
          capabilities: descriptorOf(environmentId, environmentId, {
            appIconBadge: peer.appIconBadge ?? "none",
          }).capabilities,
          build: "T3 Code test",
        };
      }),
    link: notUsed,
    linkUnlessLinked: notUsed,
    list: notUsed(),
    names: notUsed(),
    get: notUsed,
    unlink: notUsed,
    recordOutcome: notUsed,
    recordExpiry: (environmentId, expiresAt) =>
      Ref.update(renewals, (all) => [...all, `${environmentId} ${DateTime.formatIso(expiresAt)}`]),
  });
  const httpClient = HttpClient.make((request, _url, _signal, fiber) =>
    Effect.gen(function* () {
      yield* Ref.update(requests, (all) => [
        ...all,
        {
          connection: request.headers.connection,
          redirect: Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
          reaches: request.headers["t3-reaches-devices"],
        },
      ]);
      const host = new URL(request.url).hostname.replace(/\.test$/, "");
      const peer = (yield* Ref.get(peers))[host];
      if (peer === undefined || "refused" in peer) return yield* Effect.die("not resolved");
      return HttpClientResponse.fromWeb(
        request,
        Response.json(
          { threadIds: peer.threadIds, threads: peer.threads },
          {
            status: peer.status ?? 200,
            headers:
              peer.renewedUntil === undefined ? {} : { "t3-link-expires-at": peer.renewedUntil },
          },
        ),
      );
    }),
  );
  return { linked, peers, resolveOptions, requests, renewals, links, httpClient };
});

const apns: ApnsProvider.ApnsProvider["Service"] = {
  configured: true,
  sendLiveActivity: () => Effect.die("not used"),
  sendBadge: () => Effect.die("not used"),
  sendNotification: () => Effect.die("not used"),
};

/** A server set to sum, whose own thread is `own`. */
const sumServer = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
  LocalAgentAwareness.make.pipe(
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ApnsProvider.ApnsProvider, apns),
    Effect.provide(
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_APP_ICON_BADGE: "sum" } })),
    ),
    Effect.tap((awareness) =>
      awareness.setNeedsYouThreads([{ id: ThreadId.make("own"), title: "Own", needs: [] }]),
    ),
  );

const pollWith = (
  peers: Effect.Success<typeof makePeers>,
  awareness: LocalAgentAwareness.LocalAgentAwareness["Service"],
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) =>
  makePoll.pipe(
    Effect.provideService(PeerLinks.PeerLinks, peers.links),
    Effect.provideService(HttpClient.HttpClient, peers.httpClient),
    Effect.provideService(LocalAgentAwareness.LocalAgentAwareness, awareness),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
  );

const appIconCount = (awareness: LocalAgentAwareness.LocalAgentAwareness["Service"]) =>
  awareness.getSnapshot.pipe(Effect.map((snapshot) => snapshot.aggregate?.attentionCount));

describe("LinkedNeedsYou", () => {
  it.effect("counts each thread once and keeps what a sleeping environment last said", () =>
    Effect.gen(function* () {
      const peers = yield* makePeers;
      const secrets = makeMemorySecretStore();
      const awareness = yield* sumServer(secrets);
      const poll = yield* pollWith(peers, awareness, secrets);

      yield* Ref.set(peers.peers, {
        "srv-1": {
          threadIds: ["a"],
          threads: [
            { id: "a", title: "Fix login", needs: [{ id: "ask:a", since: 1, text: "Which?" }] },
          ],
        },
        tower: { threadIds: ["b", "c"] },
      });
      yield* poll;
      expect(yield* appIconCount(awareness)).toBe(4);

      // c moved from tower to srv-1, and tower went to sleep still listing it.
      yield* Ref.set(peers.peers, { "srv-1": { threadIds: ["a", "c"] } });
      yield* poll;
      expect(yield* appIconCount(awareness)).toBe(4);

      // An environment that is no longer linked drops out.
      yield* Ref.set(peers.linked, ["srv-1"]);
      yield* poll;
      expect(yield* appIconCount(awareness)).toBe(3);
    }),
  );

  it.effect("a restart counts what each environment last said before any answers", () =>
    Effect.gen(function* () {
      const peers = yield* makePeers;
      const secrets = makeMemorySecretStore();
      yield* Ref.set(peers.peers, { "srv-1": { threadIds: ["a"] }, tower: { threadIds: ["b"] } });
      yield* Effect.flatten(pollWith(peers, yield* sumServer(secrets), secrets));

      // The restart builds its poll; no environment answers its reads.
      const restarted = yield* sumServer(secrets);
      yield* pollWith(
        { ...peers, links: { ...peers.links, resolve: () => Effect.never } },
        restarted,
        secrets,
      ).pipe(Effect.asVoid);
      expect(yield* appIconCount(restarted)).toBe(3);
    }),
  );

  it.effect("records the renewal a read brings, and drops an environment whose link ended", () =>
    Effect.gen(function* () {
      const peers = yield* makePeers;
      const secrets = makeMemorySecretStore();
      const awareness = yield* sumServer(secrets);
      const poll = yield* pollWith(peers, awareness, secrets);
      yield* Ref.set(peers.linked, ["srv-1", "tower", "dev"]);
      yield* Ref.set(peers.peers, {
        "srv-1": { threadIds: ["a"], renewedUntil: "2027-01-31T00:00:00.000Z" },
        tower: { threadIds: ["b"] },
        dev: { threadIds: ["c"] },
      });
      yield* poll;
      expect(yield* appIconCount(awareness)).toBe(4);
      expect(yield* Ref.get(peers.renewals)).toEqual(["srv-1 2027-01-31T00:00:00.000Z"]);

      // srv-1 revoked the link's session and tower's link expired here; dev is still starting.
      yield* Ref.set(peers.peers, {
        "srv-1": { threadIds: [], status: 401 },
        tower: { refused: "expired" },
        dev: { threadIds: [], status: 503 },
      });
      yield* poll;
      expect(yield* appIconCount(awareness)).toBe(2);
    }),
  );

  it.effect("never holds a sleeping machine awake or follows a redirect with the token", () =>
    Effect.gen(function* () {
      const peers = yield* makePeers;
      const secrets = makeMemorySecretStore();
      const awareness = yield* sumServer(secrets);
      const poll = yield* pollWith(peers, awareness, secrets);
      yield* Ref.set(peers.peers, { "srv-1": { threadIds: ["a"] } });
      yield* poll;
      expect(yield* Ref.get(peers.resolveOptions)).toEqual([false, false]);
      const read = { connection: "close", redirect: "manual" };
      expect(yield* Ref.get(peers.requests)).toEqual([{ ...read, reaches: undefined }]);

      // It names the phones it can push to, and no other: the environment tells those itself.
      const phone = (deviceId: string, pushToken?: string) =>
        awareness.registerDevice({
          deviceId,
          label: "iPhone",
          platform: "ios",
          iosMajorVersion: 27,
          bundleId: "app",
          apsEnvironment: "sandbox",
          ...(pushToken === undefined ? {} : { pushToken }),
          preferences: {
            liveActivitiesEnabled: false,
            notificationsEnabled: true,
            notifyOnApproval: true,
            notifyOnInput: true,
            notifyOnCompletion: true,
            notifyOnFailure: true,
          },
        });
      yield* phone("reached", "token");
      yield* phone("no-token");
      yield* poll;
      expect((yield* Ref.get(peers.requests)).at(-1)).toEqual({ ...read, reaches: "reached" });
    }),
  );

  it.effect("sends the count again once a linked environment stops setting its own", () =>
    Effect.gen(function* () {
      const peers = yield* makePeers;
      const secrets = makeMemorySecretStore();
      const resends = yield* Ref.make(0);
      const awareness = yield* sumServer(secrets);
      const poll = yield* pollWith(
        peers,
        { ...awareness, resendCount: Ref.update(resends, (count) => count + 1) },
        secrets,
      );
      yield* Ref.set(peers.peers, { "srv-1": { threadIds: ["a"], appIconBadge: "own" } });
      yield* poll;
      expect(yield* Ref.get(resends)).toBe(0);

      yield* Ref.set(peers.peers, { "srv-1": { threadIds: ["a"], appIconBadge: "none" } });
      yield* poll;
      yield* poll;
      expect(yield* Ref.get(resends)).toBe(1);
    }),
  );
});
