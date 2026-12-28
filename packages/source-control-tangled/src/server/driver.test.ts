import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
  readonly redirect: RequestRedirect | undefined;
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
    Effect.gen(function* () {
      const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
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
        redirect: Option.getOrUndefined(init)?.redirect,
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
    FileSystem.layerNoop({ readFileString: () => Effect.succeed("Body") }),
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
      git: {
        fetchRemoteTrackingBranch: () => Effect.void,
        execute: () => Effect.succeed(TestSourceControlHost.processOutput(`${BASE}\n`)),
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
const context = {
  provider: {
    kind: driver.kind,
    name: "Tangled",
    baseUrl: "https://knot.example.com",
  },
  remoteName: "origin",
  remoteUrl: "https://knot.example.com/acme.example.com/proj",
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
    for (const { host, method, token, body, redirect } of requests) {
      // Following one would hand the password or the token on.
      expect(redirect).toBe("manual");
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
    "a workflow's name fits on one line and still tells it from the others",
    {
      "org.tangled.ci.queryPipelines": () => ({
        pipelines: [
          {
            trigger: {},
            workflows: [
              { id: "x", name: "build\nlint", status: "failed", definition: { source: {} } },
              { id: "y", name: "\nbuild\ntest", status: "success", definition: { source: {} } },
            ],
          },
        ],
      }),
    },
    [
      { name: "build lint", status: "failure" },
      { name: "build test", status: "success" },
    ],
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
  [
    "a retry that ends the same way",
    "status",
    {
      "org.tangled.ci.queryPipelines": () => ({
        pipelines: [
          {
            createdAt: "2026-01-01T00:00:02Z",
            trigger: { pull: `at://${REPO}/${TICKET}/7` },
            workflows: [
              { id: "calder", status: "success", definition: { source: { link: "https://ci/8" } } },
            ],
          },
        ],
      }),
    },
  ],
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

it.effect("opens a pull request at its merge base, and leaves nothing behind when refused", () => {
  const input = {
    cwd: "/repo",
    context,
    baseRefName: "main",
    headSelector: "feature",
    title: "Add a thing",
    bodyFile: "/body.md",
  };
  const written = { uri: `at://${REPO}/${TICKET}/9`, cid: "new-cid" };
  const accepting = world({
    "com.atproto.repo.createRecord": () => written,
    "org.tangled.review.submitPatch": () => written,
  });
  const refusing = world({
    "com.atproto.repo.createRecord": () => written,
    "org.tangled.review.submitPatch": () => ({ refusal: "InvalidRequest" }),
    "com.atproto.repo.deleteRecord": () => ({}),
  });
  const garbled = world({
    "com.atproto.repo.createRecord": () => written,
    "org.tangled.review.submitPatch": () => "<html>",
  });
  return Effect.gen(function* () {
    yield* accepting.run(({ sourceControl }) => sourceControl.createChangeRequest(input));
    const round = accepting.requests.find(({ method }) => method.endsWith("submitPatch"));
    expect(round?.body.patch).toEqual({
      ticket: "9",
      base: { oid: BASE },
      head: { oid: HEAD },
      sourceRepo: REPO,
      sourceBranch: "feature",
    });
    expect(accepting.requests.some(({ method }) => method.endsWith("deleteRecord"))).toBe(false);

    const failure = yield* Effect.flip(
      refusing.run(({ sourceControl }) => sourceControl.createChangeRequest(input)),
    );
    expect(failure).toMatchObject({ _tag: "SourceControlProviderError" });
    const erased = refusing.requests.find(({ method }) => method.endsWith("deleteRecord"));
    expect(erased?.body).toEqual({
      repo: REPO,
      collection: TICKET,
      rkey: "9",
      swapRecord: "new-cid",
    });

    // The knot may have taken the commits, so the pull request stays and the error names it.
    const unclear = yield* Effect.flip(
      garbled.run(({ sourceControl }) => sourceControl.createChangeRequest(input)),
    );
    expect(unclear.message).toContain("#9");
    expect(garbled.requests.some(({ method }) => method.endsWith("deleteRecord"))).toBe(false);
  });
});

it.effect("closes a pull request without dropping fields T3 doesn't know", () => {
  let overtaken = true;
  const { requests, run } = world({
    "com.atproto.repo.putRecord": () => {
      if (!overtaken) return { uri: `at://${REPO}/${TICKET}/7`, cid: "closed-cid" };
      overtaken = false;
      return { refusal: "InvalidSwap" };
    },
  });
  return Effect.gen(function* () {
    yield* run(({ pullRequests }) => pullRequests!.runAction({ ...pull, action: "close" }));
    const writes = requests.filter(({ method }) => method.endsWith("putRecord"));
    expect(writes).toHaveLength(2);
    expect(writes[1]?.body).toMatchObject({
      swapRecord: "ticket-cid",
      record: { state: "closed", tangledLabels: ["kept"], body: { text: "Why" } },
    });
    expect(writes[1]?.body.record).not.toHaveProperty("x-tngl-editor");

    const again = world();
    yield* again.run(({ pullRequests }) => pullRequests!.runAction({ ...pull, action: "reopen" }));
    expect(again.requests.some(({ method }) => method.endsWith("putRecord"))).toBe(false);
  });
});

const FRIEND = "did:plc:friend";
const issue = { ...pull, scope: pull.repository, key: "3" };
/** A repository with two issues beside its pull request. */
function tracker(overrides: Parameters<typeof world>[0] = {}) {
  const ticket = (number: number, value: object) => ({
    uri: `at://${REPO}/${TICKET}/${number}`,
    cid: `cid-${number}`,
    value: { state: "open", "x-tngl-editor": ME, ...value },
  });
  const tickets = [
    ticket(3, { title: { text: "Crash" }, createdAt: "2026-01-01T00:00:00Z" }),
    ticket(4, {
      title: { text: "Slow list" },
      body: { text: "It takes a minute, says @bob.example.com." },
      state: "completed",
      createdAt: "2026-01-02T00:00:00Z",
    }),
    ticket(7, {
      title: { text: "Add a thing" },
      targetBranch: "main",
      createdAt: "2026-01-03T00:00:00Z",
    }),
  ];
  const written = { uri: `at://${REPO}/${TICKET}/9`, cid: "new-cid" };
  return world({
    "org.tangled.temp.identity.resolveActor": ({ params }) => {
      const asked = params.get("identifier")!;
      const known = { ...handles, [FRIEND]: "friend.example.com" };
      const [did, handle] = Object.entries(known).find((entry) => entry.includes(asked))!;
      return { actor: { did, handle } };
    },
    "com.atproto.repo.listRecords": ({ params }) => ({
      records:
        params.get("collection") === TICKET
          ? tickets
          : params.get("collection") === "org.tangled.feed.comment"
            ? [
                {
                  uri: `at://${REPO}/org.tangled.feed.comment/x`,
                  cid: "comment-cid",
                  value: {
                    subject: { uri: `at://${REPO}/${TICKET}/3` },
                    createdAt: "2026-02-01T00:00:00Z",
                  },
                },
              ]
            : [],
      cursor: null,
    }),
    "com.atproto.repo.getRecord": ({ params }) => {
      const found = tickets.find(({ uri }) => uri.endsWith(`${TICKET}/${params.get("rkey")}`));
      return params.get("collection") === TICKET
        ? found
        : { cid: "x", value: { declaration: { owner: OWNER, name: "Proj" } } };
    },
    // The index hasn't seen the newest issue yet.
    "org.tangled.repo.listIssues": () => ({
      items: [{ uri: `at://${REPO}/${TICKET}/3`, author: FRIEND }],
    }),
    "org.tangled.repo.listRecordVersions": () => ({
      total: 2,
      versions: [
        { createdAt: "2026-01-02T00:00:00Z", editor: FRIEND },
        { createdAt: "2026-01-05T00:00:00Z", editor: ME },
      ],
    }),
    "com.atproto.repo.putRecord": () => written,
    "com.atproto.repo.createRecord": () => written,
    ...overrides,
  });
}

it.effect("lists issues by their last activity, under whoever opened them", () =>
  Effect.gen(function* () {
    const list = (input: object) =>
      tracker().run(({ issues }) =>
        issues!.listIssues({
          ...issue,
          involvement: "all",
          state: "all",
          limit: 10,
          sort: "updated",
          ...input,
        }),
      );
    const all = yield* list({});
    expect(all.nextCursor).toBeNull();
    expect(all.items).toMatchObject([
      {
        key: "3",
        url: "https://tangled.example.com/acme.example.com/Proj/issues/3",
        author: { login: "friend.example.com" },
        state: { category: "open" },
        updatedAt: "2026-02-01T00:00:00.000Z",
        commentCount: 1,
      },
      {
        key: "4",
        author: null,
        state: { category: "closed", closeReason: "completed" },
        commentCount: 0,
      },
    ]);

    const keys = (input: object) =>
      Effect.map(list(input), ({ items }) => items.map(({ key }) => key));
    expect(yield* keys({ sort: "created" })).toEqual(["4", "3"]);
    expect(yield* keys({ state: "open" })).toEqual(["3"]);
    expect(yield* keys({ query: "MINUTE slow" })).toEqual(["4"]);
    expect(yield* keys({ involvement: "authored", viewer: "friend.example.com" })).toEqual(["3"]);
    const mentioning = (viewer: string) => keys({ involvement: "mentioned", viewer });
    expect(yield* mentioning("bob.example.com")).toEqual(["4"]);
    expect(yield* mentioning("bob.example")).toEqual([]);
    const first = yield* list({ limit: 1 });
    expect(yield* keys({ limit: 1, cursor: first.nextCursor })).toEqual(["4"]);
  }),
);

// Closing it again brings back the same record, so nothing but its versions tells the two apart.
it.effect("dates an issue by its last change, also when it was closed before", () => {
  let closed = "2026-01-05T00:00:00Z";
  const { run } = tracker({
    "org.tangled.repo.listRecordVersions": ({ params }) => ({
      total: 501,
      versions: [
        params.get("order") === "asc"
          ? { createdAt: "2026-01-02T00:00:00Z", editor: FRIEND }
          : { createdAt: closed, editor: ME },
      ],
    }),
  });
  return run(({ issues }) =>
    Effect.gen(function* () {
      const read = issues!.getIssue({ ...issue, key: "4" });
      expect(yield* read).toMatchObject({
        author: { login: "friend.example.com" },
        updatedAt: "2026-01-05T00:00:00.000Z",
      });
      closed = "2026-01-09T00:00:00Z";
      expect((yield* read).updatedAt).toBe("2026-01-09T00:00:00.000Z");
    }),
  );
});

it.effect("reads an issue's newest comments first and older ones past a cursor", () => {
  const page = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...comment(`cid-${from - index}`),
      uri: `at://${REPO}/org.tangled.feed.comment/${from - index}`,
    }));
  const { run } = tracker({
    "org.tangled.feed.listComments": ({ params }) =>
      params.get("cursor") === "older"
        ? { items: page(2, 2), cursor: "end" }
        : { items: page(52, 50), cursor: "older" },
  });
  return run(({ issues }) =>
    Effect.gen(function* () {
      const read = yield* issues!.getIssue(issue);
      expect(read.comments.map(({ id }) => id).slice(-2)).toEqual(["51", "52"]);
      expect(read.commentsCursor).toBe("older");
      const older = yield* issues!.getComments({ ...issue, cursor: "older" });
      expect(older.comments.map(({ id }) => id)).toEqual(["1", "2"]);
      expect(older.nextCursor).toBeNull();
    }),
  );
});

it.effect("shows an issue whose comments can't be read or counted", () =>
  Effect.gen(function* () {
    const { requests, run } = tracker({
      "org.tangled.feed.listComments": () => ({ refusal: "InternalServerError" }),
      "com.atproto.repo.listRecords": ({ params }) =>
        params.get("collection") === "org.tangled.feed.comment"
          ? { refusal: "InternalServerError" }
          : {
              records: [
                {
                  uri: `at://${REPO}/${TICKET}/3`,
                  cid: "cid-3",
                  value: {
                    title: { text: "Crash" },
                    state: "open",
                    createdAt: "2026-01-01T00:00:00Z",
                  },
                },
              ].filter(() => params.get("collection") === TICKET),
            },
    });
    const read = yield* run(({ issues }) => issues!.getIssue(issue));
    expect(read).toMatchObject({ title: "Crash", comments: [], commentsUnavailable: true });
    expect(requests.map(({ params }) => params.get("collection"))).toContain(
      "org.tangled.feed.comment",
    );
  }),
);

it.effect("says that an issue or a comment may be there when the answer got lost", () => {
  const { run } = tracker({ "com.atproto.repo.createRecord": () => "<html>" });
  return run(({ issues }) =>
    Effect.gen(function* () {
      const filed = yield* Effect.flip(
        issues!.create!({ ...issue, title: "New", body: "", labels: [], assignees: [] }),
      );
      expect(filed.detail).toContain("the issue may be there already");
      const commented = yield* Effect.flip(issues!.comment!({ ...issue, body: "Hi" }));
      expect(commented.detail).toContain("the comment may be there already");
    }),
  );
});

it.effect("opens an issue as a ticket without a branch, and reopens a completed one", () => {
  const { requests, run } = tracker();
  return Effect.gen(function* () {
    const created = yield* run(({ issues }) =>
      issues!.create!({ ...issue, title: "New", body: "", labels: [], assignees: [] }),
    );
    expect(created.key).toBe("9");
    const record = requests.find(({ method }) => method.endsWith("createRecord"))?.body.record;
    expect(record).toMatchObject({ title: { text: "New" }, state: "open" });
    expect(record).not.toHaveProperty("targetBranch");

    yield* run(({ issues }) => issues!.setState!({ ...issue, key: "4", state: "Open" }));
    const put = requests.find(({ method }) => method.endsWith("putRecord"))?.body;
    expect(put).toMatchObject({ rkey: "4", swapRecord: "cid-4", record: { state: "open" } });
  });
});

it.effect("never reaches a pull request by an issue's key", () => {
  const { requests, run } = tracker();
  return Effect.gen(function* () {
    const wrong = { ...issue, key: "7" };
    for (const failing of [
      run(({ issues }) => Effect.asVoid(issues!.getIssue(wrong))),
      run(({ issues }) => issues!.setState!({ ...wrong, state: "Closed" })),
      run(({ issues }) => issues!.update!({ ...wrong, title: "x" })),
      run(({ issues }) => issues!.comment!({ ...wrong, body: "x" })),
    ]) {
      expect(yield* Effect.flip(failing)).toMatchObject({ reason: "not-found" });
    }
    expect(requests.some(({ method }) => /(?:put|create)Record$/u.test(method))).toBe(false);
  });
});
