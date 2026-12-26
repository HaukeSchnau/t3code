/**
 * T3's live parts in a page (patches/front-page.md): the elements an agent places and T3 draws.
 * The app builds what each part shows, in the user's language; the page's `parts.js` only draws it.
 */
import type { ThreadOpenAsk } from "@t3tools/contracts/threadAsks";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { staticMarkupOf } from "./htmlRender.ts";

const PART_NAMES = ["status", "ask", "change", "decided"] as const;

/** The color a part's dot takes. */
export type HtmlRenderPartTone = "attention" | "good" | "bad" | "quiet";

export interface HtmlRenderStatusPart {
  readonly tone: HtmlRenderPartTone;
  readonly text: string;
}

export interface HtmlRenderChangePart extends HtmlRenderStatusPart {
  readonly url: string;
  /** The pull request's number and title, for a tooltip and a screen reader. */
  readonly title: string;
}

/** The id of the choice that leaves the decision to the agent; the agent's own are `option:<label>`. */
export const DECIDE_CHOICE_ID = "decide";

export interface HtmlRenderAskChoice {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  /** The word that marks a recommendation. */
  readonly recommended?: string | undefined;
  readonly picked: boolean;
}

export type HtmlRenderAskPart = {
  readonly question: string;
  /** The labels picked, also once sent, which mark what the agent drew for them. */
  readonly picked: ReadonlyArray<string>;
} & (
  | {
      readonly state: "open";
      readonly background?: string | undefined;
      /** Set without a connection, unless the page's status part says so. */
      readonly offline?: string | undefined;
      readonly multiple: boolean;
      readonly choices: ReadonlyArray<HtmlRenderAskChoice>;
      /** The name of the text field, which only an ask without options has. */
      readonly field?: string | undefined;
      /** The unsent answer. Empty once the user took it back in the app, which empties the field. */
      readonly text?: string | undefined;
    }
  /** Sent, answered or no longer asked. */
  | { readonly state: "closed"; readonly outcome: string }
);

export interface HtmlRenderDecisionPart {
  /** "Object", or what came of it. */
  readonly label: string;
  /** Whether the user selected to object. Unset once the message is on its way. */
  readonly picked?: boolean | undefined;
  /** As on an ask. */
  readonly offline?: string | undefined;
}

/** What the app pushes into a page. A part it leaves out is unknown and shows nothing. */
export interface HtmlRenderPartsState {
  readonly status: HtmlRenderStatusPart;
  readonly asks: Readonly<Record<string, HtmlRenderAskPart>>;
  readonly changes: Readonly<Record<string, HtmlRenderChangePart>>;
  readonly decisions: Readonly<Record<string, HtmlRenderDecisionPart>>;
}

/** The parts a page has, by id or text, so that the app builds only those. */
export interface HtmlRenderPlacedParts {
  readonly status: boolean;
  readonly asks: ReadonlyArray<string>;
  readonly changes: ReadonlyArray<string>;
  readonly decisions: ReadonlyArray<string>;
  /** Each `data-pick` as written. */
  readonly picks: ReadonlyArray<string>;
}

/** Splits `data-pick="ASKID:option label"` by the asks there are, since an ask id holds colons too. */
export function readHtmlRenderPick(
  pick: string,
  askIds: Iterable<string>,
): { readonly askId: string; readonly label: string } | undefined {
  for (const askId of askIds) {
    if (pick.startsWith(`${askId}:`)) return { askId, label: pick.slice(askId.length + 1).trim() };
  }
  return undefined;
}

type PullRequest = Pick<ThreadPullRequestLink, "number" | "repository" | "url" | "source">;

/**
 * The linked pull request a `<t3-change id>` names: by URL, `owner/repo#541`, or number alone when
 * only one linked pull request has it.
 */
export function pullRequestOfPart<Link extends PullRequest>(
  id: string,
  links: ReadonlyArray<Link>,
): Link | undefined {
  const linked = links.filter((link) => link.source !== "stack-dismissed");
  const [, repository, number] = /^(?:([^\s#]+)#|#)?(\d+)$/.exec(id) ?? [];
  if (number === undefined) {
    const url = id.replace(/\/+$/, "");
    return linked.find((link) => link.url.replace(/\/+$/, "") === url);
  }
  const matches = linked.filter(
    (link) =>
      link.number === Number(number) &&
      (repository === undefined || link.repository.toLowerCase() === repository.toLowerCase()),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

const TAG = /<([a-z][a-z0-9-]*)((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  quot: '"',
  apos: "'",
  "#39": "'",
  lt: "<",
  gt: ">",
};

function attribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(
    String.raw`(?:^|\s)${name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))`,
    "i",
  ).exec(attributes);
  return (match?.[1] ?? match?.[2] ?? match?.[3])
    ?.replace(/&(amp|quot|apos|#39|lt|gt);/g, (_, entity: string) => ENTITIES[entity]!)
    .trim();
}

/** Whether a page's own markup shows one of these asks. */
export function htmlRenderPlacesAsk(html: string, askIds: ReadonlyArray<string>): boolean {
  return [...staticMarkupOf(html).matchAll(TAG)].some(
    ([, tag = "", attributes = ""]) =>
      tag.toLowerCase() === "t3-ask" && askIds.includes(attribute(attributes, "id") ?? ""),
  );
}

/**
 * What is wrong with the parts a page places in its own markup, for the agent that publishes it. The
 * user sees none of it: such a part shows nothing. Parts that a script writes are not checked.
 */
export function htmlRenderPartProblems(
  html: string,
  thread: {
    readonly openAsks?: ReadonlyArray<Pick<ThreadOpenAsk, "id" | "options">> | undefined;
    readonly pullRequests?: ReadonlyArray<PullRequest> | undefined;
  },
): ReadonlyArray<string> {
  const openAsks = thread.openAsks ?? [];
  const problems = new Set<string>();
  for (const [, rawTag = "", attributes = ""] of staticMarkupOf(html).matchAll(TAG)) {
    const tag = rawTag.toLowerCase();
    const pick = attribute(attributes, "data-pick");
    if (pick !== undefined) {
      const target = readHtmlRenderPick(
        pick,
        openAsks.map((ask) => ask.id),
      );
      const ask = openAsks.find(({ id }) => id === target?.askId);
      if (target === undefined || ask === undefined) {
        problems.add(`data-pick="${pick}" names no open ask; write "<askId>:<option label>".`);
      } else if (ask.options?.includes(target.label) !== true) {
        problems.add(
          `data-pick="${pick}": that ask has no option "${target.label}", only ${JSON.stringify(ask.options ?? [])}.`,
        );
      }
    }
    if (!tag.startsWith("t3-")) continue;
    if (!PART_NAMES.some((name) => tag === `t3-${name}`)) {
      problems.add(
        `<${tag}> does not exist; T3 has ${PART_NAMES.map((n) => `<t3-${n}>`).join(", ")}.`,
      );
      continue;
    }
    const id = attribute(attributes, "id") ?? "";
    if (tag === "t3-ask" && !openAsks.some((ask) => ask.id === id)) {
      problems.add(
        `<t3-ask id="${id}"> names no open ask. Raise it with ask_and_continue and use its askId.`,
      );
    }
    if (tag === "t3-change" && pullRequestOfPart(id, thread.pullRequests ?? []) === undefined) {
      problems.add(
        `<t3-change id="${id}"> names no single pull request linked to this thread. Link it, or use its URL.`,
      );
    }
  }
  return [...problems];
}
