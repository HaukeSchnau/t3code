import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "./ProjectService.ts";
import { projectProviderView } from "./SeparateProjectRegistry.ts";

/** The directory a thread works in, or undefined when the thread or its project is gone. */
export const threadWorkspaceRoot = Effect.fn("threadWorkspaceRoot")(
  function* (threadId: ThreadId) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return undefined;
    if (shell.worktreePath) return shell.worktreePath;
    return Option.getOrUndefined(yield* projects.getById(shell.projectId))?.workspaceRoot;
  },
  Effect.orElseSucceed(() => undefined),
);

/** The host's loopback as an agent working in `root` reaches it, or undefined when it shares the host's. */
export const workspaceLoopbackAlias = Effect.fn("workspaceLoopbackAlias")(function* (
  root: string | undefined,
) {
  if (root === undefined) return undefined;
  const environment = yield* HostProcess.Environment;
  // An unreadable registration leaves the launcher as it is on the host.
  const view = yield* Effect.promise(() =>
    projectProviderView(root, environment.AGENT_EXEC_STATE).catch(() => undefined),
  );
  return view?.loopbackAlias;
});
