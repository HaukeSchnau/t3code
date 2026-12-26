import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type RepositoryIdentity } from "@t3tools/contracts/environment";
import { describe, expect, it } from "vite-plus/test";
import {
  declaredWorldsFromConfigs,
  fileProjectsIntoWorlds,
  newThreadWorlds,
  nextNewThreadWorld,
  resolveNewThreadTarget,
  worldEnterCommand,
  worldOfScopeKey,
  worldRepoName,
  worldRepoWorktreesLabel,
  worldScopeKey,
  worldSummary,
  worldUsageLabels,
} from "./worlds.ts";

const identity = (canonicalKey: string, origin?: string): RepositoryIdentity =>
  ({
    canonicalKey,
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: canonicalKey },
    ...(origin === undefined ? {} : { origin: { canonicalKey: origin, remoteUrl: origin } }),
  }) as RepositoryIdentity;

const project = (
  environmentId: string,
  id: string,
  workspaceRoot: string,
  extra: { world?: string; repositoryIdentity?: RepositoryIdentity; title?: string } = {},
) => ({
  environmentId,
  id,
  title: extra.title ?? id,
  workspaceRoot,
  world: extra.world ?? null,
  repositoryIdentity: extra.repositoryIdentity ?? null,
});

describe("fileProjectsIntoWorlds", () => {
  const projects = [
    project("srv-1", "bx", "/home/u/.t3/worlds/buildlinx", {
      world: "buildlinx",
      title: "BuildlinX World",
    }),
    project("tower", "bx", "/home/u/.t3/worlds/buildlinx", {
      world: "buildlinx",
      title: "BuildlinX World",
    }),
    project("srv-2", "sc", "/home/u/.t3/worlds/schnau", { world: "schnau", title: "Schnau World" }),
    // An umbrella with no remote, under the world's path.
    project("dev-hauke", "umbrella", "/home/u/Buildlinx"),
    project("dev-hauke", "frontend", "/home/u/Buildlinx/Repos/buildlinx/cloud/frontend", {
      repositoryIdentity: identity("git.buildlinx.io/buildlinx/cloud/frontend"),
    }),
    project("dev-hauke", "m2", "/home/u/m2", {
      repositoryIdentity: identity("git.buildlinx.io/m2/m2"),
    }),
    // Upstream is its canonical key; the fork's origin decides the namespace.
    project("srv-2", "t3code", "/home/u/Code/t3code", {
      repositoryIdentity: identity("github.com/pingdotgg/t3code", "git.schnau.dev/schnau/t3code"),
    }),
    project("srv-2", "hopwatch", "/home/u/Code/hopwatch", {
      repositoryIdentity: identity("github.com/HaukeSchnau/hopwatch"),
    }),
    project("srv-2", "shared", "/home/u/Code/both", {
      repositoryIdentity: identity("github.com/someone/both"),
    }),
    project("srv-2", "scratch", "/home/u/.t3/scratch"),
  ];
  // dev-hauke declares no worlds, so it files by the paths the other servers declare.
  const worlds = declaredWorldsFromConfigs(
    new Map([
      [
        "srv-1",
        {
          settings: {
            worlds: {
              buildlinx: { path: "/home/u/Buildlinx" },
              schnau: { path: "/home/u/Schnau" },
            },
          },
          worldNamespaces: {
            buildlinx: ["git.buildlinx.io/buildlinx", "git.buildlinx.io/m2", "github.com/someone"],
            schnau: ["git.schnau.dev/schnau", "github.com/haukeschnau"],
          },
        },
      ],
      // A namespace two worlds' catalogs hold files nothing.
      ["srv-2", { settings: { worlds: {} }, worldNamespaces: { schnau: ["github.com/someone"] } }],
      ["dev-hauke", { settings: { worlds: {} } }],
    ]),
  );
  const filing = fileProjectsIntoWorlds({ projects, worlds });

  it("lists each world once, titled by its project, across machines", () => {
    expect(filing.worlds).toEqual([
      { id: "buildlinx", title: "BuildlinX World" },
      { id: "schnau", title: "Schnau World" },
    ]);
  });

  it("files older projects by the world's path or by a namespace only that world's catalog holds", () => {
    expect(Object.fromEntries(filing.worldByProjectKey)).toEqual({
      "srv-1:bx": "buildlinx",
      "tower:bx": "buildlinx",
      "srv-2:sc": "schnau",
      "dev-hauke:umbrella": "buildlinx",
      "dev-hauke:frontend": "buildlinx",
      "dev-hauke:m2": "buildlinx",
      "srv-2:t3code": "schnau",
      "srv-2:hopwatch": "schnau",
    });
  });

  it("files by the paths a project's own server declares, if it declares any", () => {
    const paths = declaredWorldsFromConfigs(
      new Map([
        ["srv-1", { settings: { worlds: { buildlinx: { path: "/home/u/Buildlinx" } } } }],
        ["srv-3", { settings: { worlds: { buildlinx: { path: "/srv/Buildlinx" } } } }],
        ["srv-4", { settings: { worlds: { schnau: { path: "/home/u/Schnau" } } } }],
      ]),
    );
    const filed = fileProjectsIntoWorlds({
      projects: [
        projects[0]!,
        projects[2]!,
        project("srv-3", "umbrella", "/srv/Buildlinx"),
        project("srv-3", "home", "/home/u/Buildlinx"),
        project("srv-4", "home", "/home/u/Buildlinx"),
      ],
      worlds: paths,
    });
    expect(filed.worldByProjectKey.get("srv-3:umbrella")).toBe("buildlinx");
    expect(filed.worldByProjectKey.has("srv-3:home")).toBe(false);
    expect(filed.worldByProjectKey.has("srv-4:home")).toBe(false);
  });

  it("files nothing by a namespace another world's catalog also holds, even without its project", () => {
    const filed = fileProjectsIntoWorlds({
      projects: [projects[0]!, projects[5]!],
      worlds: declaredWorldsFromConfigs(
        new Map([
          [
            "srv-1",
            {
              worldNamespaces: {
                buildlinx: ["git.buildlinx.io/m2"],
                schnau: ["git.buildlinx.io/m2"],
              },
            },
          ],
        ]),
      ),
    });
    expect(filed.worldByProjectKey.has("dev-hauke:m2")).toBe(false);
  });

  it("files a project under the innermost of nested world paths, whatever the project order", () => {
    const nested = declaredWorldsFromConfigs(
      new Map([
        [
          "srv-1",
          {
            settings: {
              worlds: { schnau: { path: "/home/u" }, buildlinx: { path: "/home/u/Buildlinx" } },
            },
          },
        ],
      ]),
    );
    const umbrella = project("srv-1", "app", "/home/u/Buildlinx/app");
    for (const order of [
      [projects[0]!, projects[2]!, umbrella],
      [projects[2]!, projects[0]!, umbrella],
    ]) {
      const filed = fileProjectsIntoWorlds({ projects: order, worlds: nested });
      expect(filed.worldByProjectKey.get("srv-1:app")).toBe("buildlinx");
    }
  });

  it("files the project at a world path declared with a trailing slash", () => {
    const filed = fileProjectsIntoWorlds({
      projects: [projects[0]!, project("srv-1", "umbrella", "/home/u/Buildlinx")],
      worlds: declaredWorldsFromConfigs(
        new Map([
          ["srv-1", { settings: { worlds: { buildlinx: { path: "/home/u/Buildlinx/" } } } }],
        ]),
      ),
    });
    expect(filed.worldByProjectKey.get("srv-1:umbrella")).toBe("buildlinx");
  });

  it("files nothing without a world project", () => {
    expect(fileProjectsIntoWorlds({ projects: projects.slice(3), worlds })).toEqual({
      worlds: [],
      worldByProjectKey: new Map(),
    });
  });
});

