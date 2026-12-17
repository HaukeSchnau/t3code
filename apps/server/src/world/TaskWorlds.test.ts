// oxlint-disable effecttsgo/node-builtin-import -- Task World tests inspect real host temp directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { buildWorkspaceInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";
import {
  addTaskWorldRepo,
  createTaskWorld,
  ensureTaskWorldEnvDirs,
  findTaskWorld,
  isT3ManagedTaskWorld,
  listTaskWorlds,
  markT3ManagedTaskWorld,
  pushTaskWorldNotes,
  readTaskWorldManifest,
  readTaskWorldStatus,
  removeTaskWorld,
  taskWorldCheckouts,
  taskWorldEnv,
  taskWorldEnvForCwd,
  taskWorldInstructions,
  taskWorldLooseFiles,
} from "./TaskWorlds.ts";
import {
  buildLazyPastaSpec,
  TASK_WORLD_NETNS_IDLE_MS,
  taskWorldLoopbackAddress,
} from "./taskWorldNetns.ts";

function runSync(command: string, args: ReadonlyArray<string>, cwd?: string) {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

describe("TaskWorlds", () => {
  const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-task-worlds-test-"));
  let builtWorldBin: string | undefined;

  beforeAll(() => {
    const goCheck = NodeChildProcess.spawnSync("go", ["version"], { encoding: "utf8" });
    const nativeWorldsDir = NodePath.resolve(import.meta.dirname, "../../../../native/worlds");
    if (goCheck.status === 0 && NodeFS.existsSync(NodePath.join(nativeWorldsDir, "go.mod"))) {
      const binPath = NodePath.join(tmpRoot, "world-bin");
      const build = NodeChildProcess.spawnSync("go", ["build", "-o", binPath, "./cmd/world"], {
        cwd: nativeWorldsDir,
        encoding: "utf8",
        env: { ...process.env, CGO_ENABLED: "0" },
      });
      if (build.status === 0 && NodeFS.existsSync(binPath)) {
        builtWorldBin = binPath;
      }
    }
  });

  afterAll(() => {
    // Restore write bits on any chmod a-w test mirrors before deleting.
    const chmodWritable = (dir: string) => {
      try {
        NodeFS.chmodSync(dir, 0o700);
        for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
          const full = NodePath.join(dir, entry.name);
          if (entry.isDirectory()) chmodWritable(full);
          else if (!entry.isSymbolicLink()) NodeFS.chmodSync(full, 0o600);
        }
      } catch {
        // Best-effort cleanup.
      }
    };
    chmodWritable(tmpRoot);
    NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("reads valid world.toml, walks up nested paths, and rejects malformed or symlinked manifests", () => {
    const worldDir = NodePath.join(tmpRoot, "manifest-world");
    const nestedDir = NodePath.join(worldDir, "t3code", "apps", "server");
    NodeFS.mkdirSync(nestedDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(worldDir, "world.toml"),
      [
        "version = 1",
        'slug = "billing-v2"',
        'area = "schnau"',
        'notes_repo = "git.schnau.dev/schnau/notes"',
        "",
        "[[repos]]",
        'name = "git.schnau.dev/schnau/t3code"',
        'dir = "t3code"',
        'branch = "main"',
        'base_commit = "deadbeef"',
        "",
      ].join("\n"),
    );

    const found = findTaskWorld(nestedDir);
    expect(found).toBeDefined();
    expect(found?.root).toBe(worldDir);
    expect(found?.manifest.slug).toBe("billing-v2");
    expect(found?.manifest.area).toBe("schnau");
    expect(found?.manifest.repos).toHaveLength(1);
    expect(taskWorldCheckouts(found!)[0]).toMatchObject({
      path: NodePath.join(worldDir, "t3code"),
      dir: "t3code",
      version: "deadbeef",
    });

    const badDir = NodePath.join(tmpRoot, "bad-manifest");
    NodeFS.mkdirSync(badDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(badDir, "world.toml"), "");
    expect(readTaskWorldManifest(badDir)).toBeUndefined();

    const symlinkDir = NodePath.join(tmpRoot, "symlink-manifest");
    NodeFS.mkdirSync(symlinkDir, { recursive: true });
    NodeFS.symlinkSync(
      NodePath.join(worldDir, "world.toml"),
      NodePath.join(symlinkDir, "world.toml"),
    );
    expect(readTaskWorldManifest(symlinkDir)).toBeUndefined();

    // Reject reserved and overlapping checkout dirs (matching Go Manifest.Validate).
    const reservedDir = NodePath.join(tmpRoot, "reserved-manifest");
    NodeFS.mkdirSync(reservedDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(reservedDir, "world.toml"),
      'version = 1\nslug = "bad"\narea = "schnau"\n[[repos]]\nname = "a/b"\ndir = ".env"\n',
    );
    expect(readTaskWorldManifest(reservedDir)).toBeUndefined();

    const overlapDir = NodePath.join(tmpRoot, "overlap-manifest");
    NodeFS.mkdirSync(overlapDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(overlapDir, "world.toml"),
      'version = 1\nslug = "bad"\narea = "schnau"\n[[repos]]\nname = "a/b"\ndir = "repos"\n[[repos]]\nname = "a/c"\ndir = "repos/sub"\n',
    );
    expect(readTaskWorldManifest(overlapDir)).toBeUndefined();
  });

  it("creates isolated .env directories, confines symlinks, and exports Env/XDG vars without clobbering provider homes", () => {
    const fakeHome = NodePath.join(tmpRoot, "fake-home");
    NodeFS.mkdirSync(NodePath.join(fakeHome, ".claude"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(fakeHome, ".codex"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(fakeHome, ".claude", ".credentials.json"), "{}");
    NodeFS.writeFileSync(NodePath.join(fakeHome, ".codex", "auth.json"), "{}");

    const worldDir = NodePath.join(tmpRoot, "env-world");
    NodeFS.mkdirSync(worldDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(worldDir, "world.toml"),
      'version = 1\nslug = "env-world"\narea = "schnau"\n',
    );
    const found = findTaskWorld(worldDir)!;
    ensureTaskWorldEnvDirs(worldDir, fakeHome);
    const env = taskWorldEnv(found, fakeHome);

    expect(env.WORLD_DIR).toBe(worldDir);
    expect(env.WORLD_SLUG).toBe("env-world");
    expect(env.WORLD_AREA).toBe("schnau");
    expect(env.TMPDIR).toBe(NodePath.join(worldDir, ".env", "tmp"));
    expect(env.XDG_CACHE_HOME).toBe(NodePath.join(worldDir, ".env", "cache"));
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(env.CODEX_HOME).toBeUndefined();
    expect(env.pnpm_config_package_import_method).toBe("clone-or-copy");
    expect(
      NodeFS.readlinkSync(NodePath.join(worldDir, ".env", "claude", ".credentials.json")),
    ).toBe(NodePath.join(fakeHome, ".claude", ".credentials.json"));
    expect(NodeFS.readlinkSync(NodePath.join(worldDir, ".env", "codex", "auth.json"))).toBe(
      NodePath.join(fakeHome, ".codex", "auth.json"),
    );
    expect(taskWorldEnvForCwd(NodePath.join(tmpRoot, "non-world"), fakeHome)).toEqual({});

    // Symlinked .env/claude pointing outside worldDir must be rejected with zero outside writes.
    const outsideDir = NodePath.join(tmpRoot, "outside-target");
    NodeFS.mkdirSync(outsideDir, { recursive: true });
    const escapeWorld = NodePath.join(tmpRoot, "escape-world");
    NodeFS.mkdirSync(NodePath.join(escapeWorld, ".env"), { recursive: true });
    NodeFS.symlinkSync(outsideDir, NodePath.join(escapeWorld, ".env", "claude"));
    expect(() => ensureTaskWorldEnvDirs(escapeWorld, fakeHome)).toThrow(/symlink/i);
    expect(NodeFS.readdirSync(outsideDir)).toEqual([]);
  });

  it("tracks T3 ownership marker and detects nested loose files while ignoring .world.lock", () => {
    const worldDir = NodePath.join(tmpRoot, "loose-world");
    NodeFS.mkdirSync(NodePath.join(worldDir, ".env"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(worldDir, "repos", "frontend"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(worldDir, "world.toml"),
      'version = 1\nslug = "x"\narea = "schnau"\n',
    );
    NodeFS.writeFileSync(NodePath.join(worldDir, ".world.lock"), "");
    expect(isT3ManagedTaskWorld(worldDir)).toBe(false);
    markT3ManagedTaskWorld(worldDir, "thread-1");
    expect(isT3ManagedTaskWorld(worldDir)).toBe(true);

    expect(taskWorldLooseFiles(worldDir, ["repos/frontend"])).toEqual([]);
    NodeFS.writeFileSync(NodePath.join(worldDir, "repos", "draft.md"), "keep me\n");
    expect(taskWorldLooseFiles(worldDir, ["repos/frontend"])).toEqual(["repos/draft.md"]);
  });

  it("formats Task World runtime instructions and wraps them in buildWorkspaceInstructions", () => {
    const worldDir = NodePath.join(tmpRoot, "instr-world");
    NodeFS.mkdirSync(worldDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(worldDir, "world.toml"),
      'version = 1\nslug = "demo"\narea = "schnau"\n',
    );
    const found = findTaskWorld(worldDir)!;
    const text = taskWorldInstructions({ found, catalogPath: "/catalog" });
    expect(text).toContain("/catalog/schnau/");
    expect(text).toContain("world_add");
    const wrapped = buildWorkspaceInstructions({ cwd: worldDir, worldInstructions: text });
    expect(wrapped).toContain("<task_world>");
    expect(wrapped).toContain("</task_world>");
    expect(buildWorkspaceInstructions({ cwd: worldDir })).toBe("");
  });

  it("builds deterministic lazy pasta netns spec on Linux and returns undefined on macOS", () => {
    const addr1 = taskWorldLoopbackAddress("billing-v2");
    const addr2 = taskWorldLoopbackAddress("billing-v2");
    expect(addr1).toBe(addr2);
    expect(addr1).toMatch(/^127\.(6[4-9]|[7-8]\d|9[0-5])\.\d+\.\d+$/);
    expect(TASK_WORLD_NETNS_IDLE_MS).toBe(15 * 60 * 1000);

    const linuxSpec = buildLazyPastaSpec({
      platform: "linux",
      slug: "billing-v2",
      command: "pnpm",
      args: ["dev"],
    });
    expect(linuxSpec).toBeDefined();
    expect(linuxSpec?.address).toBe(addr1);
    expect(linuxSpec?.command).toBe("pasta");
    expect(linuxSpec?.args).toContain(addr1);
    expect(linuxSpec?.args.slice(-3)).toEqual(["--", "pnpm", "dev"]);

    expect(
      buildLazyPastaSpec({
        platform: "darwin",
        slug: "billing-v2",
        command: "pnpm",
        args: ["dev"],
      }),
    ).toBeUndefined();
  });

  it.effect("commits, rebases, and pushes Task World agent-notes natively", () =>
    Effect.gen(function* () {
      const bareRemote = NodePath.join(tmpRoot, "notes-remote.git");
      const seedClone = NodePath.join(tmpRoot, "notes-seed");
      const worldDir = NodePath.join(tmpRoot, "notes-world");
      const notesDir = NodePath.join(worldDir, "agent-notes");
      runSync("git", ["init", "--bare", bareRemote]);
      runSync("git", ["clone", bareRemote, seedClone]);
      NodeFS.writeFileSync(NodePath.join(seedClone, "README.md"), "# Notes\n");
      runSync("git", ["add", "README.md"], seedClone);
      runSync("git", ["commit", "-m", "init"], seedClone);
      runSync("git", ["push", "origin", "HEAD"], seedClone);

      NodeFS.mkdirSync(worldDir, { recursive: true });
      runSync("git", ["clone", bareRemote, notesDir]);
      runSync("git", ["config", "user.name", "Test"], notesDir);
      runSync("git", ["config", "user.email", "test@example.com"], notesDir);

      // Push a concurrent remote commit to verify rebase before push.
      NodeFS.writeFileSync(NodePath.join(seedClone, "remote.md"), "from remote\n");
      runSync("git", ["add", "remote.md"], seedClone);
      runSync("git", ["commit", "-m", "remote note"], seedClone);
      runSync("git", ["push", "origin", "HEAD"], seedClone);

      NodeFS.writeFileSync(NodePath.join(notesDir, "local.md"), "from task world\n");
      yield* pushTaskWorldNotes(worldDir);

      const files = runSync("git", [
        "--git-dir",
        bareRemote,
        "ls-tree",
        "-r",
        "--name-only",
        "HEAD",
      ]);
      expect(files.split("\n").sort()).toEqual(["README.md", "local.md", "remote.md"]);
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)))),
  );

  it.effect(
    "runs end-to-end create, read-only mirror add, status, list, and safe rm via Go world CLI",
    () =>
      Effect.gen(function* () {
        if (builtWorldBin === undefined) return;

        const cacheRoot = NodePath.join(tmpRoot, "e2e-cache");
        const worldsDir = NodePath.join(tmpRoot, "e2e-worlds");
        const mirrorPath = NodePath.join(cacheRoot, "schnau", "mirrors", "demo.git");
        const srcRepo = NodePath.join(tmpRoot, "e2e-src");

        NodeFS.mkdirSync(NodePath.dirname(mirrorPath), { recursive: true });
        NodeFS.mkdirSync(srcRepo, { recursive: true });
        runSync("git", ["init", "-b", "main"], srcRepo);
        NodeFS.writeFileSync(NodePath.join(srcRepo, "hello.txt"), "hello world\n");
        runSync("git", ["add", "hello.txt"], srcRepo);
        runSync("git", ["commit", "-m", "initial"], srcRepo);
        runSync("git", ["clone", "--mirror", srcRepo, mirrorPath]);

        const headSha = runSync("git", ["--git-dir", mirrorPath, "rev-parse", "refs/heads/main"]);
        NodeFS.writeFileSync(
          NodePath.join(cacheRoot, "schnau", "catalog.json"),
          JSON.stringify({
            world: "schnau",
            repos: [
              {
                name: "git.schnau.dev/schnau/demo",
                mirror: mirrorPath,
                branch: "main",
                commit: headSha,
              },
            ],
          }),
        );

        // Lock mirror strictly read-only to prove zero mirror writes during checkout.
        const chmodReadOnly = (dir: string) => {
          for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
            const full = NodePath.join(dir, entry.name);
            if (entry.isDirectory()) chmodReadOnly(full);
            else if (!entry.isSymbolicLink()) NodeFS.chmodSync(full, 0o444);
          }
          NodeFS.chmodSync(dir, 0o555);
        };
        chmodReadOnly(mirrorPath);

        const created = yield* createTaskWorld({
          slug: "e2e-demo",
          area: "schnau",
          worldsDir,
        });
        expect(created.path).toBe(NodePath.join(worldsDir, "e2e-demo"));
        expect(created.manifest.slug).toBe("e2e-demo");

        const added = yield* addTaskWorldRepo({
          worldDir: created.path,
          repo: "demo",
          cacheDir: cacheRoot,
        });
        expect(added.dir).toBe("demo");
        expect(NodeFS.existsSync(NodePath.join(added.path, "hello.txt"))).toBe(true);

        const listed = yield* listTaskWorlds(worldsDir);
        expect(listed).toHaveLength(1);
        expect(listed[0]?.slug).toBe("e2e-demo");
        expect(listed[0]?.repos).toEqual([{ name: "git.schnau.dev/schnau/demo", dir: "demo" }]);

        // Leading-dash repo arg must be treated as positional after `--`, never as a CLI flag.
        const flagInjectExit = yield* Effect.exit(
          addTaskWorldRepo({
            worldDir: created.path,
            repo: "--help",
            cacheDir: cacheRoot,
          }),
        );
        expect(flagInjectExit._tag).toBe("Failure");

        // Safe remove succeeds on a clean Task World, refuses on a dirty one, and force removes it.
        const cleanWorld = yield* createTaskWorld({
          slug: "e2e-clean",
          area: "schnau",
          worldsDir,
        });
        yield* removeTaskWorld(cleanWorld.path, false);
        expect(NodeFS.existsSync(cleanWorld.path)).toBe(false);

        NodeFS.writeFileSync(NodePath.join(added.path, "uncommitted.txt"), "keep me\n");
        const dirtyStatus = yield* readTaskWorldStatus(created.path);
        expect(dirtyStatus.repos[0]?.lostOnTeardown).toBe(true);
        const safeRemoveExit = yield* Effect.exit(removeTaskWorld(created.path, false));
        expect(safeRemoveExit._tag).toBe("Failure");
        expect(NodeFS.existsSync(created.path)).toBe(true);

        yield* removeTaskWorld(created.path, true);
        expect(NodeFS.existsSync(created.path)).toBe(false);
      }).pipe(
        Effect.provide(ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer))),
        Effect.provideService(HostProcess.Environment, {
          ...process.env,
          ...(builtWorldBin === undefined ? {} : { T3CODE_WORLD_BINARY: builtWorldBin }),
        }),
      ),
  );
});
