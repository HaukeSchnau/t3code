import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import { useGT, useMessages } from "gt-react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";

/** Since when a wait holds the thread and when it checks in (patches/thread-waits.md). */
export function BackgroundTaskTimes({
  task,
}: {
  task: Pick<OrchestrationV2PendingBackgroundTask, "startedAt" | "expectedBy">;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const parts = [
    task.startedAt === undefined
      ? null
      : gt`Since ${{ time: formatDayAwareTimestamp(task.startedAt, timestampFormat, now, undefined, m) }}`,
    task.expectedBy === undefined
      ? null
      : gt`expected by ${{ time: formatUpcomingTimestamp(task.expectedBy, timestampFormat, now, undefined, m) }}`,
  ].filter((part) => part !== null);
  if (parts.length === 0) return null;
  return <p className="text-xs text-muted-foreground">{parts.join(" · ")}</p>;
}
