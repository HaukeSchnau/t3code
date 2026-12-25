import { splitTextLinks } from "@t3tools/shared/textLinks";

import { InlineButton } from "./ui/button";

/** Plain text an agent wrote, with its links live. Not for text inside a button. */
export function LinkedText({ text }: { readonly text: string }) {
  return splitTextLinks(text).map(({ start, text: part, href }) =>
    href === null ? (
      part
    ) : (
      <InlineButton
        key={start}
        tone="link"
        render={<a href={href} target="_blank" rel="noopener noreferrer" />}
      >
        {part}
      </InlineButton>
    ),
  );
}
