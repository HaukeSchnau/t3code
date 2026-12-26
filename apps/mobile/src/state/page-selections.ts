import { makePageSelectionStore } from "@t3tools/client-runtime/state/page-selections";

/** What the user selected on pages and has not sent. T3's bar sends it (patches/front-page.md). */
export const pageSelectionStore = makePageSelectionStore();
