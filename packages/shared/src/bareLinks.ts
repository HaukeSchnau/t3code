// Code, links, tags, addresses with a scheme and emails come first, so nothing inside them matches.
const SKIPPED =
  /```[\s\S]*?(?:```|$)|`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\)|<[^>\s][^>\n]*>|[a-z][a-z0-9+.-]*:\/\/\S+|\S+@\S+/;
// The path is what tells an address from a file name such as `notes.md`.
const BARE_ADDRESS =
  /(?<![\w./@-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?::\d{1,5})?\/[^\s<>()[\]`"]*/;
const PATTERN = new RegExp(`(${SKIPPED.source})|(${BARE_ADDRESS.source})`, "gi");
const TRAILING_PUNCTUATION = /[.,;:!?'*_]+$/;

/** Makes a bare address such as `files.example.dev/x` a Markdown link, which Markdown does not. */
export function linkBareAddresses(markdown: string): string {
  return markdown.replace(PATTERN, (match: string, skipped: string | undefined) => {
    if (skipped !== undefined) return match;
    const address = match.replace(TRAILING_PUNCTUATION, "");
    return `[${address}](https://${address})${match.slice(address.length)}`;
  });
}
