import * as Schema from "effect/Schema";

export const COLLECTIONS = {
  manifest: "org.tangled.repo.manifest",
  collaborator: "org.tangled.graph.collaborator",
  ticket: "org.tangled.track.ticket",
  patch: "org.tangled.review.patch",
  comment: "org.tangled.feed.comment",
} as const;

/** The trigger that names a pull request's own CI runs, as opposed to a push to its branch. */
export const PULL_REQUEST_TRIGGER = "org.tangled.event.pullRequest";

const CommitId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u));
const Oid = Schema.Struct({ oid: CommitId });

export const Manifest = Schema.Struct({
  declaration: Schema.Struct({ owner: Schema.String, name: Schema.String }),
  spindle: Schema.optional(Schema.String),
  /** Absent means public. */
  visibility: Schema.optional(Schema.String),
});

/** A ticket with a target branch is a pull request; one without is an issue. */
export const Ticket = Schema.Struct({
  title: Schema.Struct({ text: Schema.String }),
  body: Schema.optional(Schema.Struct({ text: Schema.optional(Schema.String) })),
  state: Schema.Literals(["open", "closed", "completed"]),
  targetBranch: Schema.optional(Schema.String),
  assignees: Schema.optional(Schema.Array(Schema.String)),
  createdAt: Schema.String,
  "x-tngl-editor": Schema.optional(Schema.String),
});

export type TicketState = (typeof Ticket.Type)["state"];

/** One round of a pull request. Nobody can change it once it is submitted. */
export const Patch = Schema.Struct({
  ticket: Schema.String,
  base: Oid,
  head: Oid,
  source: Schema.optional(Schema.Struct({ repo: Schema.String, branch: Schema.String })),
  createdAt: Schema.String,
  "x-tngl-editor": Schema.optional(Schema.String),
});

export const RecordPage = Schema.Struct({
  records: Schema.Array(
    Schema.Struct({ uri: Schema.String, cid: Schema.String, value: Schema.Unknown }),
  ),
  cursor: Schema.optional(Schema.NullOr(Schema.String)),
});

/** A record as stored, kept whole so an edit drops no field T3 doesn't know. */
export const StoredRecord = Schema.Struct({
  cid: Schema.String,
  value: Schema.Record(Schema.String, Schema.Unknown),
});

export const Written = Schema.Struct({ uri: Schema.String, cid: Schema.String });

export const RecordVersions = Schema.Struct({
  total: Schema.Number,
  versions: Schema.NonEmptyArray(
    Schema.Struct({ createdAt: Schema.String, editor: Schema.optional(Schema.String) }),
  ),
});

export const RepositoryView = Schema.Struct({
  uri: Schema.String,
  knot: Schema.String,
  value: Manifest,
});

export const Actor = Schema.Struct({
  actor: Schema.Struct({ did: Schema.String, handle: Schema.String }),
});

export const Comment = Schema.Struct({
  subject: Schema.Struct({ uri: Schema.String }),
  createdAt: Schema.String,
});

export const IssuePage = Schema.Struct({
  items: Schema.Array(Schema.Struct({ uri: Schema.String, author: Schema.String })),
});

export const CommentPage = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      uri: Schema.String,
      cid: Schema.String,
      body: Schema.Struct({ text: Schema.optional(Schema.String) }),
      createdAt: Schema.String,
      editor: Schema.optional(Schema.String),
    }),
  ),
  cursor: Schema.optional(Schema.NullOr(Schema.String)),
});

export const CommitPage = Schema.Struct({
  commits: Schema.Array(
    Schema.Struct({
      oid: CommitId,
      message: Schema.String,
      author: Schema.Struct({ name: Schema.String }),
      committer: Schema.Struct({ when: Schema.String }),
      stat: Schema.optional(
        Schema.Struct({
          insertions: Schema.Number,
          deletions: Schema.Number,
          filesChanged: Schema.Number,
        }),
      ),
    }),
  ),
});

export const MergeCheck = Schema.Struct({ isConflicted: Schema.Boolean });
export const Branch = Schema.Struct({ hash: CommitId });
export const LatestCommit = Schema.Struct({ rev: Schema.String });
export const Spaces = Schema.Struct({
  spaces: Schema.Array(Schema.Struct({ uri: Schema.String })),
  cursor: Schema.optional(Schema.NullOr(Schema.String)),
});

