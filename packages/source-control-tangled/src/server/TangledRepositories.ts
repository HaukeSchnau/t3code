import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as TangledClient from "./TangledClient.ts";
import {
  accountOf,
  Actor,
  assemblePull,
  Branch,
  COLLECTIONS,
  CommentPage,
  CommitPage,
  keyOf,
  LatestCommit,
  Manifest,
  MergeCheck,
  Patch,
  patchStats,
  Pipelines,
  PULL_REQUEST_TRIGGER,
  type Pull,
  PullTicket,
  RecordPage,
  RecordVersions,
  RepositoryView,
  Spaces,
  StoredRecord,
  ticketUri,
  Written,
} from "./tangledRecords.ts";

const { TangledError } = TangledClient;
type TangledError = TangledClient.TangledError;
type TangledRepository = TangledClient.TangledRepository;

/** A repository's own words about itself and its pull requests, as of one revision. */
export interface RepositorySnapshot extends TangledRepository {
  readonly owner: string;
  readonly name: string;
  /** The DID of its CI, if it chose one. */
  readonly spindle: string | null;
  readonly isPrivate: boolean;
  /** Whether the signed-in account may push, and so close and edit any pull request. */
  readonly canPush: boolean;
  readonly pulls: ReadonlyMap<number, Pull>;
}

interface TangledComment {
  readonly key: string;
  readonly body: string;
  readonly author: string | null;
  readonly createdAt: string;
  readonly editedAt: string | null;
}

const PAGE_SIZE = 100;
const COMMENT_LIMIT = 500;

