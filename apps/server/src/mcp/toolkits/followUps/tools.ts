import {
  EnvironmentId,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  FOLLOW_UP_NEXT_MAX_LENGTH,
  FollowUp,
  FollowUpCounts,
  FollowUpFields,
  FollowUpId,
  FollowUpLane,
  FollowUpLink,
  FollowUpMap,
  FollowUpPriority,
  FollowUpSighting,
  FollowUpStatus,
  FollowUpType,
  FollowUpTypeField,
} from "@t3tools/contracts/followUps";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { ServerConfig } from "../../../config.ts";
import * as FollowUps from "../../../followUps/FollowUps.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FollowUps.FollowUps,
    PeerForwarding.PeerForwarding,
    ServerConfig,
  ],
};

/** The most rows one search returns. */
export const MAX_ROWS = 100;

/**
 * Not `OrchestratorMcpEnvironmentTarget`: calls with that go to the other environment as they
 * are, but a follow-up's home needs the calling thread and bare ids, which the handlers add.
 */
const environmentId = Schema.optional(
  EnvironmentId.annotate({ description: "Another home. Omit for yours." }),
);

/** `link` names the home, so a forwarded result opens in the store that keeps it. */
export const LinkedFollowUp = Schema.Struct({
  ...FollowUp.fields,
  link: Schema.optional(Schema.String),
});

/**
 * A search row. Agents search before every write, so rows leave out the long parts (`body`,
 * `fields`, the sightings) unless the caller asks for whole ones.
 */
export const FollowUpRow = Schema.Struct({
  ...Struct.omit(LinkedFollowUp.fields, ["body", "fields", "sightings"]),
  body: Schema.optional(Schema.String),
  fields: Schema.optional(FollowUpFields),
  sightings: Schema.optional(Schema.Array(FollowUpSighting)),
  sightingCount: Schema.optional(Schema.Int),
  lastSighting: Schema.optional(Schema.NullOr(FollowUpSighting)),
});

export const FollowUpsResult = Schema.Struct({
  followUps: Schema.Array(FollowUpRow),
  types: Schema.Array(FollowUpType),
  map: Schema.optional(Schema.NullOr(FollowUpMap)),
  /** Homes from before counts send none. */
  counts: Schema.optional(FollowUpCounts),
  /** Which `ids` the home lacks, and where to look instead. */
  notFound: Schema.optional(Schema.String),
});

export const FollowUpsTool = Tool.make("follow_ups", {
  ...shared,
  description:
    "Follow-ups are things worth doing later, kept for the user across threads and machines. Search before you write one, so you update it instead of adding a duplicate. Words in `query` match title, summary, tags, type and body; `ids` reads exact ones, by id or link. `status` defaults to open and picked_up. Rows leave out `body`, `fields` and all but the last sighting unless you pass `ids` or `full`. `includeMap` adds the map of the user's machines and services that `touches` names. The result also lists the follow-up types agents defined, and `counts`, the open follow-ups per lane whatever the filters and `limit`. In your reply, name a follow-up by its `link` verbatim.",
  parameters: Schema.Struct({
    query: Schema.optional(Schema.String),
    ids: Schema.optional(Schema.Array(FollowUpId)),
    status: Schema.optional(Schema.Array(FollowUpStatus)),
    tags: Schema.optional(Schema.Array(Schema.String)),
    type: Schema.optional(Schema.String),
    lane: Schema.optional(Schema.Array(FollowUpLane)),
    priority: Schema.optional(Schema.Array(FollowUpPriority)),
    parentId: Schema.optional(
      Schema.NullOr(FollowUpId).annotate({ description: "Its children; null: top-level ones." }),
    ),
    blocked: Schema.optional(Schema.Boolean),
    full: Schema.optional(Schema.Boolean),
    includeMap: Schema.optional(Schema.Boolean),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_ROWS }))),
    environmentId,
  }),
  success: FollowUpsResult,
})
  .annotate(Tool.Title, "Search follow-ups")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false);

