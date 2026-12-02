import { ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";

import { openCodeToolOutput, openCodeToolTurnItem } from "./toolItems.ts";

const runningItem = {
  id: TurnItemId.make("item"),
  threadId: ThreadId.make("thread"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "running" as const,
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe(0),
};

const patchText = [
  "*** Begin Patch",
  "*** Update File: src/a.ts",
  "@@",
  "-a",
  "+b",
  "*** Update File: src/old.ts",
  "*** Move to: src/new.ts",
  "*** Add File: src/c.ts",
  "+c",
  "*** Delete File: src/d.ts",
  "*** End Patch",
].join("\n");

describe("openCodeToolOutput", () => {
  it("preserves inline raster file content and leaves other files unserved", () => {
    const output = openCodeToolOutput("Preview complete", [
      { uri: "https://example.com/preview.png", mime: "image/png" },
      { uri: "file:///tmp/preview.png", mime: "image/png" },
      { uri: "data:image/svg+xml;base64,AAAA", mime: "image/svg+xml" },
      { uri: "data:image/png;base64,AAAA", mime: "image/jpeg" },
      { uri: "data:image/png;base64,", mime: "image/png" },
      { uri: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png" },
    ]);
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "iVBORw0KGgo=" }]);
    expect(output).toEqual({
      content: [
        { type: "text", text: "Preview complete" },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      ],
    });
    expect(openCodeToolOutput("Text result")).toBe("Text result");
    const oversized = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const bounded = openCodeToolOutput(
      "Preview complete",
      Array.from({ length: MAX_TOOL_OUTPUT_IMAGES + 2 }, (_, index) => ({
        uri: `data:image/png;base64,${index === 0 ? oversized : "AQ=="}`,
        mime: "image/png",
      })),
    );
    expect(typeof bounded === "object" ? bounded.content.length : 0).toBe(
      MAX_TOOL_OUTPUT_IMAGES + 1,
    );
    const images = toolOutputImages(bounded);
    expect(images[0]?.data?.length).toBe(oversized.length);
    expect(images[1]?.data).toBe("AQ==");
  });
});

