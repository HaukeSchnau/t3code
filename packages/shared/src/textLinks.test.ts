import { expect, it } from "vite-plus/test";

import { splitTextLinks } from "./textLinks.ts";

const links = (text: string) =>
  splitTextLinks(text).flatMap((part) => (part.href === null ? [] : [[part.text, part.href]]));

it.each([
  ["Try files.example.dev/html/x/.", "files.example.dev/html/x/"],
  ["(see app.example.com:8080/a?b=1)", "app.example.com:8080/a?b=1"],
  ["Is example.com up?", "example.com"],
  ["Prüfe büro.de/x bitte", "büro.de/x"],
  ["Open über.dev/path", "über.dev/path"],
  ["Siehe „example.eu/x“.", "example.eu/x"],
  ["en.wikipedia.org/wiki/Foo_(bar)", "en.wikipedia.org/wiki/Foo_(bar)"],
])("links a bare address: %s", (text, address) => {
  expect(links(text)).toEqual([[address, `https://${address}`]]);
  expect(
    splitTextLinks(text)
      .map((part) => part.text)
      .join(""),
  ).toBe(text);
});

it.each([
  ["At (https://example.dev/x), now", "https://example.dev/x"],
  ["https://en.wikipedia.org/wiki/Foo_(bar)", "https://en.wikipedia.org/wiki/Foo_(bar)"],
  ["[https://example.com/x]", "https://example.com/x"],
  ["{https://example.com/y}", "https://example.com/y"],
  ["(see https://example.com/x.)", "https://example.com/x"],
  ["(https://example.com/foo(bar))", "https://example.com/foo(bar)"],
  ["Run `https://example.com/x`, then", "https://example.com/x"],
  ["**https://example.com/x**", "https://example.com/x"],
  ["https://example.com/x\\", "https://example.com/x"],
  ["请看 https://example.com/x。", "https://example.com/x"],
  ["url=http://m1:5173/a*b*c", "http://m1:5173/a*b*c"],
  ["Look at HTTPS://Example.app/X", "HTTPS://Example.app/X"],
  ["Siehe „https://example.com/x.“", "https://example.com/x"],
  ["See “https://example.com/x?”", "https://example.com/x"],
  ["Check `https://example.com/x.`", "https://example.com/x"],
  ["Check **https://example.com/x.**", "https://example.com/x"],
  ["See (https://example.com/x)`", "https://example.com/x"],
  ["[Open example.com/x](https://other.com/y)", "https://other.com/y"],
  ["[https://example.com/x][ref]", "https://example.com/x"],
  ["See https://example.com/x—not the old one", "https://example.com/x"],
  ["~~https://example.com/~old~~", "https://example.com/~old"],
  ["|https://example.com/x|", "https://example.com/x"],
])("links an address with a web scheme: %s", (text, address) => {
  expect(links(text)).toEqual([[address, address]]);
});

it.each([
  "Read notes.md, src/main.ts, either/or, and me@example.dev/x",
  "Compare foo.ts/bar.ts",
  "Check README.md/AGENTS.md",
  "package.json/tsconfig.json",
  "MyApp.xcodeproj/project.pbxproj",
  "MyApp.app/Contents/Info.plist",
  "sites.enabled/default",
  "apps.mobile/src/index.ts",
  "req.body/res.json",
  "Date.now/1000",
  "Thread.Ask/Dismiss",
  "System.IO/x",
  "state.sqlite/wal",
  "src/foo.io/x",
  "foo.dev()",
  "Run javascript:alert.com/x",
  "Open mailto:example.com/x",
  "Open data:text/html,example.com/x",
  "ftp://example.com/x",
  "ssh://git.example.dev/a",
  "github:org.dev/repo",
  "Use foo+bar.com/baz",
  "Empty https://. or https://) here",
  "Check https://`foo`",
  "Check https://“quote”",
  "Check https://。",
  "Check https://***",
  "Check https://|",
])("leaves the rest as text: %s", (text) => {
  expect(splitTextLinks(text)).toEqual([{ start: 0, text, href: null }]);
});

it("links both addresses of a Markdown link", () => {
  expect(links("[https://example.com/x](https://example.com/y)")).toEqual([
    ["https://example.com/x", "https://example.com/x"],
    ["https://example.com/y", "https://example.com/y"],
  ]);
});
