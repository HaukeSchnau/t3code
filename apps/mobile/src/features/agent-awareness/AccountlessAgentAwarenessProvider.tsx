import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { type ReactNode, useEffect, useMemo } from "react";
import {
  getAgentAwarenessSnapshot,
  registerAgentAwarenessDevice,
  registerAgentAwarenessLiveActivity,
} from "../../state/agent-awareness";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useWorkspaceEnvironments } from "../../state/workspace";
import {
  releaseAgentAwarenessEnvironmentTransport,
  retryAgentAwarenessRegistration,
  setAgentAwarenessEnvironmentTransport,
  type AgentAwarenessEnvironmentTransport,
} from "./remoteRegistration";
import { commandFailure, registrationEnvironmentIds } from "./registrationEnvironmentSelection";

export function AccountlessAgentAwarenessProvider(props: { readonly children: ReactNode }) {
  const { isLoadingSavedConnection } = useSavedRemoteConnections();
  const environments = useWorkspaceEnvironments();
  const environmentKey = registrationEnvironmentIds(environments).join("|");
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  // Changes when a server connects, and when its config shows that an update taught it quiet hours.
  const connectedKey = registrationEnvironmentIds(
    environments.filter((environment) => environment.connectionState === "connected"),
  )
    .map((id) =>
      serverConfigs.get(id)?.environment.capabilities.quietHours === true ? `${id}+` : id,
    )
    .join("|");
  const environmentIds = useMemo(
    () => (environmentKey === "" ? [] : (environmentKey.split("|") as EnvironmentId[])),
    [environmentKey],
  );
  const registerDevice = useAtomCommand(registerAgentAwarenessDevice, {
    reportFailure: false,
    reportDefect: false,
  });
  const registerLiveActivity = useAtomCommand(registerAgentAwarenessLiveActivity, {
    reportFailure: false,
    reportDefect: false,
  });
  const getSnapshot = useAtomCommand(getAgentAwarenessSnapshot, {
    reportFailure: false,
    reportDefect: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the transport to a module-level registration owner and withdraws it on unmount.
  useEffect(() => {
    if (isLoadingSavedConnection) return;
    if (environmentIds.length === 0) {
      setAgentAwarenessEnvironmentTransport(null);
      return;
    }
    const unwrap = async <A,>(command: Promise<AtomCommandResult<A, unknown>>): Promise<A> => {
      const result = await command;
      if (result._tag === "Failure") throw commandFailure(result);
      return result.value;
    };
    const transport: AgentAwarenessEnvironmentTransport = {
      environmentIds,
      registerDevice: (environmentId, input) => unwrap(registerDevice({ environmentId, input })),
      registerLiveActivity: (environmentId, input) =>
        unwrap(registerLiveActivity({ environmentId, input })),
      getSnapshot: (environmentId) => unwrap(getSnapshot({ environmentId, input: {} })),
    };
    setAgentAwarenessEnvironmentTransport(transport);
    return releaseAgentAwarenessEnvironmentTransport;
  }, [environmentIds, getSnapshot, isLoadingSavedConnection, registerDevice, registerLiveActivity]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registration right after launch, a switch-on or a server waking up runs before the environment connects, so retry once it does.
  useEffect(() => {
    if (connectedKey !== "") retryAgentAwarenessRegistration();
  }, [connectedKey]);

  return props.children;
}
