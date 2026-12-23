/**
 * `t3_worktree_handoff` for projects whose new workspaces are not Git
 * worktrees: jj repositories, plain directories, and hosts with isolated
 * runtimes. Mirrors the Git handoff in WorktreeMcpService: create, bind with
 * a recheck and the continuation, then run setup. See patches/workspaces.md.
 */
import {
  type CommandId,
  type MessageId,
  type ProjectId,
  type ProjectScript,
  type RunId,
  WorktreeMcpFailure,
  type WorktreeMcpContinuationStatus,
  type WorktreeMcpHandoffInput,
  type WorktreeMcpHandoffResult,
  type WorktreeMcpSetupScriptStatus,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import type * as ManagedWorkspaces from "../workspace/ManagedWorkspaces.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { dispatchFailure, unavailable } from "./threadAccess.ts";

const failure = (code: WorktreeMcpFailure["code"], message: string) =>
  new WorktreeMcpFailure({ code, message });

const detail = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

export const managedWorkspaceHandoff = Effect.fn("ManagedWorkspaceHandoff.handoff")(function* (
  input: {
    readonly scope: McpThreadInvocationScope;
    readonly handoff: WorktreeMcpHandoffInput;
    readonly project: {
      readonly id: ProjectId;
      readonly workspaceRoot: string;
      readonly scripts: ReadonlyArray<ProjectScript>;
    };
    readonly startFromOrigin: boolean;
    readonly ids: {
      readonly commandId: CommandId;
      readonly continuationMessageId: MessageId;
    };
    /** The caller's run, which the next turn resumes when the handoff names no prompt. */
    readonly resumeRunId: RunId | null;
  },
  services: {
    readonly workspaces: ManagedWorkspaces.ManagedWorkspaces["Service"];
    readonly threads: ThreadManagementService.ThreadManagementService["Service"];
    readonly setupScripts: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"];
  },
) {
  const { handoff, project } = input;
  const { threadId } = input.scope.thread;
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const created = yield* restore(
        services.workspaces.create({
          projectId: project.id,
          projectRoot: project.workspaceRoot,
          threadId,
          // The requested branch name is the workspace's name.
          title: handoff.branch,
          baseRef: handoff.baseRef,
          startFromOrigin: input.startFromOrigin,
        }),
      ).pipe(
        Effect.mapError((error) =>
          failure("operation_failed", `Unable to create the workspace: ${error.message}`),
        ),
      );
      const worktreePath = created.worktreePath;

      // Like the Git handoff: anything that fails before the binding commits
      // removes the new workspace; an interrupt may have committed, so it keeps it.
      const bound = yield* Effect.gen(function* () {
        const recheck = yield* services.threads
          .getThreadRecords(threadId, [])
          .pipe(Effect.mapError(() => failure("thread_not_found", "The thread was not found.")));
        if (recheck.thread.worktreePath !== null) {
          return yield* failure(
            "already_in_worktree",
            `Thread '${threadId}' is already attached to '${recheck.thread.worktreePath}'.`,
          );
        }
        if (recheck.thread.archivedAt !== null) {
          return yield* failure(
            "invalid_request",
            `Thread '${threadId}' was archived while the workspace was being created.`,
          );
        }
        return yield* services.threads
          .dispatch({
            type: "thread.metadata.update",
            commandId: input.ids.commandId,
            threadId,
            branch: null,
            worktreePath,
            expectedWorktreePath: null,
            // Binding detaches the session and ends the caller; a later send could lose the race.
            ...(handoff.continuationPrompt !== undefined
              ? {
                  continuation: {
                    messageId: input.ids.continuationMessageId,
                    text: handoff.continuationPrompt,
                  },
                }
              : input.resumeRunId === null
                ? {}
                : {
                    continuation: {
                      messageId: input.ids.continuationMessageId,
                      resumeRunId: input.resumeRunId,
                    },
                  }),
          })
          .pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.failCause(cause as Cause.Cause<never>);
              }
              const error = Cause.findErrorOption(cause);
              const reason = Option.isSome(error)
                ? dispatchFailure(error.value).message
                : unavailable().message;
              return Effect.fail(
                failure(
                  "operation_failed",
                  `Unable to re-point the thread at the workspace: ${reason}`,
                ),
              );
            }),
          );
      }).pipe(
        Effect.onError((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : services.workspaces.discard(worktreePath).pipe(Effect.ignore),
        ),
      );

      const continuationRun = bound.storedEvents.find(
        ({ event }) =>
          event.type === "run.created" &&
          event.payload.userMessageId === input.ids.continuationMessageId,
      )?.event;
      const continuation: WorktreeMcpContinuationStatus =
        continuationRun?.type === "run.created"
          ? {
              status: "scheduled",
              delivery: continuationRun.payload.status === "queued" ? "queued" : "started",
            }
          : { status: "skipped" };

      const setupScript: WorktreeMcpSetupScriptStatus =
        handoff.runSetupScript === false
          ? { status: "skipped" }
          : yield* services.setupScripts
              .runForThread({
                threadId,
                projectId: project.id,
                projectCwd: project.workspaceRoot,
                worktreePath,
                project,
              })
              .pipe(
                Effect.map((result): WorktreeMcpSetupScriptStatus =>
                  result.status === "started"
                    ? {
                        status: "started",
                        scriptName: result.scriptName,
                        terminalId: result.terminalId,
                      }
                    : result.status === "skipped-for-link"
                      ? { status: "skipped" }
                      : { status: "no-script" },
                ),
                Effect.catchCause((cause) =>
                  Effect.succeed<WorktreeMcpSetupScriptStatus>({
                    status: "failed",
                    detail: detail(cause),
                  }),
                ),
              );

      return {
        worktreePath,
        branch: handoff.branch,
        baseRef: handoff.baseRef ?? "@",
        startedFromOrigin: input.startFromOrigin,
        setupScript,
        continuation,
        note: `Handoff recorded into a new ${created.backend === "jj" ? "jj workspace" : "thread world"} named after the requested branch; no Git branch was created. ${continuation.status === "scheduled" ? "Changing the workspace ends this provider turn. The follow-up runs in the workspace and picks up the conversation." : "The next message runs in the workspace."} The workspace stays after the thread is deleted.`,
      } satisfies WorktreeMcpHandoffResult;
    }),
  );
});
