// @effect-diagnostics globalTimers:off - The badge refreshes on plain timers outside an Effect runtime.
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadsNeedingYou } from "@t3tools/client-runtime/state/thread-inbox";
import { threadMovedAway } from "@t3tools/client-runtime/state/thread-moves";
import { isListedThreadLineage } from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import type { AtomRegistry } from "effect/reactivity";
import { AppState, Platform } from "react-native";

import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import { agentAwarenessEnvironmentIds } from "./remoteRegistration";

/** Thread changes come in bursts while agents work; one read covers a burst. */
const READ_DELAY_MS = 2_000;

/**
 * The threads that need the user across the paired environments, each once, as the server that
 * sums them counts: a thread that moved keeps its id, and the host it left no longer counts it.
 */
export function threadsNeedingYouCount(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  now: string,
): number {
  const listed = threads.filter(
    (thread) => isListedThreadLineage(thread.lineage) && !threadMovedAway(thread),
  );
  return new Set(threadsNeedingYou(listed, { now }).map((thread) => thread.id)).size;
}

/**
 * The app icon's count while the app runs: 0 once no environment is paired, null until one
 * answered, before which a list may be empty only because it has not loaded.
 */
export function appIconCount(registry: Pick<AtomRegistry.AtomRegistry, "get">): number | null {
  const environmentIds = agentAwarenessEnvironmentIds();
  if (environmentIds === null) return null;
  if (environmentIds.length === 0) return 0;
  const live = environmentIds.some(
    (environmentId) => registry.get(environmentShell.statusAtom(environmentId)) === "live",
  );
  if (!live) return null;
  return threadsNeedingYouCount(
    registry.get(environmentThreadShells.navigationThreadShellsAtom),
    new Date().toISOString(),
  );
}

/**
 * Keeps the app icon's count at the threads that need the user in every paired environment
 * while the app runs, the number the server that sums them sets while the app is closed, and
 * clears it once no server is paired. The count is cached only once the icon took it.
 */
export function installAppIconBadge(registry: AtomRegistry.AtomRegistry): () => void {
  if (Platform.OS !== "ios") return () => {};
  let shown: number | null = null;
  // A write that started before the app last came back may report an icon a push changed since.
  let foregrounds = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // One write at a time, so an older count can't overwrite a newer one; a trigger during a
  // write asks for one more fresh count after it.
  let syncing = false;
  let again = false;
  const sync = async () => {
    if (syncing) {
      again = true;
      return;
    }
    syncing = true;
    try {
      do {
        again = false;
        const count = appIconCount(registry);
        if (count === null || count === shown) continue;
        const startedIn = foregrounds;
        const written = await Notifications.setBadgeCountAsync(count).catch(() => false);
        if (written && startedIn === foregrounds) shown = count;
      } while (again);
    } finally {
      syncing = false;
    }
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void sync(), READ_DELAY_MS);
  };
  const unsubscribe = registry.subscribe(
    environmentThreadShells.navigationThreadShellsAtom,
    schedule,
    { immediate: true },
  );
  // Snoozes end without a thread change.
  const interval = setInterval(schedule, 60_000);
  // A push may have set the icon while the app was in the background.
  const foreground = AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    foregrounds += 1;
    shown = null;
    void sync();
  });
  return () => {
    unsubscribe();
    foreground.remove();
    clearTimeout(timer);
    clearInterval(interval);
  };
}
