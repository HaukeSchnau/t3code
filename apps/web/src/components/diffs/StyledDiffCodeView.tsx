/* oxlint-disable eslint/no-restricted-imports -- This is the single styled adapter around Pierre's raw viewer. */
import {
  CodeView,
  type CodeViewHandle,
  type CodeViewProps,
  type ControlledCodeViewProps,
  type UncontrolledCodeViewProps,
} from "@pierre/diffs/react";
/* oxlint-enable eslint/no-restricted-imports */
import { useGT } from "gt-react";
import { type Ref, useEffect, useState } from "react";
import diffThemeCss from "~/lib/diffTheme.css?inline";
import diffLineLabelsCss from "./diffLineLabels.css?inline";
import { DiffTextSelection } from "./diffTextSelection";
import styledDiffCodeViewCss from "./styledDiffCodeView.css?inline";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { isScopedSelectAllEvent } from "../files/fileSurfaceChrome";
import { isEditableOrSearchTarget } from "../files/sourceSelection";

export const DIFF_VIEW_UNSAFE_CSS = diffThemeCss + "\n" + styledDiffCodeViewCss;

const codeViewCss = DIFF_VIEW_UNSAFE_CSS + "\n" + diffLineLabelsCss;

const SCREEN_READER_MAX_LINE_CHARS = 100_000;

/**
 * With an assistive app running, Chromium describes every row of a wrapped line before it paints:
 * a one-line file of 3 MB froze the window for 50 s. Such a line leaves a note on its number instead.
 */
export function useLongLineNotes(lineKinds: Readonly<Record<string, string>> = {}) {
  const gt = useGT();
  const note = gt`This line is too long for screen readers. Disable line wrapping to read it.`;
  return (container: HTMLElement) => {
    const pre = container.shadowRoot?.querySelector("pre");
    const wraps = pre?.dataset.overflow === "wrap";
    for (const line of pre?.querySelectorAll<HTMLElement>("[data-line]") ?? []) {
      const tooLong = wraps && (line.textContent?.length ?? 0) > SCREEN_READER_MAX_LINE_CHARS;
      // Rows are reused, so a line that is short again, or no longer wrapped, is given back.
      if (!tooLong && line.ariaHidden === null) continue;
      const hidden = tooLong ? "true" : null;
      if (line.ariaHidden !== hidden) line.ariaHidden = hidden;
      const kind = lineKinds[line.dataset.lineType ?? ""];
      const label = tooLong ? (kind ? `${kind}. ${note}` : note) : null;
      const number = line.parentElement?.previousElementSibling?.querySelector(
        `[data-line-index="${line.dataset.lineIndex}"]`,
      );
      if (!number || number.ariaLabel === label) continue;
      number.role = tooLong ? "note" : null;
      number.ariaLabel = label;
    }
  };
}

/**
 * Each file as its own rounded card, inset from the pane and spaced apart. The host element is
 * the file, so the card is drawn on it. The rim is a masked overlay above the file's own
 * backgrounds, so the card adds nothing to the item heights the viewer virtualizes against.
 * The declarations are important because the page's reset (margin, outline) outranks `:host`.
 */
const FILE_CARDS_UNSAFE_CSS = `
:host {
  position: relative !important;
  /* The scroller keeps a stable scrollbar gutter on the right; the card ends 16px from the
     pane edge on both sides, the toolbar's trailing glyph line. */
  margin-inline: 16px calc(16px - var(--app-scrollbar-width)) !important;
  border-radius: 12px !important;
  overflow: clip !important;
  box-shadow: var(--tooltip-shadow) !important;
}
:host::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 10;
  pointer-events: none;
  border-radius: inherit;
  padding: 1px;
  background: var(--popover-rim);
  mask:
    linear-gradient(#000 0 0) content-box exclude,
    linear-gradient(#000 0 0);
}
/* The flush list's hover edge cue would be cut by the card's rounded corner. */
[data-diffs-header]:hover {
  box-shadow: none !important;
}`;

const FILE_CARDS_GAP = 8;

// Under a pane header the viewer scrolls under, its first file starts at the header's foot.
const renderTopInset = () => <div aria-hidden className="h-[var(--surface-top-inset,0px)]" />;

/**
 * The viewer's handle, with start-aligned scroll targets landing at the foot of that header:
 * index.css gives the viewer its height as scroll-padding-top, which Pierre's own scrolling
 * does not read.
 */
function withTopInsetScroll<LAnnotation>(
  handle: CodeViewHandle<LAnnotation, undefined>,
): CodeViewHandle<LAnnotation, undefined> {
  return {
    ...handle,
    scrollTo: (target) => {
      const root = handle.getInstance()?.getContainerElement();
      const inset = root ? Number.parseFloat(getComputedStyle(root).scrollPaddingTop) || 0 : 0;
      handle.scrollTo(
        inset > 0 &&
          target.type !== "position" &&
          target.align !== "center" &&
          target.align !== "end"
          ? { ...target, offset: (target.offset ?? 0) + inset }
          : target,
      );
    },
  };
}

function assignViewerRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

export type StyledDiffCodeViewOptions<LAnnotation> = Omit<
  NonNullable<CodeViewProps<LAnnotation, undefined>["options"]>,
  "unsafeCSS" | "itemMetrics" | "layout"
>;

type StyledDiffCodeViewProps<LAnnotation> = (
  | Omit<ControlledCodeViewProps<LAnnotation, undefined>, "options">
  | Omit<UncontrolledCodeViewProps<LAnnotation, undefined>, "options">
) & {
  readonly options?: StyledDiffCodeViewOptions<LAnnotation>;
  readonly viewerRef?: Ref<CodeViewHandle<LAnnotation, undefined>>;
  readonly unsafeCSSExtra?: string;
  /** "cards" draws each file as an inset card; the default runs files edge to edge. */
  readonly surface?: "flush" | "cards";
};

export function StyledDiffCodeView<LAnnotation = undefined>({
  options,
  viewerRef,
  className,
  unsafeCSSExtra,
  surface = "flush",
  ...props
}: StyledDiffCodeViewProps<LAnnotation>) {
  const gt = useGT();
  const removed = gt({ context: "diff line, read by screen readers" })`Removed`;
  const added = gt({ context: "diff line, read by screen readers" })`Added`;
  const noteLongLines = useLongLineNotes({ "change-deletion": removed, "change-addition": added });
  // Typed once for files and once for diffs, and a wrapper is called with either.
  const onPostRender = options?.onPostRender as ((...args: unknown[]) => unknown) | undefined;
  const [selection] = useState(() => new DiffTextSelection<LAnnotation>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the document listeners a press added
  useEffect(() => () => selection.stop(), [selection]);
  const cards = surface === "cards";
  const handleRef = (handle: CodeViewHandle<LAnnotation, undefined> | null) =>
    assignViewerRef(viewerRef, handle && withTopInsetScroll(handle));
  const unsafeCSS = [codeViewCss, cards ? FILE_CARDS_UNSAFE_CSS : null, unsafeCSSExtra]
    .filter(Boolean)
    .join("\n");
  const { renderHeaderMetadata } = props;
  return (
    <div
      className="contents"
      onKeyDown={(event) => {
        if (!isScopedSelectAllEvent(event) || isEditableOrSearchTarget(event.nativeEvent)) return;
        if (selection.selectAll(event.currentTarget)) event.preventDefault();
      }}
      onPointerDown={(event) => selection.press(event.currentTarget, event.nativeEvent)}
    >
      <DiffWorkerPoolProvider>
        <CodeView<LAnnotation>
          {...props}
          style={{
            ...props.style,
            ["--diff-removed-label" as string]: JSON.stringify(removed),
            ["--diff-added-label" as string]: JSON.stringify(added),
          }}
          {...(renderHeaderMetadata
            ? {
                // The header's end: a pane resizing in a slide carries it with its right edge.
                renderHeaderMetadata: (...args: Parameters<typeof renderHeaderMetadata>) => {
                  const metadata = renderHeaderMetadata(...args);
                  return metadata === null ? null : (
                    <span data-sidebar-slide-track="end" className="inline-flex">
                      {metadata}
                    </span>
                  );
                },
              }
            : {})}
          renderCodeViewHeader={props.renderCodeViewHeader ?? renderTopInset}
          {...(viewerRef ? { ref: handleRef } : {})}
          className={
            className
              ? `diff-render-surface [--code-background:var(--code-surface)] outline-none ${className}`
              : "diff-render-surface [--code-background:var(--code-surface)] outline-none"
          }
          options={{
            ...options,
            onPostRender: (container, instance, phase) => {
              noteLongLines(container);
              if ("fileDiff" in instance) selection.onPostRender(container, instance, phase);
              return onPostRender?.(container, instance, phase);
            },
            unsafeCSS,
            itemMetrics: {
              diffHeaderHeight: 32,
              hunkSeparatorHeight: 24,
              // Zero both spacing and paddingTop; Pierre's expanded-file fallback otherwise adds an 8px header
              // gap.
              spacing: 0,
              paddingTop: 0,
              // Include Pierre's 8px --diffs-gap-fallback in metrics or each expanded file loses a scrollable
              // row.
              paddingBottom: 8,
            },
            layout: cards
              ? { paddingTop: FILE_CARDS_GAP, paddingBottom: FILE_CARDS_GAP, gap: FILE_CARDS_GAP }
              : { paddingTop: 0, paddingBottom: 0, gap: 0 },
          }}
        />
      </DiffWorkerPoolProvider>
    </div>
  );
}