describe("new threads in worlds", () => {
  const worldProject = (environmentId: string, world: string, title: string, archived = false) => ({
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(world),
    title,
    world,
    archivedAt: archived ? "2026-07-02T00:00:00.000Z" : null,
  });
  const projects = [
    worldProject("srv-2", "schnau", "Schnau World"),
    worldProject("mac", "buildlinx", "BuildlinX World"),
    worldProject("srv-1", "buildlinx", "BuildlinX World"),
    worldProject("tower", "buildlinx", "BuildlinX World"),
    { ...worldProject("tower", "legacy", "Legacy"), world: null },
  ];
  const worldsOn = (preferredEnvironmentId: string | null, from = projects) =>
    newThreadWorlds({
      projects: from,
      preferredEnvironmentId,
      connectedEnvironmentIds: new Set(["srv-1", "srv-2", "tower"]),
    });
  const worlds = worldsOn(null);
  const user = ThreadId.make("user");
  type Thread = Parameters<typeof resolveNewThreadTarget>[0]["threads"][number];
  const thread = (
    environmentId: string,
    projectId: string,
    createdAt: string,
    extra: Partial<Thread> = {},
  ): Thread => ({
    environmentId: EnvironmentId.make(environmentId),
    projectId: ProjectId.make(projectId),
    createdAt: `2026-07-0${createdAt}T00:00:00.000Z`,
    delegatedFrom: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: user },
    source: { creationSource: "web" },
    ...extra,
  });
  const target = (
    input: Partial<Omit<Parameters<typeof resolveNewThreadTarget>[0], "worlds" | "projects">>,
  ) =>
    resolveNewThreadTarget({
      worlds,
      projects,
      threads: [],
      filteredWorld: undefined,
      filteredProject: null,
      ...input,
    });
  const legacy = {
    environmentId: EnvironmentId.make("tower"),
    projectId: ProjectId.make("legacy"),
  };

  it("offers each world once by its short title, on the preferred machine or else a connected one", () => {
    const offered = (preferred: string | null) =>
      worldsOn(preferred).map(({ label, project: { environmentId } }) => [label, environmentId]);
    expect(offered("tower")).toEqual([
      ["BuildlinX", "tower"],
      ["Schnau", "srv-2"],
    ]);
    expect(offered("mac")).toEqual([
      ["BuildlinX", "srv-1"],
      ["Schnau", "srv-2"],
    ]);
    expect(worldsOn(null, [worldProject("srv-2", "schnau", "Schnau World", true)])).toEqual([]);
  });

  it("opens the list's world, then its one project, then the last world", () => {
    const threads = [thread("srv-2", "schnau", "3"), thread("mac", "buildlinx", "2")];
    expect(target({ threads, filteredWorld: "buildlinx", filteredProject: legacy })).toEqual({
      environmentId: "srv-1",
      projectId: "buildlinx",
    });
    expect(target({ threads, filteredWorld: "retired" })).toBe("pick");
    expect(target({ threads, filteredWorld: null, filteredProject: legacy })).toEqual(legacy);
    expect(target({ threads })).toEqual({ environmentId: "srv-2", projectId: "schnau" });
    expect(target({ threads: [thread("tower", "legacy", "4")] })).toMatchObject({
      projectId: "buildlinx",
    });
    expect(
      resolveNewThreadTarget({
        worlds: [],
        projects,
        threads,
        filteredWorld: undefined,
        filteredProject: null,
      }),
    ).toBeNull();
  });
  it("takes the last world from the newest thread the user started, wherever placement put it", () => {
    const lineage = { parentThreadId: user, rootThreadId: user };
    const threads = [
      thread("srv-2", "schnau", "1"),
      thread("mac", "buildlinx", "2", { source: { creationSource: "mobile" } }),
      thread("srv-2", "schnau", "3", { source: { creationSource: "mcp" } }),
      thread("srv-2", "schnau", "4", { lineage: { ...lineage, relationshipToParent: "subagent" } }),
      thread("srv-2", "schnau", "5", {
        lineage: { ...lineage, relationshipToParent: "fork", sideChat: true },
      }),
      thread("srv-2", "schnau", "6", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("mac"),
          threadId: user,
        } as Thread["delegatedFrom"],
      }),
    ];
    expect(target({ threads })).toMatchObject({ projectId: "buildlinx" });
  });

  it("moves an open draft to the next world, and one outside the worlds to the last", () => {
    const next = (currentWorld: string | null, among = worlds) =>
      nextNewThreadWorld({
        worlds: among,
        projects,
        threads: [thread("srv-2", "schnau", "1")],
        currentWorld,
      })?.id;
    expect(next("buildlinx")).toBe("schnau");
    expect(next("schnau")).toBe("buildlinx");
    expect(next(null)).toBe("schnau");
    expect(next("buildlinx", worlds.slice(0, 1))).toBeUndefined();
  });
});

