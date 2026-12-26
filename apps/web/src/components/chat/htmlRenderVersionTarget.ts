import type { ThreadOpenAsk } from "@t3tools/contracts/threadAsks";
import type { HtmlRenderVersionEntry } from "@t3tools/shared/htmlRender";

/** A row of the loaded timeline, as far as pages go. */
interface TimelineRow {
  readonly kind?: string;
  /** A page's first version; its attachment id is the render id. */
  readonly htmlRender?: { readonly attachmentId: string };
  readonly versions?: ReadonlyArray<HtmlRenderVersionEntry>;
}

const isPageRow = (row: TimelineRow, renderId: string) =>
  row.kind === "html-render" && row.htmlRender?.attachmentId === renderId;

/** The row of the loaded timeline that can show this version of a page, or -1 when none can. */
export function htmlRenderVersionRow(
  rows: ReadonlyArray<TimelineRow>,
  renderId: string,
  attachmentId: string,
): number {
  return rows.findIndex(
    (row) =>
      isPageRow(row, renderId) &&
      (row.versions ?? []).some((version) => version.htmlRender.attachmentId === attachmentId),
  );
}

/**
 * The version a page ask's line shows and opens: the one the server paired with the ask's current
 * line (`source.attachmentId`), when the loaded timeline holds it. Null for a turn-end ask, and for
 * a page ask with no paired version in the timeline, whose line then offers no page.
 */
export function askPageVersion(
  ask: Pick<ThreadOpenAsk, "source">,
  rows: ReadonlyArray<TimelineRow>,
): { readonly renderId: string; readonly attachmentId: string; readonly title: string } | null {
  if (ask.source.type !== "page" || ask.source.attachmentId === undefined) return null;
  const { renderId, attachmentId } = ask.source;
  const row = rows.find((candidate) => isPageRow(candidate, renderId));
  const version = row?.versions?.find((entry) => entry.htmlRender.attachmentId === attachmentId);
  return version === undefined ? null : { renderId, attachmentId, title: version.htmlRender.title };
}
