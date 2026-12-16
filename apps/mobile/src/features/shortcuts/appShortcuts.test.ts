import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import type { RecentThreadShortcut } from "../../persistence/imperative";
import { buildShortcutActions, shortcutHref, withRecentThreadShortcut } from "./appShortcuts";

function thread(suffix: string, title = `Thread ${suffix}`): RecentThreadShortcut {
  return { environmentId: `env-${suffix}`, threadId: `thread-${suffix}`, title };
}

describe("withRecentThreadShortcut", () => {
  it("moves a reopened thread to the front without duplicating it", () => {
    const next = withRecentThreadShortcut([thread("a"), thread("b")], thread("b"));
    expect(next.map((entry) => entry.threadId)).toEqual(["thread-b", "thread-a"]);
  });
});

describe("buildShortcutActions", () => {
  it("deep-links threads with encoded route params", () => {
    const actions = buildShortcutActions(
      [{ environmentId: "env 1", threadId: "thread/2", title: "Spaced out" }],
      "android",
      mSource,
    );
    const hrefs = actions.map((action) => action.params?.href);
    expect(hrefs).toEqual(["/new", "/follow-ups/new", "/threads/env%201/thread%2F2"]);
    expect(actions.map(shortcutHref)).toEqual(hrefs);
    expect(actions[2]?.title).toBe("Spaced out");
  });
});

describe("shortcutHref", () => {
  it("accepts exactly the destinations shortcuts can produce", () => {
    expect(shortcutHref({ id: "x", title: "x", params: { href: "/new" } })).toBe("/new");
    expect(shortcutHref({ id: "x", title: "x", params: { href: "/follow-ups/new" } })).toBe(
      "/follow-ups/new",
    );
    expect(shortcutHref({ id: "x", title: "x", params: { href: "/threads/env-1/thread-2" } })).toBe(
      "/threads/env-1/thread-2",
    );
    expect(
      shortcutHref({ id: "x", title: "x", params: { href: "/threads/env%201/thread%2F2" } }),
    ).toBe("/threads/env%201/thread%2F2");
  });
});
