import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

import { driver } from "./driver.ts";

const REPO = "did:plc:repo";
const OWNER = "did:plc:owner";
const ME = "did:plc:me";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const PUSHED = "c".repeat(40);
const TICKET = "org.tangled.track.ticket";
const SECRETS = ["app-password", "session-jwt"];

const handles: Record<string, string> = {
  [OWNER]: "acme.example.com",
  [ME]: "me.example.com",
};

interface Request {
  readonly host: string;
  readonly method: string;
  readonly token: string | undefined;
  readonly params: URLSearchParams;
  readonly body: any;
}

const comment = (cid: string) => ({
  uri: `at://${REPO}/org.tangled.feed.comment/x`,
  cid,
  body: { text: "Hi" },
  createdAt: "2026-01-01T00:00:03Z",
  editor: OWNER,
});

/** Answers for the four servers. A string is refused with that error name. */
function world(overrides: Record<string, (request: Request) => unknown> = {}) {
  const requests: Array<Request> = [];
  const ticket = {
    $type: TICKET,
    title: { text: "Add a thing" },
    body: { text: "Why" },
    state: "open",
    targetBranch: "main",
    createdAt: "2026-01-01T00:00:00Z",
    tangledLabels: ["kept"],
    "x-tngl-editor": ME,
  };
  const manifest = {
    declaration: { owner: OWNER, name: "Proj" },
    spindle: "did:web:ci.example.com",
    visibility: "private",
  };
  const answers: Record<string, (request: Request) => unknown> = {
    "com.atproto.server.createSession": () => ({
      accessJwt: "session-jwt",
      did: ME,
      handle: "me.example.com",
    }),
    "com.atproto.server.getServiceAuth": ({ params }) => ({
      token: `${params.get("aud")} ${params.get("lxm")}`,
    }),
    "org.tangled.temp.identity.resolveActor": ({ params }) => {
      const asked = params.get("identifier")!;
      const [did, handle] = Object.entries(handles).find((entry) => entry.includes(asked))!;
      return { actor: { did, handle } };
    },
    "org.tangled.repo.getRepoByName": () => ({
      uri: `at://${REPO}/org.tangled.repo.manifest/self`,
      knot: "knot.example.com",
      value: manifest,
    }),
    "org.tangled.space.refreshLease": () => ({ leases: [] }),
    "com.atproto.sync.getLatestCommit": () => ({ rev: `rev-${requests.length}` }),
    "com.atproto.repo.getRecord": ({ params }) =>
      params.get("collection") === TICKET
        ? { cid: "ticket-cid", value: ticket }
        : params.get("collection") === "org.tangled.repo.manifest"
          ? { cid: "manifest-cid", value: manifest }
          : { cid: "collaborator-cid", value: {} },
    "com.atproto.repo.listRecords": ({ params }) => ({
      records:
        params.get("collection") === TICKET
          ? [
              { uri: `at://${REPO}/${TICKET}/7`, cid: "ticket-cid", value: ticket },
              // Anyone can write a ticket, so one that makes no sense must not hide the others.
              { uri: `at://${REPO}/${TICKET}/8`, cid: "broken-cid", value: { title: 1 } },
            ]
          : [
              {
                uri: `at://${REPO}/org.tangled.review.patch/x`,
                cid: "patch-cid",
                value: {
                  ticket: "7",
                  base: { oid: BASE },
                  head: { oid: HEAD },
                  source: { repo: REPO, branch: "feature" },
                  createdAt: "2026-01-01T00:00:01Z",
                  "x-tngl-editor": ME,
                },
              },
            ],
      cursor: null,
    }),
    "org.tangled.git.getBranch": ({ params }) => ({
      hash: params.get("name") === "feature" ? HEAD : BASE,
    }),
    "org.tangled.temp.git.mergeCheck": () => ({ isConflicted: false }),
    "org.tangled.temp.git.formatPatch": () =>
      "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-+++ old\n+--- new\n+more\n",
    "org.tangled.feed.listComments": () => ({ items: [comment("first")] }),
    "org.tangled.repo.mintToken": () => ({ token: "knot-minted" }),
    "org.tangled.ci.queryPipelines": () => ({
      total: 1,
      pipelines: [
        {
          createdAt: "2026-01-01T00:00:02Z",
          trigger: { pull: `at://${REPO}/${TICKET}/7` },
          workflows: [
            { id: "calder", status: "success", definition: { source: { link: "https://ci/7" } } },
          ],
        },
      ],
    }),
    ...overrides,
  };
  const http = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const method = url.pathname.replace("/xrpc/", "");
      const asked: Request = {
        host: url.host,
        method,
        token: request.headers.authorization?.replace("Bearer ", ""),
        params: url.searchParams,
        body:
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined,
      };
      requests.push(asked);
      const answer = answers[method]?.(asked) ?? { refusal: "MethodNotImplemented" };
      const refused = typeof answer === "object" && answer !== null && "refusal" in answer;
      return HttpClientResponse.fromWeb(
        request,
        refused
          ? Response.json({ error: answer.refusal }, { status: 400 })
          : typeof answer === "string"
            ? new Response(answer)
            : Response.json(answer),
      );
    }),
  );
  const layer = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, http),
    SourceControlRateLimit.layer,
    FileSystem.layerNoop({}),
    TestSourceControlHost.layer({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sourceControlHosts: {
          tangled: {
            webUrl: "https://tangled.example.com",
            knotUrl: "https://knot.example.com",
            indexUrl: "https://index.example.com",
            pdsUrl: "https://pds.example.com",
            handle: "me.example.com",
            appPassword: "app-password",
          },
        },
      },
    }),
  );
  const run = <A, E>(use: (instance: SourceControlDriverInstance) => Effect.Effect<A, E>) =>
    Effect.scoped(Effect.flatMap(driver.make, use)).pipe(Effect.provide(layer as Layer.Layer<any>));
  return { requests, run };
}