export const Pipelines = Schema.Struct({
  pipelines: Schema.Array(
    Schema.Struct({
      createdAt: Schema.optional(Schema.String),
      trigger: Schema.Struct({ pull: Schema.optional(Schema.String) }),
      workflows: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.optional(Schema.String),
          status: Schema.String,
          startedAt: Schema.optional(Schema.String),
          finishedAt: Schema.optional(Schema.String),
          error: Schema.optional(Schema.String),
          definition: Schema.Struct({
            source: Schema.Struct({ link: Schema.optional(Schema.String) }),
          }),
        }),
      ),
    }),
  ),
});
export type Workflow = (typeof Pipelines.Type)["pipelines"][number]["workflows"][number];

interface Round {
  readonly base: string;
  readonly head: string;
  /** Null when the submitter named no branch. */
  readonly source: { readonly repo: string; readonly branch: string } | null;
  readonly by: string | null;
  readonly at: string;
}

/** A pull request: its ticket, and at least one round of commits, oldest first. */
export interface Pull {
  readonly number: number;
  readonly cid: string;
  readonly title: string;
  readonly body: string;
  readonly state: "open" | "closed" | "merged";
  readonly targetBranch: string;
  readonly createdAt: string;
  readonly author: string | null;
  readonly lastEditor: string | null;
  readonly rounds: readonly [Round, ...Array<Round>];
  readonly latest: Round;
}

export interface Issue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: TicketState;
  readonly createdAt: string;
  /** DIDs. */
  readonly assignees: ReadonlyArray<string>;
  /** Who wrote it last, which the author needn't be. */
  readonly lastEditor: string | null;
}

export const keyOf = (uri: string) => uri.slice(uri.lastIndexOf("/") + 1);
/** The account a record lives in: for a repository's records, the repository's own DID. */
export const accountOf = (uri: string) => uri.split("/")[2] ?? "";
export const ticketUri = (repository: string, number: number) =>
  `at://${repository}/${COLLECTIONS.ticket}/${number}`;

const numberOf = (uri: string) => (/^[1-9]\d*$/u.test(keyOf(uri)) ? Number(keyOf(uri)) : null);

export function assembleIssue(uri: string, ticket: typeof Ticket.Type): Issue | null {
  const number = numberOf(uri);
  if (number === null || ticket.targetBranch !== undefined) return null;
  return {
    number,
    title: ticket.title.text.trim() || `#${number}`,
    body: ticket.body?.text ?? "",
    state: ticket.state,
    createdAt: ticket.createdAt,
    assignees: ticket.assignees ?? [],
    lastEditor: ticket["x-tngl-editor"] ?? null,
  };
}

/** A ticket's stored editor is its latest one, so the author is who submitted the first round. */
export function assemblePull(
  uri: string,
  cid: string,
  ticket: typeof Ticket.Type,
  patches: ReadonlyArray<typeof Patch.Type>,
): Pull | null {
  const number = numberOf(uri);
  const [first, ...later] = patches
    .map((patch): Round => ({
      base: patch.base.oid,
      head: patch.head.oid,
      source: patch.source ?? null,
      by: patch["x-tngl-editor"] ?? null,
      at: patch.createdAt,
    }))
    .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (first === undefined || number === null || ticket.targetBranch === undefined) return null;
  return {
    number,
    cid,
    title: ticket.title.text.trim() || `#${number}`,
    body: ticket.body?.text ?? "",
    state: ticket.state === "completed" ? "merged" : ticket.state,
    targetBranch: ticket.targetBranch,
    createdAt: ticket.createdAt,
    author: first.by,
    lastEditor: ticket["x-tngl-editor"] ?? null,
    rounds: [first, ...later],
    latest: later.at(-1) ?? first,
  };
}

/** Added and deleted lines and files of a unified diff, by the counts its hunk headers give. */
export function patchStats(patch: string): {
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
} {
  let additions = 0;
  let deletions = 0;
  let changedFiles = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0];
      if (mark === "\\") continue;
      if (mark !== "+") oldLeft -= 1;
      if (mark !== "-") newLeft -= 1;
      if (mark === "+") additions += 1;
      if (mark === "-") deletions += 1;
      continue;
    }
    if (line.startsWith("diff --git ")) changedFiles += 1;
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line);
    if (hunk === null) continue;
    oldLeft = Number(hunk[1] ?? 1);
    newLeft = Number(hunk[2] ?? 1);
  }
  return { additions, deletions, changedFiles };
}
