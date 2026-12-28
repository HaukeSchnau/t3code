import {
  type IssueActor,
  type IssueCapabilities,
  type IssueComment,
  type IssueState,
  IssueTrackerKind,
} from "@t3tools/contracts/issue";
import {
  type IssueScopeTarget,
  type IssueTarget,
  type IssueTrackerApi,
  IssueTrackerError,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import { toIsoUtc } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Effect from "effect/Effect";
import { definition } from "../shared/definition.ts";
import * as TangledClient from "./TangledClient.ts";
import type { Issue, TicketState } from "./tangledRecords.ts";
import * as TangledRepositories from "./TangledRepositories.ts";

const { TangledError } = TangledClient;

const KIND = IssueTrackerKind.make(definition.kind);

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: false,
  assignees: false,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: true,
};

const STATES: Record<TicketState, IssueState> = {
  open: { category: "open", name: "Open" },
  completed: { category: "closed", name: "Completed", closeReason: "completed" },
  closed: { category: "closed", name: "Closed" },
};

const reasons = {
  "not-configured": "unauthenticated",
  unauthenticated: "unauthenticated",
  forbidden: "failed",
  "not-found": "not-found",
  "rate-limited": "rate-limited",
  refused: "failed",
  unreachable: "failed",
  "invalid-response": "failed",
  unsupported: "failed",
} satisfies Record<TangledClient.TangledError["reason"], IssueTrackerError["reason"]>;

const newestFirst = (a: string, b: string) => Date.parse(b) - Date.parse(a);

