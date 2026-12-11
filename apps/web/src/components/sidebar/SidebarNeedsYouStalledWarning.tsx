import { useAtomValue } from "@effect/atom-react";
import { T, useMessages, Var } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { memo } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";

/** Stays until the server reads its events again; nothing on this device can fix it. */
export const SidebarNeedsYouStalledWarning = memo(function SidebarNeedsYouStalledWarning() {
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const m = useMessages();
  return [...configs].flatMap(([environmentId, config]) => {
    const since = config.needsYouStalled?.since;
    // A disconnected server's last word is stale.
    const connected = presentations.get(environmentId)?.connection.phase === "connected";
    if (since === undefined || !connected) return [];
    const time = formatDayAwareTimestamp(since, timestampFormat, undefined, undefined, m);
    return [
      <Alert key={environmentId} variant="warning" data-needs-you-stalled={environmentId}>
        <TriangleAlertIcon />
        <AlertTitle>
          <T>
            Alerts stopped on <Var>{config.environment.label}</Var>
          </T>
        </AlertTitle>
        <AlertDescription>
          <T>
            Since <Var>{time}</Var>, nothing there can notify you. Threads may be waiting for you.
          </T>
        </AlertDescription>
      </Alert>,
    ];
  });
});
