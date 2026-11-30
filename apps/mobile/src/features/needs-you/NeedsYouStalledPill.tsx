import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";

import { Toast } from "../../components/ui/Toast";
import { useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";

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

/** Stays until the server reads its events again; nothing on the phone can fix it. */
export function NeedsYouStalledPill(props: {
  readonly stalled: ReturnType<typeof useNeedsYouStalledServers>;
}) {
  const gt = useGT();
  const first = props.stalled[0];
  if (first === undefined) return null;
  const time = new Date(first.since).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  return (
    <Toast
      tone="warning"
      message={
        props.stalled.length === 1
          ? gt`Alerts stopped on ${{ machine: first.label }}`
          : gt`Alerts stopped on ${{ count: props.stalled.length }} machines`
      }
      description={gt`Since ${{ time }}, nothing there can notify you.`}
    />
  );
}
