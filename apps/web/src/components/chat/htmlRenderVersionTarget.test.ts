import { RunId, ThreadAskId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { askPageVersion, htmlRenderVersionRow } from "./htmlRenderVersionTarget";

const version = (attachmentId: string, title = "Layouts") => ({
  itemId: `item-${attachmentId}`,
  htmlRender: { attachmentId, title, height: 300 },
});
// The loaded timeline holds the page's first two versions; v3 is listed but its call failed.
const rows = [
  { kind: "message" },
  {
    kind: "html-render",
    htmlRender: { attachmentId: "layouts" },
    versions: [version("layouts"), version("v2", "Layouts, second take")],
  },
];
const pageAsk = (attachmentId?: string) => ({
  id: ThreadAskId.make("page:layouts"),
  text: "Pick a layout",
  raisedAt: "2026-06-01T10:00:00.000Z",
  source: {
    type: "page" as const,
    renderId: "layouts",
    ...(attachmentId === undefined ? {} : { attachmentId }),
  },
});

describe("htmlRenderVersionRow", () => {
  it("finds the frame only when it can show the version", () => {
    // S61: clicking v3 in the Pages list opens the page dialog, never v1's or v2's frame.
    expect(htmlRenderVersionRow(rows, "layouts", "v2")).toBe(1);
    expect(htmlRenderVersionRow(rows, "layouts", "v3")).toBe(-1);
    expect(htmlRenderVersionRow(rows, "charts", "charts")).toBe(-1);
  });
});

describe("askPageVersion", () => {
  it("names only the version paired with the ask's line, when the timeline holds it", () => {
    // S60: the ask's line opens v2, whatever version the frame shows.
    expect(askPageVersion(pageAsk("v2"), rows)).toEqual({
      renderId: "layouts",
      attachmentId: "v2",
      title: "Layouts, second take",
    });
    // No version showed the current line yet, or the timeline lacks the one that did.
    expect(askPageVersion(pageAsk(), rows)).toBeNull();
    expect(askPageVersion(pageAsk("v3"), rows)).toBeNull();
    const turnEnd = { source: { type: "turn_end" as const, runId: RunId.make("run-1") } };
    expect(askPageVersion(turnEnd, rows)).toBeNull();
  });
});
