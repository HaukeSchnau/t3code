import * as Schema from "effect/Schema";

import { IsoDateTime, MessageId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { HtmlRenderId } from "./htmlRender.ts";

/** One sentence that says where the thread stands. */
export const THREAD_FRONT_PAGE_HEADLINE_MAX_LENGTH = 160;

/**
 * The one page a thread's agent keeps current (patches/front-page.md). It is an ordinary
 * `html_render` page; the thread and its shell name it, so lists read no page index.
 */
export const ThreadFrontPage = Schema.Struct({
  renderId: HtmlRenderId,
  /** The newest version. */
  attachmentId: HtmlRenderId,
  title: Schema.String,
  headline: TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_FRONT_PAGE_HEADLINE_MAX_LENGTH)),
  /** When the newest version was published. */
  changedAt: IsoDateTime,
  /** When the user first saw the newest version, on any device. A new version clears it. */
  seenAt: Schema.NullOr(IsoDateTime),
});
export type ThreadFrontPage = typeof ThreadFrontPage.Type;

/** A decision as the agent wrote it in a page's `<t3-decided>`, on one line. */
export const ThreadDecision = TrimmedNonEmptyString.check(Schema.isMaxLength(400));

/** Objections a thread keeps; the oldest go first. */
export const THREAD_OBJECTION_LIMIT = 50;

/** The user objected to a decision the agent made alone. The decision's text identifies it. */
export const ThreadObjection = Schema.Struct({
  decision: ThreadDecision,
  /** The message that told the agent, so cancelling it takes the objection back. */
  messageId: MessageId,
});
export type ThreadObjection = typeof ThreadObjection.Type;
