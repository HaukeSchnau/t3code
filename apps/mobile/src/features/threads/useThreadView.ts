import {
  type ThreadView,
  threadViewChoice,
  type ThreadViewChoice,
} from "@t3tools/client-runtime/state/front-page";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useState, useSyncExternalStore } from "react";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentShellReadiness } from "../../state/shell";
import {
  pendingThreadMessageJump,
  subscribeThreadMessageJump,
} from "@t3tools/client-runtime/thread-message-jump";

/** Whether an open thread shows its front page or the chat. */
export function useThreadView(thread: EnvironmentThreadShell | null, findOpen: boolean) {
  const live = useEnvironmentShellReadiness(thread?.environmentId ?? null).synced;
  const threadKey = thread === null ? null : scopedThreadKey(thread.environmentId, thread.id);
  const messageLink = useSyncExternalStore(subscribeThreadMessageJump, () =>
    threadKey === null ? null : pendingThreadMessageJump(threadKey),
  );
  const [choice, setChoice] = useState<ThreadViewChoice | null>(null);
  if (thread !== null && threadKey !== null) {
    const next = threadViewChoice(choice, {
      threadKey,
      frontPage: thread.frontPage,
      messageLink,
      findOpen,
      live,
    });
    if (next !== choice) setChoice(next);
  }
  return {
    view: choice?.threadKey === threadKey ? (choice?.view ?? "chat") : "chat",
    showView: (view: ThreadView) =>
      setChoice((current) =>
        current?.threadKey === threadKey ? { ...current, view, settled: true } : current,
      ),
  };
}
