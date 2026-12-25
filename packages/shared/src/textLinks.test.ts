import { expect, it } from "vite-plus/test";

import { linkBareAddresses, splitTextLinks } from "./textLinks.ts";

it.each([
  [
    "Try files.example.dev/html/x/.",
    "files.example.dev/html/x/",
    "https://files.example.dev/html/x/",
  ],
  [
    "(see app.example.com:8080/a?b=1)",
    "app.example.com:8080/a?b=1",
    "https://app.example.com:8080/a?b=1",
  ],
  ["At (https://example.dev/x), now", "https://example.dev/x", "https://example.dev/x"],
])("links the address in plain text: %s", (text, address, href) => {
  const parts = splitTextLinks(text);
  expect(parts.filter((part) => part.href !== null)).toMatchObject([{ text: address, href }]);
  expect(parts.map((part) => part.text).join("")).toBe(text);
});

it("links a bare address in Markdown, and leaves links and code alone", () => {
  expect(linkBareAddresses("Open files.example.dev/x.")).toBe(
    "Open [files.example.dev/x](https://files.example.dev/x).",
  );
  for (const text of [
    "Already https://files.example.dev/x here",
    "A [link](files.example.dev/x) stays",
    "`files.example.dev/x` is code",
  ]) {
    expect(linkBareAddresses(text)).toBe(text);
  }
});

it("takes no file name, path or email for an address", () => {
  const text = "Read notes.md, src/main.ts, either/or, and me@example.dev/x";
  expect(splitTextLinks(text)).toEqual([{ start: 0, text, href: null }]);
  expect(linkBareAddresses(text)).toBe(text);
});
