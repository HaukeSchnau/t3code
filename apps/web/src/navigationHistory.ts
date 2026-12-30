import type { RouterHistory } from "@tanstack/react-router";
import { useSyncExternalStore } from "react";

import { isElectron } from "./env";

// TanStack stamps __TSR_index; sessionStorage tracks the furthest entry for forward navigation.
// Pushing truncates forward history. Reloads retain it; fresh page loads reset it.
// Restamp entries after raw history writes, such as stripping a pairing token, lose the router index.
const FURTHEST_INDEX_STORAGE_KEY = "t3code:navigation-furthest-index";

export type HistoryDirection = "back" | "forward";

let currentIndex = 0;
let furthestIndex = 0;
const listeners = new Set<() => void>();

function readStampedIndex(state: { __TSR_index?: unknown } | null | undefined): number | null {
  const index = state?.__TSR_index;
  return typeof index === "number" && Number.isInteger(index) && index >= 0 ? index : null;
}

// Writes the index into the current entry. The router's patched replaceState
// re-reads the location, so its next push counts from this index.
function stampCurrentEntry(index: number) {
  const state = window.history.state as Record<string, unknown> | null;
  if (readStampedIndex(state) === index) return;
  const key =
    typeof state?.__TSR_key === "string" ? state.__TSR_key : Math.random().toString(36).slice(2, 7);
  window.history.replaceState({ ...state, key, __TSR_key: key, __TSR_index: index }, "");
}

function readStoredFurthestIndex(): number {
  try {
    const stored = Number(window.sessionStorage.getItem(FURTHEST_INDEX_STORAGE_KEY));
    return Number.isInteger(stored) && stored > 0 ? stored : 0;
  } catch {
    return 0;
  }
}

function writeStoredFurthestIndex(index: number) {
  try {
    window.sessionStorage.setItem(FURTHEST_INDEX_STORAGE_KEY, String(index));
  } catch {
    // Without storage, forward stays available only until the next reload.
  }
}

// A "navigate" load is a new history entry, so nothing sits past it.
function isFreshHistoryEntry(): boolean {
  const [entry] = performance.getEntriesByType("navigation");
  return !entry || !("type" in entry) || entry.type === "navigate";
}

/** Starts tracking at boot, before the first route navigation. */
export function trackNavigationHistory(history: RouterHistory): () => void {
  const bootIndex = readStampedIndex(history.location.state);
  currentIndex = bootIndex ?? 0;
  if (bootIndex === null) stampCurrentEntry(0);
  furthestIndex =
    bootIndex === null || isFreshHistoryEntry()
      ? currentIndex
      : Math.max(currentIndex, readStoredFurthestIndex());
  writeStoredFurthestIndex(furthestIndex);

  return history.subscribe(({ action }) => {
    const stamped = readStampedIndex(history.location.state);
    // A push always lands one past the current entry, and a replace keeps it.
    // An entry that says otherwise was written around the router.
    const expected =
      action.type === "PUSH" ? currentIndex + 1 : action.type === "REPLACE" ? currentIndex : null;
    const nextIndex = expected ?? stamped ?? currentIndex;
    if (stamped !== nextIndex) {
      // Router pushes reach window.history in a microtask; stamp after them.
      queueMicrotask(() => stampCurrentEntry(nextIndex));
    }
    const nextFurthestIndex =
      action.type === "PUSH" ? nextIndex : Math.max(furthestIndex, nextIndex);
    if (nextIndex === currentIndex && nextFurthestIndex === furthestIndex) return;
    currentIndex = nextIndex;
    if (nextFurthestIndex !== furthestIndex) {
      furthestIndex = nextFurthestIndex;
      writeStoredFurthestIndex(furthestIndex);
    }
    for (const listener of listeners) listener();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function canNavigateHistory(direction: HistoryDirection): boolean {
  return direction === "back" ? currentIndex > 0 : currentIndex < furthestIndex;
}

/** Moves still under way: the page they should end on, and how many have not landed yet. */
interface PendingMoves {
  index: number;
  outstanding: number;
}
// Quick presses count from where the last one leads, not from the page still shown.
let pendingMoves: PendingMoves | null = null;

// A move to another document never settles here, and Back can restore this one from cache.
const forgetPendingMoves = () => {
  pendingMoves = null;
};

function traverseToIndex(index: number): NavigationResult | null {
  const { navigation } = window;
  const offset = index - (navigation.currentEntry?.index ?? Number.NaN);
  // Usually one step, which needs no copy of the whole entry list.
  if (offset === -1) return navigation.canGoBack ? navigation.back() : null;
  if (offset === 1) return navigation.canGoForward ? navigation.forward() : null;
  const entry = navigation.entries()[index];
  return entry ? navigation.traverseTo(entry.key) : null;
}

function trackMove(moves: PendingMoves, { committed, finished }: NavigationResult) {
  moves.outstanding += 1;
  const settle = (landed: NavigationHistoryEntry | null) => {
    moves.outstanding -= 1;
    if (pendingMoves !== moves || moves.outstanding > 0) return;
    // Going back to a page whose move is still under way joins that move, so a later one can win.
    // Any other navigation since then is newer than these presses and keeps its page.
    const correction =
      landed && landed === window.navigation.currentEntry && landed.index !== moves.index
        ? traverseToIndex(moves.index)
        : null;
    if (correction) trackMove(moves, correction);
    else pendingMoves = null;
  };
  // Both reject when another navigation replaces this one.
  committed?.then(settle, () => settle(null));
  finished?.catch(() => undefined);
}

/**
 * `window.history` also steps through the pages an embedded HTML file visited, so a link followed
 * in one would use up a step. The Navigation API only moves between the app's own pages. Returns
 * false when it knows no page that far away.
 */
function moveThroughAppPages(delta: number): boolean {
  if (!("navigation" in window)) return false;
  const from = pendingMoves?.index ?? window.navigation.currentEntry?.index ?? Number.NaN;
  const result = traverseToIndex(from + delta);
  if (!result) return false;
  pendingMoves ??= { index: from, outstanding: 0 };
  pendingMoves.index = from + delta;
  window.addEventListener("pageshow", forgetPendingMoves, { once: true });
  trackMove(pendingMoves, result);
  return true;
}

/** Moves one app entry back or forward; never past the app's first or last entry. */
export function navigateHistory(direction: HistoryDirection): boolean {
  if (!canNavigateHistory(direction)) return false;
  if (moveThroughAppPages(direction === "back" ? -1 : 1)) return true;
  // Browsers without the Navigation API still step through embedded pages.
  if (isElectron) return false;
  if (direction === "back") window.history.back();
  else window.history.forward();
  return true;
}

/** Makes the router count its steps in the app's own pages, as its history indexes do. */
export function skipEmbeddedPages(history: RouterHistory): RouterHistory {
  const { go, back, forward } = history;
  history.go = (delta, options) => {
    if (!moveThroughAppPages(delta)) go(delta, options);
  };
  history.back = (options) => {
    if (!moveThroughAppPages(-1)) back(options);
  };
  history.forward = (options) => {
    if (!moveThroughAppPages(1)) forward(options);
  };
  return history;
}

export function useCanNavigateHistory(direction: HistoryDirection): boolean {
  return useSyncExternalStore(subscribe, () => canNavigateHistory(direction));
}
