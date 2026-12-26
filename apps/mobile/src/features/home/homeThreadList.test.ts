import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  fileProjectsIntoWorlds,
  declaredWorldsFromConfigs,
  worldScopeKey,
} from "@t3tools/client-runtime/state/worlds";

import {
  buildHomeProjectScopes,
  buildHomeWorldScopes,
  resolveHomeProjectFilterScope,
} from "./homeThreadList";
import { makeThreadShellFixture } from "../../test-fixtures";
import { buildThreadListItems } from "@t3tools/client-runtime/state/thread-list";

function makeProject(
  input: Partial<EnvironmentProject> & Pick<EnvironmentProject, "environmentId" | "id" | "title">,
): EnvironmentProject {
  return {
    workspaceRoot: `/workspaces/${input.id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...input,
  };
}

function makeThread(
  input: Partial<EnvironmentThreadShell> &
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId" | "title">,
): EnvironmentThreadShell {
  return makeThreadShellFixture({
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    archivedAt: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...input,
  });
}

describe("home project scopes", () => {
  it("filters threads across both scratch hosts while retaining the selected environment boundary", () => {
    const localEnvironmentId = EnvironmentId.make("local");
    const remoteEnvironmentId = EnvironmentId.make("remote");
    const projects = [
      makeProject({
        environmentId: localEnvironmentId,
        id: ProjectId.make("scratch-local"),
        title: "No project",
        workspaceRoot: "/local/scratch",
        isScratch: true,
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: ProjectId.make("scratch-remote"),
        title: "No project",
        workspaceRoot: "/remote/scratch",
        isScratch: true,
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: ProjectId.make("ordinary"),
        title: "No project",
      }),
    ];
    const threads = projects.map((project) =>
      makeThread({
        environmentId: project.environmentId,
        projectId: project.id,
        id: ThreadId.make(`thread-${project.id}`),
        title: project.id,
      }),
    );
    const scopes = buildHomeProjectScopes({
      projects,
      environmentId: null,
      projectGroupingMode: "separate",
    });
    expect(scopes).toHaveLength(2);
    const scratchScope = scopes.find((scope) => scope.representative.isScratch)!;
    const filtered = buildThreadListItems({
      threads,
      environmentId: null,
      projectRefs: scratchScope.projectRefs,
      searchQuery: "",
      now: "2026-06-01T00:00:00.000Z",
    });
    expect(filtered.items.map((item) => item.thread.id).sort()).toEqual(
      threads
        .slice(0, 2)
        .map((thread) => thread.id)
        .sort(),
    );
    const remoteScopes = buildHomeProjectScopes({
      projects,
      environmentId: remoteEnvironmentId,
      projectGroupingMode: "separate",
    });
    const remoteScratch = remoteScopes.find((scope) => scope.representative.isScratch)!;
    expect(remoteScratch.key).toBe(scratchScope.key);
    expect(remoteScratch.projectRefs).toEqual([
      { environmentId: remoteEnvironmentId, projectId: projects[1]!.id },
    ]);
    expect(
      buildThreadListItems({
        threads,
        environmentId: remoteEnvironmentId,
        projectRefs: remoteScratch.projectRefs,
        searchQuery: "",
        now: "2026-06-01T00:00:00.000Z",
      }).items.map((item) => item.thread.id),
    ).toEqual([threads[1]!.id]);
  });

  it("does not merge unrelated repositories that share a title", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const projects = ["one", "two"].map((name) =>
      makeProject({
        environmentId,
        id: ProjectId.make(`project-${name}`),
        title: "app",
        repositoryIdentity: {
          canonicalKey: `github.com/example/${name}`,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `git@github.com:example/${name}.git`,
          },
        },
      }),
    );

    expect(
      buildHomeProjectScopes({
        projects,
        environmentId: null,
        projectGroupingMode: "repository",
      }),
    ).toHaveLength(2);
  });
});

describe("home world scopes", () => {
  it("keeps a repository's clones in the world each one is filed under", () => {
    const identity = {
      canonicalKey: "git.example.com/team/app",
      locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl: "x" },
    };
    const world = makeProject({
      environmentId: EnvironmentId.make("tower"),
      id: ProjectId.make("buildlinx-world"),
      title: "BuildlinX World",
      world: "buildlinx",
    });
    const filed = makeProject({
      environmentId: EnvironmentId.make("dev-hauke"),
      id: ProjectId.make("filed"),
      title: "app",
      workspaceRoot: "/home/u/Buildlinx/app",
      repositoryIdentity: identity,
    });
    const elsewhere = makeProject({
      environmentId: EnvironmentId.make("srv-2"),
      id: ProjectId.make("elsewhere"),
      title: "app",
      workspaceRoot: "/home/u/Code/app",
      repositoryIdentity: identity,
    });
    const projects = [world, filed, elsewhere];
    const scopes = buildHomeProjectScopes({
      projects,
      environmentId: null,
      projectGroupingMode: "repository",
    });
    const filing = fileProjectsIntoWorlds({
      projects,
      worlds: declaredWorldsFromConfigs(
        new Map([
          ["tower", { settings: { worlds: { buildlinx: { path: "/home/u/Buildlinx" } } } }],
        ]),
      ),
    });

    const worldScopes = buildHomeWorldScopes(scopes, filing);

    expect(
      worldScopes.map((scope) => [scope.key, scope.projectRefs.map((ref) => ref.projectId)]),
    ).toEqual([
      [worldScopeKey("buildlinx"), ["buildlinx-world", "filed"]],
      [worldScopeKey(null), ["elsewhere"]],
    ]);
  });

  it("filters a world by every project filed under it", () => {
    const tower = EnvironmentId.make("tower");
    const devHauke = EnvironmentId.make("dev-hauke");
    const world = makeProject({
      environmentId: tower,
      id: ProjectId.make("buildlinx-world"),
      title: "BuildlinX World",
      workspaceRoot: "/home/u/.t3/worlds/buildlinx",
      world: "buildlinx",
    });
    const umbrella = makeProject({
      environmentId: devHauke,
      id: ProjectId.make("umbrella"),
      title: "Buildlinx",
      workspaceRoot: "/home/u/Buildlinx",
    });
    const scratch = makeProject({
      environmentId: tower,
      id: ProjectId.make("scratch"),
      title: "No project",
      workspaceRoot: "/home/u/.t3/scratch",
    });
    const projects = [world, umbrella, scratch];
    const scopes = buildHomeProjectScopes({
      projects,
      environmentId: null,
      projectGroupingMode: "repository",
    });
    const filing = fileProjectsIntoWorlds({
      projects,
      worlds: declaredWorldsFromConfigs(
        new Map([
          ["tower", { settings: { worlds: { buildlinx: { path: "/home/u/Buildlinx" } } } }],
        ]),
      ),
    });
    const options = {
      selectedProjectKey: worldScopeKey("buildlinx"),
      projectGroupingMode: "repository" as const,
    };

    const scope = resolveHomeProjectFilterScope(scopes, projects, options, filing);

    expect([...(scope?.projectRefs.map((ref) => ref.projectId) ?? [])].sort()).toEqual([
      "buildlinx-world",
      "umbrella",
    ]);
    // Narrowed to a machine without the world's project, the world lists its older projects.
    expect(
      resolveHomeProjectFilterScope(
        buildHomeProjectScopes({
          projects,
          environmentId: devHauke,
          projectGroupingMode: "repository",
        }),
        projects,
        options,
        filing,
      )?.projectRefs.map((ref) => ref.projectId),
    ).toEqual(["umbrella"]);
    expect(
      resolveHomeProjectFilterScope(
        scopes,
        projects,
        { ...options, selectedProjectKey: worldScopeKey(null) },
        filing,
      )?.projectRefs.map((ref) => ref.projectId),
    ).toEqual(["scratch"]);
  });
});
