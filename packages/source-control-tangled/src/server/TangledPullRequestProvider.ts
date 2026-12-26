import type {
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestCheckStatus,
  PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import { parseDiffFileRevisions } from "@t3tools/source-control-core/server/diffFileRevisions";
import {
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderCheck,
  PullRequestProviderError,
  type PullRequestProviderApi,
  type ProviderRepositoryRef,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { dedupeChecks } from "@t3tools/source-control-core/server/pullRequestChecks";
import { toIsoUtc } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Effect from "effect/Effect";
import { definition } from "../shared/definition.ts";
import * as TangledClient from "./TangledClient.ts";
import type { Pipelines, Pull, Workflow } from "./tangledRecords.ts";
import * as TangledRepositories from "./TangledRepositories.ts";

const { TangledError } = TangledClient;

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  viewedFiles: "environment",
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: [],
  search: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
  edit: { changeRequest: true, comment: false },
};

type PullRef = ProviderRepositoryRef & { readonly number: number };

const { unsupported: UNSUPPORTED } = definition;

function checkStatus(status: string): PullRequestCheckStatus {
  switch (status) {
    case "success":
      return "success";
    case "failed":
    case "timeout":
      return "failure";
    case "cancelled":
      return "cancelled";
    case "blocked":
      return "action-required";
    default:
      return "pending";
  }
}

const workflowCheck = (workflow: Workflow): ProviderCheck => ({
  name: (workflow.name ?? workflow.id).replace(/\s+/g, " ").trim(),
  status: checkStatus(workflow.status),
  description: workflow.error?.split("\n")[0] ?? null,
  url: workflow.definition.source.link ?? null,
  ...(workflow.startedAt === undefined ? {} : { startedAt: toIsoUtc(workflow.startedAt) }),
  ...(workflow.finishedAt === undefined ? {} : { completedAt: toIsoUtc(workflow.finishedAt) }),
});

/** A retry is a run of its own, so the newest run of each workflow is the one that counts. */
const pipelineChecks = (
  pipelines: (typeof Pipelines.Type)["pipelines"],
): ReadonlyArray<ProviderCheck> =>
  dedupeChecks(
    pipelines.flatMap(({ createdAt, workflows }) =>
      workflows.map((workflow) => ({
        check: workflowCheck(workflow),
        workflowName: null,
        at: createdAt === undefined ? null : toIsoUtc(createdAt),
      })),
    ),
  );

/**
 * A push joins the pull request only once the CI submits it as a round. Until then the checks are
 * the previous commit's, and this keeps them from passing for the new one.
 */
const UNSUBMITTED_COMMITS: ProviderCheck = {
  name: "New commits",
  status: "pending",
  description:
    "The branch has commits this pull request doesn't have yet. They join it seconds after a push, when the repository's CI adds them.",
  url: null,
};
const UNREADABLE_CHECKS: ProviderCheck = {
  name: "CI",
  status: "pending",
  description: "The repository's CI did not answer, so its checks are unknown.",
  url: null,
  placeholder: true,
};

const reasons = {
  "not-configured": "unauthenticated",
  unauthenticated: "unauthenticated",
  forbidden: "forbidden",
  "not-found": "not-found",
  "rate-limited": "rate-limited",
  refused: "failed",
  unreachable: "failed",
  "invalid-response": "failed",
  unsupported: "failed",
} satisfies Record<TangledClient.TangledError["reason"], PullRequestProviderError["reason"]>;

export const make = Effect.gen(function* () {
  const client = yield* TangledClient.TangledClient;
  const repositories = yield* TangledRepositories.TangledRepositories;

  const fail =
    (operation: string) =>
    <A, R>(effect: Effect.Effect<A, TangledClient.TangledError, R>) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new PullRequestProviderError({
              provider: definition.kind,
              operation,
              reason: reasons[cause.reason],
              detail: cause.detail,
              cause,
            }),
        ),
      );
  const unsupported = (operation: string, detail: string) =>
    Effect.fail(
      new PullRequestProviderError({
        provider: definition.kind,
        operation,
        reason: "failed",
        detail,
      }),
    );

  const actor = Effect.fnUntraced(function* (did: string | null) {
    if (did === null) return null;
    const login = yield* repositories.handleOf(did);
    return { login, name: null, avatarUrl: null } satisfies PullRequestActor;
  });

  const pullOf = Effect.fn("TangledPullRequestProvider.pullOf")(function* (input: PullRef) {
    const repository = yield* repositories.snapshot(input.repository);
    const pull = repository.pulls.get(input.number);
    return pull === undefined
      ? yield* new TangledError({ operation: "pullOf", service: "knot", reason: "not-found" })
      : { repository, pull };
  });

  /** `at` is when the ticket was closed or merged, for a caller that needs the time. */
  const changeRequest = Effect.fnUntraced(function* (
    repository: TangledRepositories.RepositorySnapshot,
    pull: Pull,
    at: string | null = null,
  ) {
    const { web } = yield* client.config;
    const owner = yield* repositories.handleOf(repository.owner);
    const ended = at === null ? null : toIsoUtc(at);
    const source = pull.latest.source;
    return {
      number: pull.number,
      title: pull.title,
      url: `${web.origin}/${owner}/${repository.name}/pulls/${pull.number}`,
      author: yield* actor(pull.author),
      // A round may name no branch. Its commit then says where the changes are.
      headBranch: source?.branch ?? pull.latest.head,
      headRepositoryNameWithOwner:
        source === null || source.repo === repository.did ? `${owner}/${repository.name}` : null,
      baseBranch: pull.targetBranch,
      state: pull.state,
      isDraft: false,
      mergeability: "unknown",
      additions: 0,
      deletions: 0,
      createdAt: toIsoUtc(pull.createdAt),
      updatedAt: [toIsoUtc(pull.createdAt), toIsoUtc(pull.latest.at), ...(ended ? [ended] : [])]
        .toSorted()
        .at(-1)!,
      closedAt: pull.state === "open" ? null : ended,
      mergedAt: pull.state === "merged" ? ended : null,
      reviewRequestLogins: [],
      labels: [],
    } satisfies ProviderChangeRequest;
  });

  const endedAt = (repository: TangledRepositories.RepositorySnapshot, pull: Pull) =>
    pull.state === "open" ? Effect.succeed(null) : repositories.changedAt(repository, pull);

  const summary = Effect.fnUntraced(function* (input: PullRef) {
    const { repository, pull } = yield* pullOf(input);
    const {
      mergeability: _unknown,
      additions: _a,
      deletions: _d,
      ...known
    } = yield* changeRequest(repository, pull, yield* endedAt(repository, pull));
    return { ...known, headSha: pull.latest.head };
  });

  const checksOf = Effect.fn("TangledPullRequestProvider.checksOf")(function* (
    repository: TangledRepositories.RepositorySnapshot,
    pull: Pull,
  ) {
    const source = pull.latest.source;
    const [checks, tip] = yield* Effect.all(
      [
        repositories.pipelines(repository, pull).pipe(
          Effect.map(pipelineChecks),
          Effect.catch((error) =>
            Effect.logWarning("could not read Tangled checks", { error }).pipe(
              Effect.as([UNREADABLE_CHECKS]),
            ),
          ),
        ),
        pull.state === "open" && source?.repo === repository.did
          ? repositories.branchTip(repository, source.branch)
          : Effect.succeed(null),
      ],
      { concurrency: 2 },
    );
    return tip === null || tip === pull.latest.head ? checks : [UNSUBMITTED_COMMITS, ...checks];
  });

  const permissionsOf = Effect.fnUntraced(function* (
    repository: TangledRepositories.RepositorySnapshot,
    pull: Pull,
  ) {
    const { did } = yield* client.account;
    const canEdit = repository.canPush || pull.author === did;
    return {
      actions: canEdit ? CAPABILITIES.actions : [],
      comment: true,
      resolve: false,
      verdicts: [],
      requestReviewers: false,
      labels: false,
      editChangeRequest: canEdit,
    } satisfies PullRequestViewerPermissions;
  });

  /** Whether it merges into its target branch as that is now. */
  const mergeStateOf = Effect.fn("TangledPullRequestProvider.mergeStateOf")(function* (
    repository: TangledRepositories.RepositorySnapshot,
    { state, targetBranch, latest }: Pull,
  ) {
    const target =
      state === "open" ? yield* repositories.branchTip(repository, targetBranch) : null;
    if (target === null) {
      return { target, mergeability: "unknown", baseComparison: "unknown" } as const;
    }
    const mergeability = yield* repositories
      .conflicts(repository, { target, source: latest.head })
      .pipe(
        Effect.map((conflicts) => (conflicts ? "conflicting" : "mergeable")),
        // The index can lag a push by seconds, which is no reason to show nothing at all.
        Effect.orElseSucceed(() => "unknown" as const),
      );
    const baseComparison = target === latest.base ? "up-to-date" : "behind";
    return { target, mergeability, baseComparison } as const;
  });

  const detail = Effect.fn("TangledPullRequestProvider.getChangeRequest")(function* (
    input: PullRef,
  ) {
    const { repository, pull } = yield* pullOf(input);
    const [ended, checks, viewerPermissions, stats, { mergeability, baseComparison }, mergedBy] =
      yield* Effect.all(
        [
          endedAt(repository, pull),
          checksOf(repository, pull),
          permissionsOf(repository, pull),
          repositories
            .stats(repository, pull.latest)
            .pipe(Effect.orElseSucceed(() => ({ additions: 0, deletions: 0, changedFiles: 0 }))),
          mergeStateOf(repository, pull),
          pull.state === "merged" ? actor(pull.lastEditor) : Effect.succeed(null),
        ],
        { concurrency: "unbounded" },
      );
    return {
      ...(yield* changeRequest(repository, pull, ended)),
      ...stats,
      headSha: pull.latest.head,
      body: pull.body,
      mergeability,
      baseComparison,
      mergedBy,
      reviewers: [],
      checks,
      mergeCapabilities: { merge: false, squash: false, rebase: false },
      viewerPermissions,
    } satisfies ProviderChangeRequestDetail;
  });

  /**
   * Without it a watch rereads a pull request that has no checks yet every ten minutes only, and
   * CI here registers its first check seconds after the pull request opens.
   */
  const watchFingerprint = Effect.fn("TangledPullRequestProvider.watchFingerprint")(function* (
    input: PullRef,
  ) {
    const { repository, pull } = yield* pullOf(input);
    const [checks, { target, mergeability }, comments] = yield* Effect.all(
      [
        checksOf(repository, pull),
        mergeStateOf(repository, pull),
        repositories.commentCids(repository, pull.number),
      ],
      { concurrency: "unbounded" },
    );
    return {
      status: [
        pull.cid,
        pull.latest.head,
        target,
        mergeability,
        ...checks.flatMap(Object.values),
        // `workflowCheck` leaves no line break in a field, so two different checks never read the same.
      ].join("\n"),
      remarks: comments.join(" "),
      coversDetail: !checks.some(({ placeholder }) => placeholder),
    };
  });

  return {
    kind: definition.kind,
    capabilities: CAPABILITIES,
    unavailableRequirement: {
      missing:
        "Add your Tangled server's addresses, handle and app password in Settings → Source control & issues.",
    },
    getViewer: Effect.fn("TangledPullRequestProvider.getViewer")(() =>
      client.account.pipe(
        Effect.map(({ handle }) => handle),
        fail("getViewer"),
      ),
    ),
    listChangeRequests: Effect.fn("TangledPullRequestProvider.listChangeRequests")(function* (
      input,
    ) {
      const repository = yield* repositories.snapshot(input.repository);
      const updated = (pull: Pull) =>
        Math.max(Date.parse(pull.createdAt), Date.parse(pull.latest.at));
      const matching = [...repository.pulls.values()]
        .filter(({ state }) => input.state === "all" || state === input.state)
        .toSorted((a, b) => updated(b) - updated(a) || b.number - a.number);
      const start = input.cursor?.delivered ?? 0;
      const page = matching.slice(start, start + input.limit);
      return {
        items: yield* Effect.forEach(page, (pull) => changeRequest(repository, pull), {
          concurrency: 8,
        }),
        truncated: matching.length > start + page.length,
        continues: true,
        cursorAdvance: page.length,
      };
    }, fail("listChangeRequests")),
    getChangeRequestPreview: Effect.fn("TangledPullRequestProvider.getChangeRequestPreview")(
      (input) =>
        pullOf(input).pipe(
          Effect.flatMap(({ repository, pull }) =>
            Effect.flatMap(endedAt(repository, pull), (ended) =>
              changeRequest(repository, pull, ended),
            ),
          ),
          fail("getChangeRequestPreview"),
        ),
    ),
    getChangeRequestSummary: Effect.fn("TangledPullRequestProvider.getChangeRequestSummary")(
      (input) => summary(input).pipe(fail("getChangeRequestSummary")),
    ),
    getChangeRequestChecks: Effect.fn("TangledPullRequestProvider.getChangeRequestChecks")(
      (input) =>
        pullOf(input).pipe(
          Effect.flatMap(({ repository, pull }) =>
            Effect.map(checksOf(repository, pull), (checks) => ({ state: pull.state, checks })),
          ),
          fail("getChangeRequestChecks"),
        ),
    ),
    getChangeRequestWatchFingerprint: Effect.fn(
      "TangledPullRequestProvider.getChangeRequestWatchFingerprint",
    )((input) => watchFingerprint(input).pipe(fail("getChangeRequestWatchFingerprint"))),
    getChangeRequest: Effect.fn("TangledPullRequestProvider.getChangeRequest")((input) =>
      detail(input).pipe(fail("getChangeRequest")),
    ),
    getViewerPermissions: Effect.fn("TangledPullRequestProvider.getViewerPermissions")((input) =>
      pullOf(input).pipe(
        Effect.flatMap(({ repository, pull }) => permissionsOf(repository, pull)),
        fail("getViewerPermissions"),
      ),
    ),
    getChangeRequestActivity: Effect.fn("TangledPullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const { repository, pull } = yield* pullOf(input);
        const { web } = yield* client.config;
        const owner = yield* repositories.handleOf(repository.owner);
        const url = `${web.origin}/${owner}/${repository.name}/pulls/${pull.number}`;
        // The index forgets a private repository's commits once their branch is gone.
        const commitsKnown = repositories.commits(repository, pull.latest).pipe(
          Effect.catchIf(
            (error) => error.reason === "not-found",
            () => Effect.succeed([]),
          ),
        );
        const [comments, commits] = yield* Effect.all(
          [repositories.comments(repository, pull.number), commitsKnown],
          { concurrency: 2 },
        );
        const items = yield* Effect.forEach(
          comments.items,
          (comment) =>
            Effect.map(actor(comment.author), (author) => ({
              id: comment.key,
              kind: "issue-comment" as const,
              author,
              body: comment.body,
              createdAt: toIsoUtc(comment.createdAt),
              editedAt: comment.editedAt === null ? null : toIsoUtc(comment.editedAt),
              url: `${url}#comment-${comment.key}`,
              path: null,
              reviewState: null,
            })),
          { concurrency: 8 },
        );
        return {
          comments: items,
          commentCount: items.length,
          commentsTruncated: comments.truncated,
          reviewThreads: [],
          commits: commits.map((commit) => ({
            oid: commit.oid,
            messageHeadline: commit.message.split("\n")[0] ?? "",
            committedDate: toIsoUtc(commit.committer.when),
            ...(commit.author.name.trim() === ""
              ? {}
              : { authors: [{ login: commit.author.name.trim(), name: null, avatarUrl: null }] }),
            ...(commit.stat === undefined
              ? {}
              : {
                  additions: commit.stat.insertions,
                  deletions: commit.stat.deletions,
                  changedFiles: commit.stat.filesChanged,
                }),
          })),
        };
      },
      fail("getChangeRequestActivity"),
    ),
    getDiff: Effect.fn("TangledPullRequestProvider.getDiff")((input) =>
      pullOf(input).pipe(
        Effect.flatMap(({ repository, pull }) =>
          repositories.patch(
            repository,
            input.commit === undefined
              ? pull.latest
              : { base: `${input.commit}^`, head: input.commit },
          ),
        ),
        Effect.map(({ text, truncated }) => ({ patch: text, truncated, nextCursor: null })),
        fail("getDiff"),
      ),
    ),
    getFileRevisions: Effect.fn("TangledPullRequestProvider.getFileRevisions")(function* (input) {
      const { repository, pull } = yield* pullOf(input);
      const { text, truncated } = yield* repositories.patch(repository, pull.latest);
      const revisions = new Map(parseDiffFileRevisions(text));
      // A file a complete diff leaves out is no longer changed. A cut one can't say.
      if (!truncated) {
        for (const path of input.paths) if (!revisions.has(path)) revisions.set(path, "");
      }
      return { revisions, complete: !truncated };
    }, fail("getFileRevisions")),
    runAction: Effect.fn("TangledPullRequestProvider.runAction")(function* (input) {
      if (input.action !== "close" && input.action !== "reopen") {
        return yield* unsupported("runAction", UNSUPPORTED.merge);
      }
      const state = input.action === "close" ? "closed" : "open";
      return yield* repositories.find(input.repository).pipe(
        Effect.flatMap((repository) => repositories.edit(repository, input.number, { state })),
        Effect.andThen(summary(input)),
        fail("runAction"),
      );
    }),
    updateChangeRequest: Effect.fn("TangledPullRequestProvider.updateChangeRequest")(
      ({ repository, number, title, body }) =>
        repositories.find(repository).pipe(
          Effect.flatMap((found) => repositories.edit(found, number, { title, body })),
          fail("updateChangeRequest"),
        ),
    ),
    comment: Effect.fn("TangledPullRequestProvider.comment")(({ repository, number, body }) =>
      repositories.find(repository).pipe(
        Effect.flatMap((found) => repositories.comment(found, number, body)),
        fail("comment"),
      ),
    ),
    submitReview: Effect.fn("TangledPullRequestProvider.submitReview")(() =>
      unsupported("submitReview", UNSUPPORTED.review),
    ),
    listReviewerCandidates: Effect.fn("TangledPullRequestProvider.listReviewerCandidates")(() =>
      unsupported("listReviewerCandidates", UNSUPPORTED.review),
    ),
    setReviewerRequest: Effect.fn("TangledPullRequestProvider.setReviewerRequest")(() =>
      unsupported("setReviewerRequest", UNSUPPORTED.review),
    ),
    replyToThread: Effect.fn("TangledPullRequestProvider.replyToThread")(() =>
      unsupported("replyToThread", UNSUPPORTED.review),
    ),
    setThreadResolution: Effect.fn("TangledPullRequestProvider.setThreadResolution")(() =>
      unsupported("setThreadResolution", UNSUPPORTED.review),
    ),
    setReaction: Effect.fn("TangledPullRequestProvider.setReaction")(() =>
      unsupported("setReaction", "T3 Code doesn't show reactions on Tangled yet."),
    ),
  } satisfies PullRequestProviderApi;
});
