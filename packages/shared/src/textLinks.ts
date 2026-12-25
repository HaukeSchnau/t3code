const WEB_URL = /https?:\/\/[^\s<>"`]+/;
// The path is what tells an address from a file name such as `notes.md`.
const BARE_ADDRESS =
  /(?<![\w./@-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?::\d{1,5})?\/[^\s<>()[\]`"]*/;
const TRAILING_PUNCTUATION = /[.,;:!?'*_]+$/;

const trimAddress = (match: string) => {
  const address = match.replace(TRAILING_PUNCTUATION, "");
  return address.endsWith(")") && !address.includes("(") ? address.slice(0, -1) : address;
};

export interface TextPart {
  /** Where the part starts in the text. */
  readonly start: number;
  readonly text: string;
  readonly href: string | null;
}

/** Plain text with its links, a bare address such as `files.example.dev/x` included. */
export function splitTextLinks(text: string): ReadonlyArray<TextPart> {
  const parts: Array<TextPart> = [];
  let end = 0;
  for (const match of text.matchAll(
    new RegExp(`(${WEB_URL.source})|${BARE_ADDRESS.source}`, "gi"),
  )) {
    const address = trimAddress(match[0]);
    if (match.index > end)
      parts.push({ start: end, text: text.slice(end, match.index), href: null });
    parts.push({
      start: match.index,
      text: address,
      href: match[1] === undefined ? `https://${address}` : address,
    });
    end = match.index + address.length;
  }
  if (end < text.length) parts.push({ start: end, text: text.slice(end), href: null });
  return parts;
}

// Code, links, tags, addresses with a scheme and emails come first, so nothing inside them matches.
const MARKDOWN_SKIPPED =
  /```[\s\S]*?(?:```|$)|`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\)|<[^>\s][^>\n]*>|[a-z][a-z0-9+.-]*:\/\/\S+|\S+@\S+/;

/** Makes a bare address a Markdown link, which Markdown itself does not. */
export function linkBareAddresses(markdown: string): string {
  return markdown.replace(
    new RegExp(`(${MARKDOWN_SKIPPED.source})|${BARE_ADDRESS.source}`, "gi"),
    (match: string, skipped: string | undefined) => {
      if (skipped !== undefined) return match;
      const address = trimAddress(match);
      return `[${address}](https://${address})${match.slice(address.length)}`;
    },
  );
}
