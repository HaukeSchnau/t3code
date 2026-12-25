import { tokenize } from "linkifyjs";

import { SCRIPT_PUNCTUATION } from "./markdownLinks.ts";

const WEB_SCHEME = /^https?:\/\//i;
// Many file extensions and code words are top-level domains (`.md`, `.app`, `.now`), so an address
// without a scheme counts only with one of these endings, and only as a word of its own.
const BARE_ADDRESS =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:com|org|net|dev|de|io|eu)(?::\d+)?(?:[/?#]|$)/u;
const WORD_START = /(?:^|[\s([{"'„“‚‘«‹])$/u;
const WORD_END = /^[)\]}"'”“’‘»›.,;:!?…]*(?:\s|$)/u;
// linkifyjs keeps these in an address; in prose and Markdown they end it.
const ADDRESS_END = new RegExp(
  `[\`\\\\“”„‟‘’‚‛«»‹›\\u2013\\u2014|]|~~|\\]\\(|[\\])]\\[|[*…]+(?![\\p{L}\\p{N}/])|${SCRIPT_PUNCTUATION.source}`,
  "gu",
);

export interface TextPart {
  /** Where the part starts in the text. */
  readonly start: number;
  readonly text: string;
  readonly href: string | null;
}

/** Plain text with its links. Whatever is not clearly a web address stays text. */
export function splitTextLinks(text: string): ReadonlyArray<TextPart> {
  const parts: Array<TextPart> = [];
  let end = 0;
  let from = 0;
  for (const boundary of [...text.matchAll(ADDRESS_END), null]) {
    for (const token of tokenize(text.slice(from, boundary?.index))) {
      if (token.t !== "url") continue;
      const start = from + token.startIndex();
      const address = token.toString();
      const hasScheme = WEB_SCHEME.test(address);
      if (
        !hasScheme &&
        !(
          BARE_ADDRESS.test(address) &&
          WORD_START.test(text.slice(0, start)) &&
          WORD_END.test(text.slice(start + address.length))
        )
      )
        continue;
      if (start > end) parts.push({ start: end, text: text.slice(end, start), href: null });
      parts.push({ start, text: address, href: hasScheme ? address : `https://${address}` });
      end = start + address.length;
    }
    if (boundary !== null) from = boundary.index + boundary[0].length;
  }
  if (end < text.length) parts.push({ start: end, text: text.slice(end), href: null });
  return parts;
}
