import type { ThreadFrontPage } from "@t3tools/contracts/threadFrontPage";

/** What an open thread shows: the page its agent keeps current, or the conversation. */
export type ThreadView = "page" | "chat";

export const frontPageIsNew = (frontPage: ThreadFrontPage | null | undefined): boolean =>
  frontPage != null && frontPage.seenAt === null;

/**
 * How long a loaded version stays behind the one on screen. The app fills its live parts only after
 * the page has reported in, and until then it is shorter, which would move the reader's place.
 */
export const FRONT_PAGE_SETTLE_MS = 300;

export interface ThreadViewChoice {
  readonly threadKey: string;
  readonly view: ThreadView;
  /** The link to a message that the user followed last. */
  readonly messageLink: string | null;
  /** From here on only the user changes the view. */
  readonly settled: boolean;
}

/**
 * What a thread opens on (patches/front-page.md), decided once per opening so that a new version
 * never takes the conversation away. An app that starts from its cache decides again once live, but
 * never takes the page away. A link to a message and find always show the conversation.
 */
export function threadViewChoice(
  current: ThreadViewChoice | null,
  thread: {
    readonly threadKey: string;
    readonly frontPage: ThreadFrontPage | null | undefined;
    readonly messageLink: string | null;
    readonly findOpen: boolean;
    /** The thread is as the server has it, not from the app's cache. */
    readonly live: boolean;
  },
): ThreadViewChoice {
  const { threadKey, messageLink } = thread;
  const open = current?.threadKey === threadKey ? current : null;
  const followed = thread.findOpen || (messageLink !== null && messageLink !== open?.messageLink);
  const view = followed
    ? "chat"
    : open?.settled
      ? open.view
      : open?.view === "page" || frontPageIsNew(thread.frontPage)
        ? "page"
        : "chat";
  const settled = followed || open?.settled === true || thread.live;
  return open?.view === view && open.settled === settled && open.messageLink === messageLink
    ? open
    : { threadKey, view, messageLink, settled };
}