const isMissing = (error: TangledError) => error.reason === "not-found";
const lasting = (duration: "1 hour" | "Infinity") => (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? duration : 0;

/**
 * Repositories, pull requests and comments. The knot is read for everything it can answer: it has
 * a write at once, and shows a private repository without a lease. The index finds repositories by
 * name and compares commits, which no knot does.
 */
export class TangledRepositories extends Context.Service<
  TangledRepositories,
  {
    /** `path` is `owner/name`, with a handle or DID as the owner, or a repository's own DID. */
    readonly find: (path: string) => Effect.Effect<TangledRepository, TangledError>;
    readonly snapshot: (path: string) => Effect.Effect<RepositorySnapshot, TangledError>;
    readonly handleOf: (did: string) => Effect.Effect<string>;
    /** When the pull request's ticket got its current state, title or body. */
    readonly changedAt: (
      repository: TangledRepository,
      pull: Pull,
    ) => Effect.Effect<string, TangledError>;
    readonly branchTip: (
      repository: TangledRepository,
      branch: string,
    ) => Effect.Effect<string | null, TangledError>;
    readonly comments: (
      repository: TangledRepository,
      number: number,
    ) => Effect.Effect<
      { readonly items: ReadonlyArray<TangledComment>; readonly truncated: boolean },
      TangledError
    >;
    /** Which version of which comments there are: it changes when one is written, edited or deleted. */
    readonly commentCids: (
      repository: TangledRepository,
      number: number,
    ) => Effect.Effect<ReadonlyArray<string>, TangledError>;
    readonly commits: (
      repository: TangledRepository,
      range: { readonly base: string; readonly head: string },
    ) => Effect.Effect<(typeof CommitPage.Type)["commits"], TangledError>;
    readonly patch: (
      repository: TangledRepository,
      range: { readonly base: string; readonly head: string },
    ) => Effect.Effect<{ readonly text: string; readonly truncated: boolean }, TangledError>;
    readonly stats: (
      repository: TangledRepository,
      range: { readonly base: string; readonly head: string },
    ) => Effect.Effect<ReturnType<typeof patchStats>, TangledError>;
    readonly conflicts: (
      repository: TangledRepository,
      input: { readonly target: string; readonly source: string },
    ) => Effect.Effect<boolean, TangledError>;
    /** The CI runs of the pull request's latest round. */
    readonly pipelines: (
      repository: RepositorySnapshot,
      pull: Pull,
    ) => Effect.Effect<(typeof Pipelines.Type)["pipelines"], TangledError>;
    readonly open: (
      repository: TangledRepository,
      input: {
        readonly title: string;
        readonly body: string;
        readonly target: string;
        readonly branch: string;
        readonly base: string;
        readonly head: string;
      },
    ) => Effect.Effect<number, TangledError>;
    readonly edit: (
      repository: TangledRepository,
      number: number,
      changes: {
        readonly title?: string | undefined;
        readonly body?: string | undefined;
        readonly state?: "open" | "closed";
      },
    ) => Effect.Effect<void, TangledError>;
    readonly comment: (
      repository: TangledRepository,
      number: number,
      body: string,
    ) => Effect.Effect<void, TangledError>;
  }
>()("@t3tools/source-control-tangled/server/TangledRepositories") {}

const markdown = (text: string) => ({ $type: "org.tangled.markup.markdown", text });
const inline = (text: string) => ({ $type: "org.tangled.markup.markdown#inline", text });
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

class RepositoryPath extends Data.Class<{
  /** Whose view of which index, since both decide what a path names. */
  readonly viewer: string;
  readonly index: string;
  readonly path: string;
}> {}

class Revision extends Data.Class<{
  readonly did: string;
  readonly knot: string;
  readonly rev: string;
  readonly account: string;
}> {}

class RecordVersion extends Data.Class<{
  readonly did: string;
  readonly knot: string;
  readonly uri: string;
  readonly cid: string;
}> {}

class CommitRange extends Data.Class<{
  readonly did: string;
  readonly base: string;
  readonly head: string;
}> {}

const make = Effect.gen(function* () {
  const client = yield* TangledClient.TangledClient;

  const actors = yield* Cache.makeWith(
    (identifier: string) =>
      client
        .readIndex("org.tangled.temp.identity.resolveActor", { identifier }, Actor)
        .pipe(Effect.map(({ actor }) => actor)),
    { capacity: 1024, timeToLive: lasting("1 hour") },
  );

  const recordAt = <A>(
    repository: TangledRepository,
    collection: string,
    rkey: string,
    schema: Schema.Decoder<A>,
  ) =>
    client
      .read(
        repository,
        "com.atproto.repo.getRecord",
        { repo: repository.did, collection, rkey },
        Schema.Struct({ value: schema }),
      )
      .pipe(Effect.map(({ value }) => value));

  /**
   * The index reads a private repository, for its comments and diffs, through a lease of a few days
   * that its knot grants. Looking the repository up renews it.
   */
  const renewLease = (repository: TangledRepository) =>
    client
      .write(repository, "org.tangled.space.refreshLease", {}, Schema.Unknown)
      .pipe(
        Effect.catch((error) => Effect.logWarning("could not renew a Tangled lease", { error })),
      );

  /** A private repository whose lease ran out is unknown to the index, but not to its knot. */
  const findPrivate = Effect.fn("TangledRepositories.findPrivate")(function* (
    matches: (did: string, manifest: typeof Manifest.Type) => boolean,
  ) {
    const { knot } = yield* client.config;
    let cursor: string | undefined;
    do {
      const page = yield* client.readKnot(
        "org.tangled.space.listSpaces",
        { limit: 1000, ...(cursor === undefined ? {} : { cursor }) },
        Spaces,
      );
      const manifests = yield* Effect.forEach(
        page.spaces,
        ({ uri: did }) => {
          const repository = { did, knot };
          return recordAt(repository, COLLECTIONS.manifest, "self", Manifest).pipe(
            Effect.map((manifest) => (matches(did, manifest) ? repository : null)),
            Effect.orElseSucceed(() => null),
          );
        },
        { concurrency: 4 },
      );
      const found = manifests.find((repository) => repository !== null);
      if (found) return found;
      cursor = page.cursor ?? undefined;
    } while (cursor !== undefined);
    return yield* new TangledError({
      operation: "org.tangled.space.listSpaces",
      service: "knot",
      reason: "not-found",
    });
  });

  const lookUp = Effect.fn("TangledRepositories.lookUp")(function* (path: string) {
    const [owner = "", name, ...rest] = path.split("/");
    if (rest.length > 0 || (name === undefined && !owner.startsWith("did:"))) {
      return yield* new TangledError({
        operation: "find",
        service: "index",
        reason: "not-found",
        explanation: "Name a Tangled repository as owner/repo.",
      });
    }
    const ownerDid =
      name === undefined || owner.startsWith("did:")
        ? owner
        : (yield* Cache.get(actors, owner)).did;
    const view = yield* (
      name === undefined
        ? client.readIndex(
            "org.tangled.repo.getRepoByRepoDid",
            { repoDid: ownerDid },
            RepositoryView,
          )
        : client.readIndex(
            "org.tangled.repo.getRepoByName",
            { owner: ownerDid, name },
            RepositoryView,
          )
    ).pipe(
      Effect.asSome,
      Effect.catchIf(isMissing, () => Effect.succeedNone),
    );
    if (Option.isNone(view)) {
      const found = yield* findPrivate((did, { declaration }) =>
        name === undefined
          ? did === ownerDid
          : declaration.owner === ownerDid && declaration.name.toLowerCase() === name.toLowerCase(),
      );
      yield* renewLease(found);
      return found;
    }
    const { uri, knot, value } = view.value;
    const repository = { did: accountOf(uri), knot: `https://${knot}` };
    if (isPrivate(value)) yield* renewLease(repository);
    return repository;
  });
  const repositories = yield* Cache.makeWith(({ path }: RepositoryPath) => lookUp(path), {
    capacity: 512,
    timeToLive: lasting("1 hour"),
  });
  const find = Effect.fn("TangledRepositories.find")(function* (path: string) {
    const { index, handle } = yield* client.config;
    return yield* Cache.get(
      repositories,
      new RepositoryPath({
        viewer: handle,
        index,
        path: path.replace(/\.git$/u, "").toLowerCase(),
      }),
    );
  });

  /** Anyone may write a ticket, so one T3 can't read is left out rather than failing the rest. */
  const records = Effect.fn("TangledRepositories.records")(function* <A>(
    repository: TangledRepository,
    collection: string,
    schema: Schema.Decoder<A>,
  ) {
    const decode = Schema.decodeUnknownOption(schema);
    const all: Array<{ readonly uri: string; readonly cid: string; readonly value: A }> = [];
    let cursor: string | undefined;
    do {
      const page = yield* client.read(
        repository,
        "com.atproto.repo.listRecords",
        {
          repo: repository.did,
          collection,
          limit: PAGE_SIZE,
          ...(cursor === undefined ? {} : { cursor }),
        },
        RecordPage,
      );
      for (const { uri, cid, value } of page.records) {
        const decoded = decode(value);
        if (Option.isSome(decoded)) all.push({ uri, cid, value: decoded.value });
      }
      cursor = page.records.length === 0 ? undefined : (page.cursor ?? undefined);
    } while (cursor !== undefined);
    return all;
  });

  const load = Effect.fn("TangledRepositories.load")(function* (
    repository: TangledRepository,
    account: string,
  ) {
    const isCollaborator = recordAt(
      repository,
      COLLECTIONS.collaborator,
      account,
      Schema.Unknown,
    ).pipe(
      Effect.as(true),
      Effect.catchIf(isMissing, () => Effect.succeed(false)),
    );
    const [manifest, collaborates, tickets, patches] = yield* Effect.all(
      [
        recordAt(repository, COLLECTIONS.manifest, "self", Manifest),
        isCollaborator,
        records(repository, COLLECTIONS.ticket, PullTicket),
        records(repository, COLLECTIONS.patch, Patch),
      ],
      { concurrency: "unbounded" },
    );
    const rounds = Map.groupBy(patches, ({ value }) => value.ticket);
    return {
      ...repository,
      owner: manifest.declaration.owner,
      name: manifest.declaration.name,
      spindle: manifest.spindle ?? null,
      isPrivate: isPrivate(manifest),
      canPush: collaborates || manifest.declaration.owner === account,
      pulls: new Map(
        tickets.flatMap(({ uri, cid, value }) => {
          const own = (rounds.get(keyOf(uri)) ?? []).map((patch) => patch.value);
          const pull = assemblePull(uri, cid, value, own);
          return pull === null ? [] : [[pull.number, pull] as const];
        }),
      ),
    } satisfies RepositorySnapshot;
  });
  // Every push and every record moves the revision, so a snapshot never goes stale under its key.
  const snapshots = yield* Cache.makeWith(
    ({ did, knot, account }: Revision) => load({ did, knot }, account),
    { capacity: 32, timeToLive: lasting("1 hour") },
  );
  const snapshot = Effect.fn("TangledRepositories.snapshot")(function* (path: string) {
    const repository = yield* find(path);
    const [{ rev }, account] = yield* Effect.all(
      [
        client.read(
          repository,
          "com.atproto.sync.getLatestCommit",
          { did: repository.did },
          LatestCommit,
        ),
        client.account,
      ],
      { concurrency: 2 },
    );
    return yield* Cache.get(
      snapshots,
      new Revision({ did: repository.did, knot: repository.knot, rev, account: account.did }),
    );
  });

  const latestVersion = (repository: TangledRepository, uri: string) =>
    client
      .read(
        repository,
        "org.tangled.repo.listRecordVersions",
        { uri, order: "desc", limit: 1 },
        RecordVersions,
      )
      .pipe(
        Effect.map(({ total, versions: [latest] }) => ({ at: latest.createdAt, edits: total - 1 })),
      );
  // Watches read every comment every two minutes, and few are edited in between.
  const commentVersions = yield* Cache.makeWith(
    ({ did, knot, uri }: RecordVersion) => latestVersion({ did, knot }, uri),
    { capacity: 4096, timeToLive: lasting("Infinity") },
  );

  const commentPage = (repository: TangledRepository, number: number) =>
    client.readIndex(
      "org.tangled.feed.listComments",
      { subject: ticketUri(repository.did, number), order: "asc", limit: COMMENT_LIMIT },
      CommentPage,
    );

  const patchOf = ({ did, base, head }: CommitRange) =>
    client
      .readIndexText("org.tangled.temp.git.formatPatch", {
        repo: did,
        from: base,
        to: head,
        combined: true,
      })
      .pipe(
        Effect.mapError((error) =>
          error.refusal === "RevisionNotFound"
            ? new TangledError({
                ...error,
                explanation:
                  "Tangled can't compare these commits. It needs a few seconds after a push, and forgets a private repository's commits once their branch is gone.",
              })
            : error,
        ),
      );
  const stats = yield* Cache.makeWith(
    (range: CommitRange) => patchOf(range).pipe(Effect.map(({ text }) => patchStats(text))),
    { capacity: 1024, timeToLive: lasting("Infinity") },
  );

  /** The knot may have done what it was asked, though its answer didn't say so. */
  const isUnclear = ({ reason }: TangledError) =>
    reason === "unreachable" || reason === "invalid-response";
  /** Someone else changed the record between the read and the write. */
  const overtaken = (error: TangledError) =>
    error.reason === "refused" &&
    ["InvalidSwap", "InvalidRequest", "Conflict"].includes(error.refusal ?? "");
  const ticketRecord = (repository: TangledRepository, number: number) =>
    client.read(
      repository,
      "com.atproto.repo.getRecord",
      { repo: repository.did, collection: COLLECTIONS.ticket, rkey: String(number) },
      StoredRecord,
    );

  return TangledRepositories.of({
    find,
    snapshot,
    handleOf: Effect.fn("TangledRepositories.handleOf")((did) =>
      Cache.get(actors, did).pipe(
        Effect.map(({ handle }) => handle),
        Effect.orElseSucceed(() => did),
      ),
    ),
    changedAt: Effect.fn("TangledRepositories.changedAt")((repository, pull) =>
      latestVersion(repository, ticketUri(repository.did, pull.number)).pipe(
        Effect.map(({ at }) => at),
      ),
    ),
    branchTip: Effect.fn("TangledRepositories.branchTip")((repository, name) =>
      client
        .read(repository, "org.tangled.git.getBranch", { repo: repository.did, name }, Branch)
        .pipe(
          Effect.map(({ hash }) => hash),
          Effect.catchIf(isMissing, () => Effect.succeed(null)),
        ),
    ),
    commentCids: Effect.fn("TangledRepositories.commentCids")((repository, number) =>
      commentPage(repository, number).pipe(Effect.map(({ items }) => items.map(({ cid }) => cid))),
    ),
    comments: Effect.fn("TangledRepositories.comments")(function* (repository, number) {
      const page = yield* commentPage(repository, number);
      const items = yield* Effect.forEach(
        page.items,
        (item) =>
          Cache.get(
            commentVersions,
            new RecordVersion({
              did: repository.did,
              knot: repository.knot,
              uri: item.uri,
              cid: item.cid,
            }),
          ).pipe(
            Effect.map(({ at, edits }) => (edits > 0 ? at : null)),
            // An edit time only dates a comment, which is worth showing without one.
            Effect.orElseSucceed(() => null),
            Effect.map((editedAt) => ({
              key: keyOf(item.uri),
              body: item.body.text ?? "",
              author: item.editor ?? null,
              createdAt: item.createdAt,
              editedAt,
            })),
          ),
        { concurrency: 4 },
      );
      return { items, truncated: page.items.length === COMMENT_LIMIT };
    }),
    commits: Effect.fn("TangledRepositories.commits")((repository, { base, head }) =>
      client
        .readIndex(
          "org.tangled.temp.git.listCommits",
          { repos: [repository.did], ranges: [`${base}..${head}`], limit: 100, includeStats: true },
          CommitPage,
        )
        .pipe(Effect.map(({ commits }) => commits.toReversed())),
    ),
    patch: Effect.fn("TangledRepositories.patch")(({ did }, { base, head }) =>
      patchOf(new CommitRange({ did, base, head })),
    ),
    stats: Effect.fn("TangledRepositories.stats")(({ did }, { base, head }) =>
      Cache.get(stats, new CommitRange({ did, base, head })),
    ),
    conflicts: Effect.fn("TangledRepositories.conflicts")((repository, { target, source }) =>
      client
        .readIndex(
          "org.tangled.temp.git.mergeCheck",
          { repos: [repository.did], target, source },
          MergeCheck,
        )
        .pipe(Effect.map(({ isConflicted }) => isConflicted)),
    ),
    pipelines: Effect.fn("TangledRepositories.pipelines")((repository, { number, latest }) =>
      repository.spindle === null
        ? Effect.succeed([])
        : client
            .readSpindle(
              repository,
              repository.spindle,
              "org.tangled.ci.queryPipelines",
              { repo: repository.did, commits: [latest.head], triggers: [PULL_REQUEST_TRIGGER] },
              Pipelines,
            )
            .pipe(
              Effect.map(({ pipelines }) => {
                // The same commit can be in pull requests into several branches.
                const own = ticketUri(repository.did, number);
                return pipelines.filter(({ trigger }) => (trigger.pull ?? own) === own);
              }),
              Effect.catchIf(isMissing, () => Effect.succeed([])),
            ),
    ),
    open: Effect.fn("TangledRepositories.open")(function* (repository, input) {
      const ticket = yield* client.write(
        repository,
        "com.atproto.repo.createRecord",
        {
          collection: COLLECTIONS.ticket,
          record: {
            $type: COLLECTIONS.ticket,
            title: inline(input.title),
            ...(input.body.trim() === "" ? {} : { body: markdown(input.body) }),
            state: "open",
            targetBranch: input.target,
            createdAt: yield* nowIso,
          },
        },
        Written,
      );
      const key = keyOf(ticket.uri);
      yield* client
        .write(
          repository,
          "org.tangled.review.submitPatch",
          {
            patch: {
              ticket: key,
              base: { oid: input.base },
              head: { oid: input.head },
              sourceRepo: repository.did,
              sourceBranch: input.branch,
            },
          },
          Written,
        )
        .pipe(
          // Without commits the ticket is no pull request, and nothing would ever show it.
          Effect.tapError((error) =>
            isUnclear(error)
              ? Effect.void
              : client
                  .write(
                    repository,
                    "com.atproto.repo.deleteRecord",
                    { collection: COLLECTIONS.ticket, rkey: key, swapRecord: ticket.cid },
                    Schema.Unknown,
                  )
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("could not remove a ticket without commits", { error }),
                    ),
                  ),
          ),
          Effect.mapError((error) =>
            isUnclear(error)
              ? new TangledError({
                  ...error,
                  explanation: `Tangled's answer got lost, so pull request #${key} may be open already. Look for it before you open another one.`,
                  cause: error,
                })
              : error,
          ),
        );
      return Number(key);
    }),
    edit: Effect.fn("TangledRepositories.edit")(
      function* (repository, number, changes) {
        const { cid, value } = yield* ticketRecord(repository, number);
        if (changes.state !== undefined && value.state === "completed") {
          return yield* new TangledError({
            operation: "com.atproto.repo.putRecord",
            service: "knot",
            reason: "unsupported",
            explanation: "This pull request is already merged.",
          });
        }
        const onlyState = changes.title === undefined && changes.body === undefined;
        // The knot refuses to write a record that is already there.
        if (onlyState && changes.state === value.state) return;
        // The knot writes who edited the record and refuses one that says so itself.
        const { "x-tngl-editor": _editor, ...stored } = value;
        yield* client.write(
          repository,
          "com.atproto.repo.putRecord",
          {
            collection: COLLECTIONS.ticket,
            rkey: String(number),
            swapRecord: cid,
            record: {
              ...stored,
              ...(changes.title === undefined ? {} : { title: inline(changes.title) }),
              ...(changes.body === undefined ? {} : { body: markdown(changes.body) }),
              ...(changes.state === undefined ? {} : { state: changes.state }),
            },
          },
          Written,
        );
      },
      (effect) => effect.pipe(Effect.retry({ times: 2, while: overtaken })),
    ),
    comment: Effect.fn("TangledRepositories.comment")(
      function* (repository, number, body) {
        // The knot refuses a comment that names an older version of the pull request.
        const { cid } = yield* ticketRecord(repository, number);
        yield* client.write(
          repository,
          "com.atproto.repo.createRecord",
          {
            collection: COLLECTIONS.comment,
            record: {
              $type: COLLECTIONS.comment,
              subject: {
                $type: "com.atproto.repo.strongRef",
                uri: ticketUri(repository.did, number),
                cid,
              },
              body: markdown(body),
              createdAt: yield* nowIso,
            },
          },
          Written,
        );
      },
      (effect) => effect.pipe(Effect.retry({ times: 2, while: overtaken })),
    ),
  });
});

/** Any visibility T3 doesn't know is treated as private. */
const isPrivate = ({ visibility }: typeof Manifest.Type) => (visibility ?? "public") !== "public";

export const layer = Layer.effect(TangledRepositories, make);
