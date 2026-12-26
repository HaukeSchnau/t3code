import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { FollowUpGroupMember } from "@t3tools/client-runtime/state/follow-up-board";
import {
  followUpGroupSeedMessage,
  followUpSeedMessage,
  isClaimablePart,
} from "@t3tools/client-runtime/state/follow-ups";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type FollowUp } from "@t3tools/contracts/followUps";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useNavigate } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { newMessageId, newThreadId } from "~/lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { followUpEnvironment } from "~/state/followUps";
import { environmentServerConfigsAtom } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "~/types";
import { toastManager } from "../ui/toast";

function failureMessage(failure: unknown, fallback: string): string {
  return failure instanceof Error && failure.message ? failure.message : fallback;
}

/**
 * Starts a thread on a follow-up in `project` with the project's default model and modes, marks
 * the follow-up picked up on its home, and opens the thread. Resolves whether the thread started.
 * An `answer` leads the first message; `parts` hands the thread a parent's open parts too, and
 * marks them picked up with it.
 */
export function useStartFollowUpThread() {
  const navigate = useNavigate();
  const m = useMessages();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const save = useAtomCommand(followUpEnvironment.save, { reportFailure: false });
  return async (input: {
    readonly homeEnvironmentId: EnvironmentId;
    readonly followUp: FollowUp;
    readonly project: EnvironmentProject;
    readonly answer?: string;
    readonly parts?: ReadonlyArray<FollowUpGroupMember>;
  }): Promise<boolean> => {
    const { followUp, project } = input;
    const config = appAtomRegistry.get(environmentServerConfigsAtom).get(project.environmentId);
    const settings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
    const providers = config?.providers ?? [];
    const projectSettings = resolveProjectSettings(settings, project.id, project).settings;
    const { selection: modelSelection } = resolveNewThreadModelSelection({
      defaultSelection:
        projectSettings.defaultModelSelection ??
        resolveProjectDefaultProviderModelSelection(providers, settings, project.id),
      fallbackSelection: settings.fallbackModelSelection ?? null,
      providers,
      settings,
      projectId: project.id,
      now: Date.now(),
    });
    if (modelSelection === null) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not start a thread")),
        description: m(
          msg("No model is ready for this project. Set one up in Settings, Providers."),
        ),
      });
      return false;
    }
    const threadId = newThreadId();
    const createdAt = new Date().toISOString();
    const runtimeMode = projectSettings.defaultRuntimeMode;
    const started = await startTurn({
      environmentId: project.environmentId,
      input: {
        threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text:
            input.parts === undefined
              ? followUpSeedMessage(followUp, input.homeEnvironmentId, input.answer)
              : followUpGroupSeedMessage(followUp, input.parts, input.homeEnvironmentId),
          attachments: [],
        },
        modelSelection,
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        bootstrap: {
          createThread: {
            projectId: project.id,
            title: followUp.title.trim() || m(msg({ context: "noun" })`Follow-up`),
            modelSelection,
            runtimeMode,
            interactionMode: DEFAULT_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            createdAt,
          },
        },
        createdAt,
      },
    });
    if (started._tag === "Failure") {
      if (!isAtomCommandInterrupted(started)) {
        toastManager.add({
          type: "error",
          title: m(msg("Could not start a thread")),
          description: failureMessage(
            squashAtomCommandFailure(started),
            m(msg("An error occurred.")),
          ),
        });
      }
      return false;
    }
    const members = [
      followUp,
      ...(input.parts ?? []).flatMap((part) =>
        isClaimablePart(part.followUp) ? [part.followUp] : [],
      ),
    ];
    const saves = await Promise.all(
      members.map((member) =>
        save({
          environmentId: input.homeEnvironmentId,
          input: {
            id: member.id,
            status: "picked_up",
            pickedUpThread: { environmentId: project.environmentId, threadId },
          },
        }),
      ),
    );
    const pickedUp =
      saves.find((result) => result._tag === "Failure" && !isAtomCommandInterrupted(result)) ??
      saves[0]!;
    if (pickedUp._tag === "Failure" && !isAtomCommandInterrupted(pickedUp)) {
      toastManager.add({
        type: "warning",
        title: m(msg("The thread started, but the follow-up is still open")),
        description: failureMessage(
          squashAtomCommandFailure(pickedUp),
          m(msg("An error occurred.")),
        ),
      });
    }
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(project.environmentId, threadId)),
    });
    return true;
  };
}
