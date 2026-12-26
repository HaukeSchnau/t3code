import { HtmlRenderContextRecord } from "@t3tools/contracts/composerContext";
import { THREAD_OBJECTION_LIMIT } from "@t3tools/contracts/threadFrontPage";
import { type MessageId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

type Command<Type extends OrchestrationV2ServerCommand["type"]> = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: Type }
>;

/**
 * The thread's front page after a page published a version (patches/front-page.md). A headline makes
 * the page the front page; without one, only a version of the front page itself moves it forward.
 */
export function threadAfterPageVersion(
  thread: OrchestrationV2AppThread,
  command: Command<"thread.ask.page-version">,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  const current = thread.frontPage?.renderId === command.renderId ? thread.frontPage : undefined;
  const headline = command.headline ?? current?.headline;
  if (headline === undefined || current?.attachmentId === command.attachmentId) return thread;
  return {
    ...thread,
    frontPage: {
      renderId: command.renderId,
      attachmentId: command.attachmentId,
      title: command.title ?? current?.title ?? headline,
      headline,
      changedAt: DateTime.formatIso(now),
      seenAt: null,
    },
    updatedAt: now,
  };
}

/** Marks the version seen, once. Looking at a page is no activity, so `updatedAt` stays. */
export function threadAfterFrontPageSeen(
  thread: OrchestrationV2AppThread,
  attachmentId: string,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  const page = thread.frontPage;
  return page === undefined || page.attachmentId !== attachmentId || page.seenAt !== null
    ? thread
    : { ...thread, frontPage: { ...page, seenAt: DateTime.formatIso(now) } };
}

const isPageRecord = Schema.is(HtmlRenderContextRecord);

/** The decision a message objects to, when the user pressed Object on a page. */
export const objectionOf = (
  context: { readonly records: ReadonlyArray<unknown> } | undefined,
): string | undefined => context?.records.find(isPageRecord)?.objectsTo;

/**
 * Records the objection a message carries, in the same commit as the message. Each message keeps its
 * own entry, also for a decision objected to before, so taking one back leaves the others.
 */
export function threadAfterObjection(
  thread: OrchestrationV2AppThread,
  message: {
    readonly messageId: MessageId;
    readonly context?: { readonly records: ReadonlyArray<unknown> } | undefined;
  },
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  const decision = objectionOf(message.context);
  return decision === undefined || objectedWith(thread, message.messageId)
    ? thread
    : {
        ...thread,
        objections: [
          ...(thread.objections ?? []),
          { decision, messageId: message.messageId },
        ].slice(-THREAD_OBJECTION_LIMIT),
        updatedAt: now,
      };
}

/** Takes back the objection of a message the agent will not get. */
export function withoutObjectionOf(
  thread: OrchestrationV2AppThread,
  messageId: MessageId,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  return objectedWith(thread, messageId)
    ? {
        ...thread,
        objections: thread.objections?.filter((entry) => entry.messageId !== messageId),
        updatedAt: now,
      }
    : thread;
}

export const objectedWith = (
  thread: Pick<OrchestrationV2AppThread, "objections">,
  messageId: MessageId,
) => thread.objections?.some((entry) => entry.messageId === messageId) === true;