describe("worldRepoName", () => {
  it("names a repo by its directory, and the world's root by its repo", () => {
    expect(worldRepoName({ dir: "Repos/buildlinx/cloud/frontend", repo: "x" })).toBe("frontend");
    expect(worldRepoName({ dir: ".", repo: "git.schnau.dev/schnau/world" })).toBe("world");
  });
});

describe("world scope keys", () => {
  it("round-trips a world and the outside of every world, and ignores project keys", () => {
    expect(worldOfScopeKey(worldScopeKey("buildlinx"))).toBe("buildlinx");
    expect(worldOfScopeKey(worldScopeKey(null))).toBeNull();
    expect(worldOfScopeKey("git.schnau.dev/schnau/t3code")).toBeUndefined();
  });
});

describe("worldUsageLabels", () => {
  const mb = (bytes: number) => `${bytes / 1_048_576} MB`;

  it("shows memory against the slice's limit, then its peak and CPU time", () => {
    expect(
      worldUsageLabels(
        {
          memoryCurrentBytes: 512 * 1_048_576,
          memoryPeakBytes: 900 * 1_048_576,
          memoryMaxBytes: 2_048 * 1_048_576,
          cpuSeconds: 192.4,
        },
        mb,
      ),
    ).toEqual({ memory: "512 MB of 2048 MB memory", detail: "peak 900 MB · 3m 12s CPU time" });
  });

  it("leaves out what the slice does not report", () => {
    expect(worldUsageLabels({ memoryCurrentBytes: 1_048_576 }, mb)).toEqual({
      memory: "1 MB memory",
      detail: null,
    });
  });
});