export const make = Effect.gen(function* () {
  const client = yield* TangledClient.TangledClient;
  const repositories = yield* TangledRepositories.TangledRepositories;

  const fail =
    (operation: string) =>
    <A, R>(effect: Effect.Effect<A, TangledClient.TangledError, R>) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new IssueTrackerError({
              tracker: KIND,
              operation,
              reason: reasons[cause.reason],
              detail: cause.detail,
              cause,
            }),
        ),
      );
  const refused = (operation: string, detail: string) =>
    new IssueTrackerError({ tracker: KIND, operation, reason: "failed", detail });

  const actor = (did: string) =>
    repositories
      .handleOf(did)
      .pipe(Effect.map((login): IssueActor => ({ login, name: null, avatarUrl: null })));

  /** A pull request has a number here too, so a write must not reach one by an issue's key. */
  const issueOf = Effect.fn("TangledIssueTracker.issueOf")(function* (input: IssueTarget) {
    const repository = yield* repositories.snapshot(input.scope);
    const issue = repository.issues.get(Number(input.key));
    return issue === undefined
      ? yield* new TangledError({ operation: "issueOf", service: "knot", reason: "not-found" })
      : { repository, issue };
  });

  const urlOf = Effect.fnUntraced(function* (
    repository: TangledRepositories.RepositorySnapshot,
    number: number,
  ) {
    const { web } = yield* client.config;
    const owner = yield* repositories.handleOf(repository.owner);
    return `${web.origin}/${owner}/${repository.name}/issues/${number}`;
  });

  /**
   * `history` costs two requests for each issue. A listing goes without: its issues then count as updated
   * when they were opened or last commented on. Tangled doesn't say when an issue was closed.
   */
  const summary = Effect.fnUntraced(function* (
    repository: TangledRepositories.RepositorySnapshot,
    issue: Issue,
    history?: { readonly author: string | null; readonly changedAt: string },
  ) {
    const key = String(issue.number);
    const [url, authors, discussions, assignees] = yield* Effect.all([
      urlOf(repository, issue.number),
      repositories.authors(repository).pipe(Effect.orElseSucceed(() => new Map<string, string>())),
      repositories
        .discussions(repository)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("could not count comments on Tangled", { error }).pipe(
              Effect.as(new Map<string, { readonly count: number; readonly latestAt: string }>()),
            ),
          ),
        ),
      Effect.forEach(issue.assignees, actor),
    ]);
    const discussion = discussions.get(key);
    const author = history?.author ?? authors.get(key) ?? null;
    const updatedAt = [
      history?.changedAt ?? issue.createdAt,
      ...(discussion ? [discussion.latestAt] : []),
    ].toSorted(newestFirst)[0]!;
    return {
      key,
      displayKey: `#${key}`,
      title: issue.title,
      url,
      author: author === null ? null : yield* actor(author),
      state: STATES[issue.state],
      createdAt: toIsoUtc(issue.createdAt),
      updatedAt: toIsoUtc(updatedAt),
      closedAt: null,
      assignees,
      labels: [],
      commentCount: discussion?.count ?? 0,
    } satisfies TrackerIssueSummary;
  });

  const commentsOf = Effect.fnUntraced(function* (
    repository: TangledRepositories.RepositorySnapshot,
    number: number,
    cursor: string | undefined,
  ) {
    const [url, page] = yield* Effect.all([
      urlOf(repository, number),
      repositories.commentsBefore(repository, number, cursor),
    ]);
    const comments = yield* Effect.forEach(page.items, (comment) =>
      Effect.map(
        comment.author === null ? Effect.succeed(null) : actor(comment.author),
        (author): IssueComment => ({
          id: comment.key,
          author,
          body: comment.body,
          createdAt: toIsoUtc(comment.createdAt),
          url: `${url}#comment-${comment.key}`,
        }),
      ),
    );
    return { comments, nextCursor: page.cursor };
  });

  const findIn = (input: IssueScopeTarget) => repositories.snapshot(input.scope);

  return {
    kind: KIND,
    capabilities: CAPABILITIES,

    getViewer: Effect.fn("TangledIssueTracker.getViewer")(() =>
      client.account.pipe(
        Effect.map(({ handle }) => handle),
        fail("getViewer"),
      ),
    ),

    /** The knot hands over every ticket at once, so filters, order and pages are made here. */
    listIssues: Effect.fn("TangledIssueTracker.listIssues")(function* (input) {
      const start = Number(input.cursor ?? 0);
      if (!Number.isSafeInteger(start) || start < 0) {
        return yield* refused("listIssues", "The cursor was not one Tangled handed out.");
      }
      // T3 doesn't read Tangled's labels yet, so no issue is known to carry one.
      if (input.labels?.length) return { items: [], nextCursor: null };
      const words = (input.query ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
      const { repository, summaries } = yield* findIn(input).pipe(
        Effect.flatMap((repository) =>
          Effect.forEach(
            [...repository.issues.values()].filter(({ number, title, body, state }) => {
              const text = `#${number} ${title}\n${body}`.toLowerCase();
              return (
                (input.state === "all" || STATES[state].category === input.state) &&
                words.every((word) => text.includes(word))
              );
            }),
            (issue) => summary(repository, issue),
            { concurrency: 8 },
          ).pipe(Effect.map((summaries) => ({ repository, summaries }))),
        ),
        fail("listIssues"),
      );
      // A handle ends where no letter, digit, hyphen or further label follows.
      const mention =
        input.involvement === "mentioned"
          ? new RegExp(`@${RegExp.escape(input.viewer)}(?![\\w-]|\\.\\w)`, "iu")
          : null;
      const isMine = ({ key, author, assignees }: TrackerIssueSummary) => {
        switch (input.involvement) {
          case "all":
            return true;
          case "authored":
            return author?.login === input.viewer;
          case "assigned":
            return assignees.some(({ login }) => login === input.viewer);
          case "mentioned":
            return mention!.test(repository.issues.get(Number(key))!.body);
        }
      };
      const date = input.sort === "created" ? "createdAt" : "updatedAt";
      const matching = summaries
        .filter(
          (issue) =>
            isMine(issue) &&
            (input.assignee === undefined ||
              issue.assignees.some(({ login }) => login === input.assignee)),
        )
        .toSorted((a, b) => newestFirst(a[date], b[date]) || Number(b.key) - Number(a.key));
      const end = start + input.limit;
      return {
        items: matching.slice(start, end),
        nextCursor: matching.length > end ? String(end) : null,
      };
    }),

    getIssueSummaries: Effect.fn("TangledIssueTracker.getIssueSummaries")((input) =>
      findIn(input).pipe(
        Effect.flatMap((repository) =>
          Effect.forEach(
            input.keys.flatMap((key) => repository.issues.get(Number(key)) ?? []),
            (issue) => summary(repository, issue),
            { concurrency: 8 },
          ),
        ),
        fail("getIssueSummaries"),
      ),
    ),

    getIssue: Effect.fn("TangledIssueTracker.getIssue")(function* (input) {
      const { repository, issue } = yield* issueOf(input);
      const [known, viewer, conversation] = yield* Effect.all(
        [
          repositories
            .history(repository, issue)
            .pipe(Effect.flatMap((history) => summary(repository, issue, history))),
          client.account,
          commentsOf(repository, issue.number, undefined).pipe(
            Effect.catch((error) =>
              Effect.logWarning("could not read an issue's comments on Tangled", { error }).pipe(
                Effect.as({ comments: [], nextCursor: null, unavailable: true }),
              ),
            ),
          ),
        ],
        { concurrency: 3 },
      );
      const canEdit = repository.canPush || known.author?.login === viewer.handle;
      return {
        ...known,
        body: issue.body,
        viewer: viewer.handle,
        viewerPermissions: {
          setState: canEdit,
          comment: true,
          edit: canEdit,
          labels: false,
          assignees: false,
        },
        states: Object.values(STATES),
        comments: conversation.comments,
        commentsCursor: conversation.nextCursor,
        ...("unavailable" in conversation ? { commentsUnavailable: true } : {}),
        events: [],
        linkedPullRequests: [],
      };
    }, fail("getIssue")),

    getComments: Effect.fn("TangledIssueTracker.getComments")((input) =>
      issueOf(input).pipe(
        Effect.flatMap(({ repository, issue }) =>
          commentsOf(repository, issue.number, input.cursor),
        ),
        fail("getComments"),
      ),
    ),

    create: Effect.fn("TangledIssueTracker.create")(function* (input) {
      const repository = yield* findIn(input);
      const number = yield* repositories.openIssue(repository, input);
      return {
        key: String(number),
        displayKey: `#${number}`,
        url: yield* urlOf(repository, number),
      };
    }, fail("create")),

    comment: Effect.fn("TangledIssueTracker.comment")((input) =>
      issueOf(input).pipe(
        Effect.flatMap(({ repository, issue }) =>
          repositories.comment(repository, issue.number, input.body),
        ),
        fail("comment"),
      ),
    ),

    update: Effect.fn("TangledIssueTracker.update")((input) =>
      issueOf(input).pipe(
        Effect.flatMap(({ repository, issue }) =>
          repositories.edit(repository, issue.number, { title: input.title, body: input.body }),
        ),
        fail("update"),
      ),
    ),

    setState: Effect.fn("TangledIssueTracker.setState")(function* (input) {
      const state = (["open", "completed", "closed"] as const).find(
        (state) => STATES[state].name === input.state,
      );
      if (state === undefined) {
        return yield* refused("setState", `A Tangled issue has no "${input.state}" state.`);
      }
      return yield* issueOf(input).pipe(
        Effect.flatMap(({ repository, issue }) =>
          repositories.edit(repository, issue.number, { state }),
        ),
        fail("setState"),
      );
    }),
  } satisfies IssueTrackerApi;
});