const pull = {
  cwd: "/repo",
  host: "tangled.example.com",
  repository: "acme.example.com/proj",
  number: 7,
};

it.effect("gives the app password to the PDS alone, and each server a token for one method", () => {
  const { requests, run } = world();
  return Effect.gen(function* () {
    const detail = yield* run(({ pullRequests }) => pullRequests!.getChangeRequest(pull));
    expect(detail).toMatchObject({
      number: 7,
      url: "https://tangled.example.com/acme.example.com/Proj/pulls/7",
      author: { login: "me.example.com" },
      headBranch: "feature",
      headSha: HEAD,
      mergeability: "mergeable",
      baseComparison: "up-to-date",
      additions: 2,
      deletions: 1,
      changedFiles: 1,
      checks: [{ name: "calder", status: "success", url: "https://ci/7" }],
    });
    for (const { host, method, token, body } of requests) {
      const sent = JSON.stringify([token, body]);
      if (host === "pds.example.com") continue;
      expect(SECRETS.filter((secret) => sent.includes(secret))).toEqual([]);
      if (host === "knot.example.com") expect(token).toBe(`${REPO} ${method}`);
      if (host === "ci.example.com") expect(token).toBe("knot-minted");
    }
    expect(new Set(requests.map(({ host }) => host))).toEqual(
      new Set(["pds.example.com", "index.example.com", "knot.example.com", "ci.example.com"]),
    );
  });
});

it.effect.each([
  [
    "a pushed commit waits for its round",
    { "org.tangled.git.getBranch": () => ({ hash: PUSHED }) },
    [
      { name: "New commits", status: "pending" },
      { name: "calder", status: "success" },
    ],
  ],
  [
    "a silent CI is unknown rather than without checks",
    { "org.tangled.ci.queryPipelines": () => ({ refusal: "InternalServerError" }) },
    [{ name: "CI", status: "pending", placeholder: true }],
  ],
  [
    "a repository its CI doesn't know has no checks",
    { "org.tangled.ci.queryPipelines": () => ({ refusal: "RepoNotFound" }) },
    [],
  ],
] as const)("%s", ([, overrides, expected]) =>
  Effect.gen(function* () {
    const read = yield* world(overrides).run(({ pullRequests }) =>
      pullRequests!.getChangeRequestChecks!(pull),
    );
    expect(read.checks).toMatchObject(expected);
    expect(read.checks).toHaveLength(expected.length);
  }),
);

// A watch rereads a pull request only when this moves, so a change it misses wakes nobody.
it.effect.each([
  ["a first check", "status", { "org.tangled.ci.queryPipelines": () => ({ pipelines: [] }) }],
  ["a push", "status", { "org.tangled.git.getBranch": () => ({ hash: PUSHED }) }],
  ["a conflict", "status", { "org.tangled.temp.git.mergeCheck": () => ({ isConflicted: true }) }],
  [
    "an edited comment",
    "remarks",
    { "org.tangled.feed.listComments": () => ({ items: [comment("second")] }) },
  ],
] as const)("moves the watch fingerprint for %s", ([, part, overrides]) =>
  Effect.gen(function* () {
    const read = (changes: Parameters<typeof world>[0]) =>
      world(changes).run(({ pullRequests }) =>
        pullRequests!.getChangeRequestWatchFingerprint!(pull),
      );
    const before = yield* read({});
    const after = yield* read(overrides);
    expect(after?.[part]).not.toBe(before?.[part]);
    const other = part === "status" ? "remarks" : "status";
    expect(after?.[other]).toBe(before?.[other]);
  }),
);

it.effect("finds a private repository whose index lease ran out through its knot", () => {
  const { requests, run } = world({
    "org.tangled.repo.getRepoByName": () => ({ refusal: "RecordNotFound" }),
    "org.tangled.space.listSpaces": () => ({ spaces: [{ uri: REPO }] }),
  });
  return Effect.gen(function* () {
    const summary = yield* run(({ pullRequests }) => pullRequests!.getChangeRequestSummary!(pull));
    expect(summary.title).toBe("Add a thing");
    expect(requests.map(({ method }) => method)).toContain("org.tangled.space.refreshLease");
  });
});
