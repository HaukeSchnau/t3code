/**
 * Isolated workspaces that earlier versions created through the `agent-exec` launcher
 * (`native/agent-exec`). T3 no longer creates them, but their agent-exec registrations keep
 * routing processes (`project/ProjectExecution.ts`) until deletion retires them.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  isSeparateProject,
  projectProviderView,
  readSeparateProject,
} from "../project/SeparateProjectRegistry.ts";
import { ManagedWorkspaceError, runWorkspaceCommandOrFail } from "./WorkspaceCommand.ts";

/** Linux with the agent-exec launcher, which runs registrations and thread worlds. */
export function isolatedWorkspacesAvailable(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): boolean {
  return platform === "linux" && Boolean(environment.T3CODE_EXECUTION_LAUNCHER);
}

const fail = (operation: string, detail: string, cause?: unknown) =>
  new ManagedWorkspaceError({ operation, detail, ...(cause === undefined ? {} : { cause }) });

const requireLauncher = Effect.fn("IsolatedWorkspaces.launcher")(function* (operation: string) {
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const launcher = environment.T3CODE_EXECUTION_LAUNCHER;
  if (!launcher || !isolatedWorkspacesAvailable(platform, environment)) {
    return yield* fail(operation, "This host cannot remove isolated workspaces.");
  }
  return launcher;
});

/** The registered isolated workspace containing `path`, if any. */
export const findIsolatedWorkspace = Effect.fn("IsolatedWorkspaces.find")(function* (path: string) {
  const environment = yield* HostProcess.Environment;
  const record = yield* Effect.tryPromise({
    try: () => readSeparateProject(path, environment.AGENT_EXEC_STATE),
    catch: (cause) =>
      fail("IsolatedWorkspaces.find", "Could not inspect the workspace environment.", cause),
  });
  return record?.workspace === undefined ? null : record.root;
});

/** Whether `path` lies inside any registration: an isolated workspace or a separate project. */
export const isRegistered = Effect.fn("IsolatedWorkspaces.isRegistered")(function* (path: string) {
  const environment = yield* HostProcess.Environment;
  return yield* Effect.tryPromise({
    try: () => isSeparateProject(path, environment.AGENT_EXEC_STATE),
    catch: (cause) =>
      fail(
        "IsolatedWorkspaces.isRegistered",
        "Could not inspect the workspace environment.",
        cause,
      ),
  });
});

/** Retires the runtime and removes the checkout; the launcher checks source dependencies. */
export const deleteIsolatedWorkspace = Effect.fn("IsolatedWorkspaces.delete")(function* (
  root: string,
) {
  const launcher = yield* requireLauncher("IsolatedWorkspaces.delete");
  yield* runWorkspaceCommandOrFail({
    operation: "IsolatedWorkspaces.delete",
    command: launcher,
    args: ["retire", root, "--remove-checkout"],
    timeout: "2 minutes",
  });
});

/**
 * The paths a setup script sees. Inside an isolated workspace the source
 * project is not mounted and the checkout appears at its visible root, so both
 * variables name the workspace there.
 */
export const setupScriptPaths = Effect.fn("IsolatedWorkspaces.setupScriptPaths")(function* (input: {
  readonly projectRoot: string;
  readonly worktreePath: string;
}) {
  const environment = yield* HostProcess.Environment;
  const view = yield* Effect.tryPromise({
    try: () => projectProviderView(input.worktreePath, environment.AGENT_EXEC_STATE),
    catch: (cause) =>
      fail(
        "IsolatedWorkspaces.setupScriptPaths",
        "Could not inspect the workspace environment.",
        cause,
      ),
  });
  return view === undefined || view.cwd === input.worktreePath
    ? input
    : { projectRoot: view.cwd, worktreePath: view.cwd };
});