describe("Task World helpers", () => {
  it("quotes safe and shell-special paths or slugs in worldEnterCommand", () => {
    expect(worldEnterCommand("/home/u/worlds/schnau/fix-login")).toBe(
      "world enter /home/u/worlds/schnau/fix-login",
    );
    expect(worldEnterCommand("fix login's bug")).toBe("world enter 'fix login'\\''s bug'");
    expect(worldEnterCommand("-bad")).toBe("world enter '-bad'");
  });

  it("formats active jj worktree labels", () => {
    expect(worldRepoWorktreesLabel(undefined)).toBeNull();
    expect(worldRepoWorktreesLabel([])).toBeNull();
    expect(worldRepoWorktreesLabel(["lead"])).toBe("1 worktree");
    expect(worldRepoWorktreesLabel(["lead", "worker-1"])).toBe("2 worktrees");
  });

  it("summarizes Task World availability, repos, and collaborating threads", () => {
    expect(
      worldSummary({
        world: "schnau",
        path: "/home/u/worlds/schnau/fix-auth",
        available: false,
        slug: "fix-auth",
        repos: [],
        refusals: [],
      }),
    ).toBe("Task World status is unavailable");

    expect(
      worldSummary({
        world: "schnau",
        path: "/home/u/worlds/schnau/fix-auth",
        available: true,
        slug: "fix-auth",
        repos: [
          {
            repo: "git.schnau.dev/schnau/t3code",
            dir: "t3code",
            checkedOut: true,
            dirty: 0,
            commits: 0,
            branches: [],
            worktrees: ["lead", "w1"],
            lostOnTeardown: false,
          },
        ],
        threads: [
          { threadId: "t1" as never, title: "Lead" },
          { threadId: "t2" as never, title: "Worker", worker: "w1" },
        ],
        refusals: [],
      }),
    ).toBe("1 repo checked out · 2 threads");
  });
});
