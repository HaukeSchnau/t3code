import type { FollowUpGroupMember } from "@t3tools/client-runtime/state/follow-up-board";
import {
  followUpGroupSeedMessage,
  followUpSeedMessage,
  isClaimablePart,
} from "@t3tools/client-runtime/state/follow-ups";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type FollowUp } from "@t3tools/contracts/followUps";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import * as Dialog from "../../components/ui/Dialog";
import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { buildProjectThreadStartTurnInput } from "../../lib/projectThreadStartTurn";
import { appAtomRegistry } from "../../state/atom-registry";
import { followUpEnvironment } from "../../state/follow-ups";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";

export function failureMessage(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error && error.message.trim() !== "" ? error.message : String(error);
}

/** What else the first message carries: the user's answer, or a parent's open parts. */
export interface FollowUpThreadSeed {
  readonly answer?: string;
  readonly parts?: ReadonlyArray<FollowUpGroupMember>;
}

/**
 * Starts a thread in `project` whose first message hands it the follow-up, with the project's
 * default model and modes in its checkout, then marks the follow-up picked up on its home, and
 * the open parts it hands over too.
 */
export function useStartFollowUpThread(input: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly followUp: FollowUp;
  readonly onSaved: (followUp: FollowUp) => void;
  readonly onStarted: (thread: { environmentId: EnvironmentId; threadId: ThreadId }) => void;
}) {
  const gt = useGT();
  const startTurn = useAtomCommand(threadEnvironment.startTurn, {
    label: "follow-up start thread",
    reportFailure: false,
  });
  const save = useAtomCommand(followUpEnvironment.save, {
    label: "follow-up picked up",
    reportFailure: false,
  });
  const busy = useRef(false);
  const [starting, setStarting] = useState(false);

  const launch = async (project: EnvironmentProject, seed: FollowUpThreadSeed) => {
    const environmentId = project.environmentId;
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    const modelSelection = scheduledTaskDefaultModel(config, project);
    if (modelSelection === null) {
      Dialog.alert(gt`Could not start a thread`, gt`That environment has no model to start with.`);
      return;
    }
    const settings = resolveProjectSettings(
      config?.settings ?? DEFAULT_SERVER_SETTINGS,
      project.id,
      project,
    ).settings;
    const metadata = makeTurnCommandMetadata();
    const started = await startTurn({
      environmentId,
      input: buildProjectThreadStartTurnInput({
        ...metadata,
        projectId: project.id,
        projectCwd: project.workspaceRoot,
        text:
          seed.parts === undefined
            ? followUpSeedMessage(input.followUp, input.homeEnvironmentId, seed.answer)
            : followUpGroupSeedMessage(input.followUp, seed.parts, input.homeEnvironmentId),
        titleText: input.followUp.title,
        uploadedAttachments: [],
        modelSelection,
        runtimeMode: settings.defaultRuntimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
        startFromOrigin: false,
      }),
    });
    const startFailure = failureMessage(started);
    if (startFailure !== null) Dialog.alert(gt`Could not start a thread`, startFailure);
    if (started._tag !== "Success") return;
    const threadId = ThreadId.make(metadata.threadId);
    const pickUp = (id: FollowUp["id"]) =>
      save({
        environmentId: input.homeEnvironmentId,
        input: { id, status: "picked_up", pickedUpThread: { environmentId, threadId } },
      });
    const [saved, partSaves] = await Promise.all([
      pickUp(input.followUp.id),
      Promise.all(
        (seed.parts ?? []).flatMap((part) =>
          isClaimablePart(part.followUp) ? [pickUp(part.followUp.id)] : [],
        ),
      ),
    ]);
    if (saved._tag === "Success") input.onSaved(saved.value);
    const saveFailure =
      [saved, ...partSaves].map(failureMessage).find((message) => message !== null) ?? null;
    if (saveFailure !== null) {
      Dialog.alert(gt`The thread started, but the follow-up still reads open`, saveFailure);
    }
    input.onStarted({ environmentId, threadId });
  };

  const start = (project: EnvironmentProject, seed: FollowUpThreadSeed = {}) => {
    if (busy.current) return;
    if (!readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope)) {
      Dialog.alert(gt`Could not start a thread`, gt`This device may not start threads there.`);
      return;
    }
    busy.current = true;
    setStarting(true);
    void launch(project, seed).finally(() => {
      busy.current = false;
      setStarting(false);
    });
  };

  return { start, starting };
}
