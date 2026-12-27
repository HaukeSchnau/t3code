import { createFileRoute } from "@tanstack/react-router";

import { TriagePage } from "../components/needsYou/TriagePage";

export const Route = createFileRoute("/_chat/triage")({
  /** `all`: opened from a summary, which named threads whatever the list's filters hide. */
  validateSearch: (search: Record<string, unknown>): { all?: true } =>
    search.all === true ? { all: true } : {},
  component: TriagePage,
});
