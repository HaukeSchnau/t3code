import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Toast } from "../../components/ui/Toast";
import { useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";

/** Connected servers whose alerts are stuck: a disconnected server's last word is stale. */
export function useNeedsYouStalledServers() {
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return [...configs].flatMap(([environmentId, config]) => {
    const since = config.needsYouStalled?.since;
    const connected = presentations.get(environmentId)?.connection.phase === "connected";
    return since !== undefined && connected
      ? [{ environmentId, label: config.environment.label, since }]
      : [];
  });
}

/** One per server, until it reads its events again; nothing on the phone can fix it. */
export function NeedsYouStalledPill(props: {
  readonly stalled: ReturnType<typeof useNeedsYouStalledServers>;
}) {
  const gt = useGT();
  // A stall can last days, so one from an earlier day shows its date too.
  const formatTime = useMessageTimeFormatter();
  return (
    <View className="gap-2" pointerEvents="box-none">
      {props.stalled.map((server) => {
        const time = formatTime(server.since);
        return (
          <Toast
            key={server.environmentId}
            tone="warning"
            message={gt`Alerts stopped on ${{ machine: server.label }}`}
            description={gt`Since ${{ time }}, nothing there can notify you.`}
          />
        );
      })}
    </View>
  );
}
