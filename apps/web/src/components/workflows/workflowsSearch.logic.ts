import { graphemePrefix } from "@t3tools/shared/graphemes";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { readWorkflowPane, type WorkflowPaneState } from "./workflowPane.logic";

export interface WorkflowsSearch extends WorkflowPaneState {
  readonly env?: string | undefined;
  readonly run?: string | undefined;
  /** Show the definition files instead of the runs: one server's, every server's, or `file` in the editor. */
  readonly definitions?: boolean | "all";
  readonly file?: string | undefined;
  /** Only what needs you, worked through as a queue, instead of every run. */
  readonly view?: "queue";
  /** The picked question's run shows in place of the question. */
  readonly detail?: "run";
}

const PARAM_MAX = 200;

const sliceParam = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  let sliced = value;
  if (value.length > PARAM_MAX) {
    let end = graphemePrefix(value, PARAM_MAX).length;
    // A blank whole-cluster prefix falls back to the code-point cut, so a nonblank explicit env stays explicit.
    if (!value.slice(0, end).trim()) {
      end = splitsSurrogatePair(value, PARAM_MAX) ? PARAM_MAX - 1 : PARAM_MAX;
    }
    sliced = value.slice(0, end);
  }
  return sliced.trim() ? sliced : undefined;
};

export function workflowsSearchFromUrl(raw: Record<string, unknown>): WorkflowsSearch {
  return {
    // Always set so a number or blank in the URL cannot fall through from the unvalidated search.
    env: sliceParam(raw.env),
    run: sliceParam(raw.run),
    ...readWorkflowPane(raw.pane, raw.tab),
    ...(raw.view === "queue" ? { view: "queue" as const } : {}),
    ...(raw.view === "queue" && raw.detail === "run" ? { detail: "run" as const } : {}),
    ...(raw.definitions === "all"
      ? { definitions: "all" as const }
      : raw.definitions === true || raw.definitions === "true"
        ? { definitions: true }
        : {}),
    // Kept whole: a cut name would open, and save over, a different file.
    file: typeof raw.file === "string" && raw.file.trim() ? raw.file : undefined,
  };
}
