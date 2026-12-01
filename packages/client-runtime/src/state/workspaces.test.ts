import { describe, expect, it } from "vite-plus/test";

import {
  filterWorkspaceGroups,
  groupThreadsByWorkspace,
  managedWorkspacesForProject,
  type WorkspaceThread,
} from "./workspaces.ts";

const thread = (overrides: Partial<WorkspaceThread>): WorkspaceThread => ({
  environmentId: "env",
  projectId: "project",
  worktreePath: "/w/fix-login",
  branch: null,
  settled: false,
  running: false,
  updatedAtMs: 0,
  ...overrides,
});

describe("workspace groups", () => {
  it("groups threads by environment, project and path, running workspaces first", () => {
    const groups = groupThreadsByWorkspace([
      thread({ worktreePath: "/w/fix-login", updatedAtMs: 5 }),
      thread({ worktreePath: "/w/fix-login", running: true, settled: true }),
      thread({ worktreePath: "/w/docs", updatedAtMs: 9 }),
      thread({ worktreePath: "/w/docs", projectId: "other" }),
      thread({ worktreePath: null }),
    ]);
    expect(
      groups.map((group) => [group.label, group.threadCount, group.runningCount, group.settled]),
    ).toEqual([
      ["fix-login", 2, 1, false],
      ["docs", 1, 0, false],
      ["docs", 1, 0, false],
    ]);
  });

  it("hides settled workspaces unless shown or searched for", () => {
    const groups = groupThreadsByWorkspace([
      thread({ worktreePath: "/w/fix-login", settled: true }),
      thread({ worktreePath: "/w/docs" }),
    ]);
    const labels = (options: { query: string; showSettled: boolean }) =>
      filterWorkspaceGroups(groups, options).map((group) => group.label);
    expect(labels({ query: "", showSettled: false })).toEqual(["docs"]);
    expect(labels({ query: "", showSettled: true })).toEqual(["fix-login", "docs"]);
    expect(labels({ query: "LOGIN", showSettled: false })).toEqual(["fix-login"]);
  });
});

describe("managedWorkspacesForProject", () => {
  const capability = { isolated: false };
  const config = {
    environment: { capabilities: { managedWorkspaces: capability } },
    scratchWorkspaceRoot: "/home/me/.t3/scratch",
  };
  const forProject = (projectRoot: string, vcsKind: "git" | "jj" | undefined) =>
    managedWorkspacesForProject({ config, projectRoot, vcsKind });

  it("offers managed workspaces only for jj checkouts", () => {
    expect(forProject("/code/app", "jj")).toBe(capability);
    // Git projects and folders without a repository keep upstream's worktree flow.
    expect(forProject("/code/app", "git")).toBeNull();
    expect(forProject("/code/notes", undefined)).toBeNull();
  });

  it("offers none in a world, where every thread gets its own thread world", () => {
    expect(
      managedWorkspacesForProject({
        config,
        projectRoot: "/home/me/.t3/worlds/buildlinx",
        vcsKind: "jj",
        world: "buildlinx",
      }),
    ).toBeNull();
  });

  it("offers none for scratch threads or servers without the capability", () => {
    expect(forProject("/home/me/.t3/scratch", "jj")).toBeNull();
    expect(
      managedWorkspacesForProject({
        config: { environment: { capabilities: {} } },
        projectRoot: "/code/app",
        vcsKind: "jj",
      }),
    ).toBeNull();
  });
});
