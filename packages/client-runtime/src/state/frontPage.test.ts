import type { ThreadFrontPage } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { threadViewChoice, type ThreadViewChoice } from "./frontPage.ts";

const page = (seenAt: string | null) =>
  ({ renderId: "status", attachmentId: "status-1", seenAt }) as ThreadFrontPage;
const NEW = page(null);
const SEEN = page("2026-12-25T21:00:00.000Z");

/** The views an app shows as it learns more about one open thread. */
function views(
  ...steps: ReadonlyArray<{
    readonly threadKey?: string;
    readonly frontPage?: ThreadFrontPage | null;
    readonly messageLink?: string;
    readonly live?: boolean;
  }>
) {
  let choice: ThreadViewChoice | null = null;
  return steps.map(({ threadKey = "a", frontPage = null, messageLink = null, live = true }) => {
    choice = threadViewChoice(choice, { threadKey, frontPage, messageLink, live });
    return choice.view;
  });
}

it("opens a thread on its front page only while that is new to the user", () => {
  expect(views({ frontPage: NEW }, { frontPage: SEEN })).toEqual(["page", "page"]);
  expect(views({ frontPage: SEEN }, { frontPage: NEW })).toEqual(["chat", "chat"]);
  expect(views({ frontPage: SEEN }, { threadKey: "b" }, { frontPage: NEW })).toEqual([
    "chat",
    "chat",
    "page",
  ]);
});

it("decides again when the server answers an app that started from its cache", () => {
  const cached = { live: false } as const;
  expect(views(cached, { ...cached, frontPage: NEW })).toEqual(["chat", "page"]);
  expect(views(cached, { frontPage: NEW }, { frontPage: SEEN })).toEqual(["chat", "page", "page"]);
  expect(views({ ...cached, frontPage: NEW }, { ...cached, frontPage: SEEN })).toEqual([
    "page",
    "page",
  ]);
  expect(views(cached, {}, { frontPage: NEW })).toEqual(["chat", "chat", "chat"]);
});

it("shows the conversation for a link to a message, also in an open thread", () => {
  expect(views({ frontPage: NEW, messageLink: "1" }, { frontPage: NEW })).toEqual(["chat", "chat"]);
  expect(views({ frontPage: NEW }, { frontPage: NEW, messageLink: "1" })).toEqual(["page", "chat"]);
});
