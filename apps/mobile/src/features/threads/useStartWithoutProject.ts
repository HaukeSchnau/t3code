import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { useServerConfigs } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import { useNewTaskFlow } from "./new-task-flow-provider";
import { resolveNewTaskScratchOption } from "./new-task-project-selection";

export function useStartWithoutProject(): (() => Promise<void>) | null {
  const gt = useGT();
  const m = useMessages();
  const flow = useNewTaskFlow();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const option = resolveNewTaskScratchOption({
    environments: connectedEnvironments,
    serverConfigs: useServerConfigs(),
    selectedEnvironmentId: flow.selectedEnvironmentId,
  });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  if (!option?.ready || flow.isScratchDraft) return null;
  const { environmentId } = option;
  return async () => {
    const projectKey = flow.getSelectedProjectKey();
    const result = await openScratch({ environmentId, input: {} });
    if (flow.getSelectedProjectKey() !== projectKey) return;
    if (result._tag === "Success") {
      flow.setProject(result.value);
    } else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not start without a project`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`The folder for threads without a project could not be created.`,
      );
    }
  };
}