export const FollowUpFromThread = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.optional(EnvironmentId),
  messageId: Schema.optional(MessageId),
  quote: Schema.optional(Schema.String),
  /** The home cannot read another environment's threads, so a forward carries the title. */
  title: Schema.optional(Schema.String),
});

export const FollowUpSaveResult = Schema.Struct({
  followUp: Schema.optional(LinkedFollowUp),
  type: Schema.optional(FollowUpType),
});

export const FollowUpSaveTool = Tool.make("follow_up_save", {
  ...shared,
  description:
    "Write down a follow-up so it doesn't depend on the user's memory, or change one (`id`, or its link). Updating one or writing nothing are normal outcomes: a step of work a follow-up already covers goes into it, even a step that waits on it, and a chore you could finish now needs none. A new one needs `summary`, `next` and `lane`: `you` if only the user can move it (a decision, an answer, a message only they send, an account only they hold, something physical), `ready` if an agent can do it once the user starts it, `check` if a date (`dueAt`) or an event (`condition`) resolves it, `idea` for an option nobody owes. Write `summary` for someone who forgot this or never saw it: what part of their setup it's about, in plain words, what goes wrong or what they gain, where it came up, and what it connects to. Explain a name the first time unless every developer knows it. `next` is the one next step; in lane `you`, the question to answer and your recommendation. Details for whoever picks it up go in `body`. Ran into a known problem again? Add `seenAgain` to it instead of writing a new one. T3 records this thread as its origin; `fromThread` names another thread it came from. `dueAt` brings it back to the user's inbox then; `condition` is a moment in plain words a nightly pass checks. `touches` lists the map ids of the machines and services it is about. `parentId` makes it part of a bigger one; `dependsOn` lists separate work it waits on. Lists you pass replace the stored ones. Tags are loose, projects included. Reuse a type, or define one with its fields in `defineType`. Close with `status` done or dropped and a `result`, or merge a duplicate with `mergeInto`; `cascade` closes its open children too. `picked_up` means this thread works on it. In your reply, name it by its `link` verbatim.",
  parameters: Schema.Struct({
    id: Schema.optional(FollowUpId),
    title: Schema.optional(TrimmedNonEmptyString),
    body: Schema.optional(Schema.String),
    status: Schema.optional(FollowUpStatus),
    dueAt: Schema.optional(Schema.NullOr(Schema.String)),
    condition: Schema.optional(Schema.NullOr(Schema.String)),
    tags: Schema.optional(Schema.Array(Schema.String)),
    links: Schema.optional(Schema.Array(FollowUpLink)),
    type: Schema.optional(Schema.NullOr(Schema.String)),
    fields: Schema.optional(FollowUpFields),
    result: Schema.optional(Schema.String),
    mergeInto: Schema.optional(FollowUpId),
    lane: Schema.optional(FollowUpLane),
    summary: Schema.optional(TrimmedNonEmptyString),
    next: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(FOLLOW_UP_NEXT_MAX_LENGTH)),
    ),
    touches: Schema.optional(Schema.Array(Schema.String)),
    parentId: Schema.optional(Schema.NullOr(FollowUpId)),
    dependsOn: Schema.optional(Schema.Array(FollowUpId)),
    priority: Schema.optional(Schema.NullOr(FollowUpPriority)),
    cascade: Schema.optional(Schema.Boolean),
    seenAgain: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "What happened this time." }),
    ),
    fromThread: Schema.optional(FollowUpFromThread),
    defineType: Schema.optional(
      Schema.Struct({
        name: TrimmedNonEmptyString,
        description: Schema.String,
        fields: Schema.Array(FollowUpTypeField),
      }),
    ),
    environmentId,
  }),
  success: FollowUpSaveResult,
})
  .annotate(Tool.Title, "Save a follow-up")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);

export const FollowUpsToolkit = Toolkit.make(FollowUpsTool, FollowUpSaveTool);
