import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextId } from "@t3tools/contracts/composerContext";
import { ThreadAskId } from "@t3tools/contracts/baseSchemas";
import { type AskReplyContextRecord } from "@t3tools/contracts/composerContext";
import { askReplyMessage } from "@t3tools/shared/composerContextReferences";
import {
  ENRICHED_INLINE_FILE_LINK_REGEX,
  threadChipTargets,
  enrichedContextLinkPresentation,
  enrichedFollowUpLinkPresentation,
  enrichedLinkUrl,
  ENRICHED_INLINE_CODE_LINK_REGEX,
} from "./enrichedLinkPresentation";
import type { MessageResolver } from "../i18n/messages";
import { markdownForNativeRendering } from "./markdownDocument";

describe("Enriched link presentation", () => {
  it("recognizes file-shaped code without turning commands or URLs into links", () => {
    for (const path of [
      "src/app.tsx",
      "./README.md",
      "/tmp/report.md",
      "C:\\repo\\app.tsx",
      "app.tsx:12:3",
      "src/http.ts:42-64",
      "http.ts:42-64",
      "src/a.ts#L10-L20",
      "a.ts#L10-L20",
      "app/(auth)/login/page.tsx",
      "src/routes/[id]/+page.svelte",
      "app/routes/posts.$id.tsx",
      "node_modules/@scope/pkg/index.js",
      "+page.svelte:42",
      "[id].tsx:10:2",
      "posts.$id.tsx:18-24",
      "(auth).tsx:5",
    ]) {
      expect(ENRICHED_INLINE_FILE_LINK_REGEX.test(path), path).toBe(true);
    }
    for (const text of [
      "npm run dev",
      "port:3000",
      "port:3000-3010",
      "TODO:12",
      "example.com",
      "https://example.com/app.tsx",
      "x + y",
      "README.md",
      "Dockerfile",
      "docker/Dockerfiles",
      "/app/settings",
      "src/a.ts#section",
      "src/a.ts#L10-L20-extra",
      "me@example.com:80",
      "+page.svelte",
    ]) {
      expect(ENRICHED_INLINE_FILE_LINK_REGEX.test(text), text).toBe(false);
    }
  });

  it("links URLs wrapped in inline code, opening bare hosts over HTTPS", () => {
    const opened = (span: string) =>
      ENRICHED_INLINE_CODE_LINK_REGEX.test(span) ? enrichedLinkUrl(span) : null;
    expect(opened("https://files.schnau.dev/schnipsel-app/")).toBe(
      "https://files.schnau.dev/schnipsel-app/",
    );
    expect(opened("files.schnau.dev")).toBe("https://files.schnau.dev/");
    expect(opened("src/app.tsx:12")).toBe("src/app.tsx:12");
    expect(opened("index.ts")).toBeNull();
    expect(opened("node.meta")).toBeNull();
  });

  it("rewrites URL code spans into links before native rendering, leaving identifiers as code", () => {
    expect(
      markdownForNativeRendering(
        "Open `files.schnau.dev` from `node.meta`, not:\n\n```\nhttps://example.com\n```",
        ENRICHED_INLINE_CODE_LINK_REGEX,
      ),
    ).toBe(
      "Open [files.schnau.dev](<files.schnau.dev>) from `node.meta`, not:\n\n```\nhttps://example.com\n```",
    );
  });

  it("labels follow-up chips with the status in the UI language", () => {
    const resolve = ((message: string) => `<${message}>`) as MessageResolver;
    expect(
      enrichedFollowUpLinkPresentation(
        { state: "found", title: "Ship it", status: "done" },
        resolve,
      )?.label,
    ).toBe("Ship it · <Done>");
  });

  it("labels a reply sent from an ask, and says when the ask had ended before it arrived", () => {
    const { text, context } = askReplyMessage(
      { id: ThreadAskId.make("ask-1"), text: "Ship the fix?" },
      "Yes",
    );
    const href = /\]\(([^)]+)\)/.exec(text)?.[1] ?? "";
    const record = context.records[0] as AskReplyContextRecord;
    const label = (status?: AskReplyContextRecord["status"]) =>
      enrichedContextLinkPresentation(href, [{ ...record, ...(status ? { status } : {}) }])?.label;
    expect(label()).toBe("Re: Ship the fix?");
    expect(label("open")).toBe("Re: Ship the fix?");
    expect(label("replaced")).toBe("Older ask: Ship the fix?");
    expect(label("missing")).toBe("Older ask: Ship the fix?");
  });

  it("finds each linked thread once and resolves thread records to their own environment", () => {
    const here = "env-here" as EnvironmentId;
    const there = "env-there" as EnvironmentId;
    expect(
      threadChipTargets(
        here,
        "See [A](t3-thread://v1/thread_a), [A again](t3-thread://v1/thread_a), [B](t3-thread://v1/thread_b) and [D](t3-thread://v2/env-there/thread_d).",
        [
          {
            version: 1,
            contextId: "thr1" as ComposerContextId,
            kind: "thread",
            label: "C",
            environmentId: there,
            threadId: "thread_c" as ThreadId,
            title: "C",
          },
        ],
      ),
    ).toEqual([
      { href: "t3-thread://v1/thread_a", environmentId: here, threadId: "thread_a", link: true },
      { href: "t3-thread://v1/thread_b", environmentId: here, threadId: "thread_b", link: true },
      {
        href: "t3-thread://v2/env-there/thread_d",
        environmentId: there,
        threadId: "thread_d",
        link: true,
      },
      {
        href: "t3-context://v1/thread/thr1",
        environmentId: there,
        threadId: "thread_c",
        link: false,
      },
    ]);
    expect(threadChipTargets(here, "No links here.")).toEqual([]);
  });
});
