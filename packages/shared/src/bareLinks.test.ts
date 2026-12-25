import { expect, it } from "vite-plus/test";

import { linkBareAddresses } from "./bareLinks.ts";

it.each([
  [
    "Try files.example.dev/html/review/.",
    "Try [files.example.dev/html/review/](https://files.example.dev/html/review/).",
  ],
  [
    "(see app.example.com:8080/a?b=1)",
    "(see [app.example.com:8080/a?b=1](https://app.example.com:8080/a?b=1))",
  ],
])("links a bare address: %s", (text, linked) => {
  expect(linkBareAddresses(text)).toBe(linked);
});

it.each([
  "Already https://files.example.dev/x here",
  "A [link](files.example.dev/x) stays",
  "`files.example.dev/x` is code",
  "Read notes.md, src/main.ts and either/or",
  "Write to me@example.dev/x",
])("leaves alone: %s", (text) => {
  expect(linkBareAddresses(text)).toBe(text);
});