describe("openCodeToolTurnItem", () => {
  it.each([
    {
      name: "deletion",
      toolName: "edit",
      input: { oldString: "old\n", newString: "", newText: "fallback" },
      expected: { oldStr: "old\n", newStr: "" },
    },
    {
      name: "whitespace replacement",
      toolName: "edit",
      input: { oldString: " \t", newString: "\n\t" },
      expected: { oldStr: " \t", newStr: "\n\t" },
    },
    {
      name: "empty write",
      toolName: "write",
      input: { content: "" },
      expected: { newStr: "" },
    },
  ])("preserves exact file content for $name", ({ toolName, input, expected }) => {
    const item = openCodeToolTurnItem(
      {
        id: TurnItemId.make("tool-item"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: toolName,
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-11-04T00:00:00Z"),
      },
      {
        name: toolName,
        input: { filePath: "src/index.ts", ...input },
        output: undefined,
        completedMetadata: undefined,
      },
    );
    expect(item).toMatchObject({ type: "file_change", fileName: "src/index.ts", ...expected });
  });

  it("names every file of a running apply_patch from its headers", () => {
    const item = openCodeToolTurnItem(runningItem, {
      name: "apply_patch",
      input: { patchText },
      output: undefined,
      completedMetadata: undefined,
    });
    expect(item).toMatchObject({
      fileName: "src/a.ts",
      changes: [
        { operation: "update", path: "src/a.ts" },
        { operation: "move", path: "src/new.ts", oldPath: "src/old.ts" },
        { operation: "add", path: "src/c.ts" },
        { operation: "delete", path: "src/d.ts" },
      ],
    });
  });

  it("prefers the finished apply_patch metadata", () => {
    const item = openCodeToolTurnItem(runningItem, {
      name: "apply_patch",
      input: { patchText },
      output: "Success.",
      completedMetadata: {
        diff: "diff",
        files: [
          { filePath: "/w/src/a.ts", relativePath: "src/a.ts", type: "update" },
          {
            filePath: "/w/src/old.ts",
            relativePath: "src/new.ts",
            type: "move",
            movePath: "/w/src/new.ts",
          },
        ],
      },
    });
    expect(item).toMatchObject({
      fileName: "/w/src/a.ts",
      changes: [
        { operation: "update", path: "/w/src/a.ts" },
        { operation: "move", path: "/w/src/new.ts", oldPath: "/w/src/old.ts" },
      ],
    });
  });

  it("reports the bash workdir as the command cwd", () => {
    const item = openCodeToolTurnItem(runningItem, {
      name: "bash",
      input: { command: "ls", workdir: "/w/sub" },
      output: undefined,
      completedMetadata: undefined,
    });
    expect(item).toMatchObject({ type: "command_execution", input: "ls", cwd: "/w/sub" });
  });

  it.each([
    { names: ["first", "second"], listed: true },
    { names: ["first"], listed: false },
  ])("names the files an apply_patch added: $names", ({ names, listed }) => {
    const patch = (name: string) =>
      `Index: /workspace/${name}.txt\n${"=".repeat(67)}\n--- /workspace/${name}.txt\n+++ /workspace/${name}.txt\n@@ -0,0 +1,1 @@\n+${name}\n`;
    const diff = `${names.map(patch).join("\n")}\n`;
    const item = openCodeToolTurnItem(
      {
        id: TurnItemId.make("patch-item"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: "apply_patch",
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-11-04T00:00:00Z"),
      },
      // Captured from OpenCode 1.19.4.
      {
        name: "apply_patch",
        input: { patchText: names.map((name) => `*** Add File: ${name}.txt\n+${name}`).join("\n") },
        output: "Success. Updated the following files",
        completedMetadata: {
          diff,
          files: names.map((name) => ({ filePath: `/workspace/${name}.txt`, type: "add" })),
        },
      },
    );
    const changes = names.map((name) => ({ operation: "add", path: `/workspace/${name}.txt` }));
    expect(item).toMatchObject({ fileName: "/workspace/first.txt", diffStr: diff });
    expect(item.type === "file_change" && item.changes).toEqual(listed ? changes : undefined);
  });

  it("splits grep output into one result per matched line", () => {
    const item = openCodeToolTurnItem(
      {
        id: TurnItemId.make("grep-item"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: "grep",
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-11-04T00:00:00Z"),
      },
      {
        name: "grep",
        input: { pattern: "export const \\w+", path: "/repo/src" },
        // Captured from OpenCode 2.4.1.
        output:
          'Found 2 matches\n/repo/src/one.ts:\n  Line 1: export const heading = "intro";\n\n\n/repo/src/two.ts:\n  Line 1: export const second = 2;',
        completedMetadata: undefined,
      },
    );
    expect(item).toMatchObject({
      type: "file_search",
      pattern: "export const \\w+",
      results: [
        { fileName: "/repo/src/one.ts", line: 1, preview: 'export const heading = "intro";' },
        { fileName: "/repo/src/two.ts", line: 1, preview: "export const second = 2;" },
      ],
    });
  });

  it("keeps glob paths that look like grep matches", () => {
    const item = openCodeToolTurnItem(
      {
        id: TurnItemId.make("glob-item"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: "glob",
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-11-04T00:00:00Z"),
      },
      {
        name: "glob",
        input: { pattern: "*.ts", path: "/workspace/src" },
        // Captured from OpenCode 1.19.4.
        output: "/workspace/src/index.ts\n/workspace/src/rules:12:strict.ts",
        completedMetadata: { count: 2, truncated: false },
      },
    );
    expect(item).toMatchObject({
      type: "file_search",
      title: "Searched files *.ts in src",
      results: [
        {
          fileName: "/workspace/src",
          preview: "/workspace/src/index.ts\n/workspace/src/rules:12:strict.ts",
        },
      ],
    });
  });

  it.each([
    { toolName: "grep", field: "preview" },
    { toolName: "websearch", field: "snippet" },
  ])("keeps the $toolName preview clip on a whole character", ({ toolName, field }) => {
    const item = openCodeToolTurnItem(
      {
        id: TurnItemId.make("search-item"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: toolName,
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-11-04T00:00:00Z"),
      },
      {
        name: toolName,
        input: { query: "example" },
        output: `${"a".repeat(7_999)}😀a`,
        completedMetadata: undefined,
      },
    );
    expect(item).toMatchObject({ results: [{ [field]: "a".repeat(7_999) }] });
  });
});
