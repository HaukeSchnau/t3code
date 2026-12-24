// oxlint-disable effecttsgo/node-builtin-import -- Task World tests inspect real host temp directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { buildWorkspaceInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { provenCopyMark, shelvingAsideDir, taskWorldShelfDirFor } from "../capsules/shelvedDir.ts";
import {
  clearShelvedCopy,
  settleLeftovers,
  shelveFolder,
  unshelveFolder,
} from "../capsules/taskWorldShelf.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  addTaskWorldRepo,
  canonicalTaskWorldPath,
  clearTaskWorldMoveOwner,
  createTaskWorld,
  ensureTaskWorldEnvDirs,
  findTaskWorld,
  isConfinedTaskWorldRoot,
  isT3ManagedTaskWorld,
  listTaskWorlds,
  markT3ManagedTaskWorld,
  markTaskWorldMoveOwner,
  packTaskWorld,
  prepareTaskWorldWorker,
  pushTaskWorldNotes,
  readTaskWorldManifest,
  readTaskWorldMoveOwner,
  readTaskWorldStatus,
  readTaskWorldWork,
  removeTaskWorld,
  removeTaskWorldWorker,
  rewriteTaskWorldPath,
  shelvedTaskWorldMatch,
  taskWorldCheckouts,
  taskWorldEnv,
  taskWorldEnvForCwd,
  taskWorldInstructions,
  taskWorldLooseFiles,
  taskWorldWorkerAt,
  unpackTaskWorld,
  verifyTaskWorldCapsule,
} from "./TaskWorlds.ts";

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
    expect(env.XDG_CACHE_HOME).toBeUndefined();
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
    NodeFS.mkdirSync(NodePath.join(worldDir, ".worktrees", "w1", "repos", "frontend"), {
      recursive: true,
    });
    NodeFS.writeFileSync(
      NodePath.join(worldDir, ".worktrees", "w1", "scratch.txt"),
      "worker scratch\n",
    );
    // A regular file standing at a repo path inside a worker must still be reported as loose.
    NodeFS.mkdirSync(NodePath.join(worldDir, ".worktrees", "w2", "repos"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(worldDir, ".worktrees", "w2", "repos", "frontend"),
      "not a dir\n",
    );
    expect(taskWorldLooseFiles(worldDir, ["repos/frontend"])).toEqual([
      ".worktrees/w1/scratch.txt",
      ".worktrees/w2/repos/frontend",
      "repos/draft.md",
    ]);

    // A symlinked `.worktrees` root must be flagged without traversing outside the Task World.
    const symlinkWorld = NodePath.join(tmpRoot, "loose-symlink-world");
    const outsideWorktrees = NodePath.join(tmpRoot, "outside-worktrees");
    NodeFS.mkdirSync(symlinkWorld, { recursive: true });
    NodeFS.mkdirSync(outsideWorktrees, { recursive: true });
    NodeFS.symlinkSync(outsideWorktrees, NodePath.join(symlinkWorld, ".worktrees"));
    expect(taskWorldLooseFiles(symlinkWorld, [])).toEqual([".worktrees"]);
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
    expect(text).toContain("agent-service run <name> --port auto");
    const wrapped = buildWorkspaceInstructions({ cwd: worldDir, worldInstructions: text });
    expect(wrapped).toContain("<task_world>");
    expect(wrapped).toContain("</task_world>");
    expect(buildWorkspaceInstructions({ cwd: worldDir })).toBe("");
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

        // Parallel multi-agent jj workspaces: lead makes an uncommitted edit, two workers branch from
        // live `@` without colliding, lead merges both via jj, and workers clean up without mirror writes.
        NodeFS.writeFileSync(NodePath.join(added.path, "lead.txt"), "from lead live @\n");
        const alpha = yield* prepareTaskWorldWorker({
          worldDir: created.path,
          worker: "w-alpha",
          rev: "@",
        });
        const beta = yield* prepareTaskWorldWorker({
          worldDir: created.path,
          worker: "w-beta",
          rev: "@",
        });
        const alphaRepo = NodePath.join(alpha.path, "demo");
        const betaRepo = NodePath.join(beta.path, "demo");
        expect(NodeFS.readFileSync(NodePath.join(alphaRepo, "lead.txt"), "utf8")).toBe(
          "from lead live @\n",
        );
        expect(NodeFS.readFileSync(NodePath.join(betaRepo, "lead.txt"), "utf8")).toBe(
          "from lead live @\n",
        );

        NodeFS.writeFileSync(NodePath.join(alphaRepo, "alpha.txt"), "alpha work\n");
        NodeFS.writeFileSync(NodePath.join(betaRepo, "beta.txt"), "beta work\n");
        expect(NodeFS.existsSync(NodePath.join(alphaRepo, "beta.txt"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(betaRepo, "alpha.txt"))).toBe(false);

        const foundCreated = findTaskWorld(alpha.path)!;
        expect(taskWorldWorkerAt(foundCreated, alpha.path)).toEqual({
          worker: "w-alpha",
          root: alpha.path,
        });
        expect(taskWorldCheckouts(foundCreated, alpha.path)[0]?.path).toBe(alphaRepo);
        expect(
          taskWorldInstructions({
            found: foundCreated,
            catalogPath: "/catalog",
            cwd: alpha.path,
          }),
        ).toContain("w-alpha");

        const withWorkersStatus = yield* readTaskWorldStatus(created.path);
        expect(withWorkersStatus.repos[0]?.worktrees).toEqual(["w-alpha", "w-beta"]);

        // Duplicate prepareTaskWorldWorker for an existing worker must fail on EEXIST without
        // rolling back or deleting the live worker's checkout or files.
        const duplicateWorkerExit = yield* Effect.exit(
          prepareTaskWorldWorker({
            worldDir: created.path,
            worker: "w-alpha",
            rev: "@",
          }),
        );
        expect(duplicateWorkerExit._tag).toBe("Failure");
        expect(NodeFS.readFileSync(NodePath.join(alphaRepo, "alpha.txt"), "utf8")).toBe(
          "alpha work\n",
        );

        // Nested grandchild branches directly from w-alpha's live uncommitted edits before commit.
        const grandchild = yield* prepareTaskWorldWorker({
          worldDir: created.path,
          worker: "w-grandchild",
          parentWorker: "w-alpha",
        });
        expect(
          NodeFS.readFileSync(NodePath.join(grandchild.path, "demo", "alpha.txt"), "utf8"),
        ).toBe("alpha work\n");
        yield* removeTaskWorldWorker({ worldDir: created.path, worker: "w-grandchild" });

        // Snapshot both worker edits and merge into lead via jj.
        runSync("jj", ["--no-pager", "-R", alphaRepo, "commit", "-m", "alpha work"]);
        runSync("jj", ["--no-pager", "-R", betaRepo, "commit", "-m", "beta work"]);

        runSync("jj", [
          "--no-pager",
          "-R",
          added.path,
          "new",
          '"w-alpha:demo"@-',
          '"w-beta:demo"@-',
        ]);
        expect(NodeFS.readFileSync(NodePath.join(added.path, "alpha.txt"), "utf8")).toBe(
          "alpha work\n",
        );
        expect(NodeFS.readFileSync(NodePath.join(added.path, "beta.txt"), "utf8")).toBe(
          "beta work\n",
        );

        // Removing both clean workers removes only .worktrees/<worker>, keeping parent Task World intact.
        yield* removeTaskWorldWorker({ worldDir: created.path, worker: "w-alpha" });
        yield* removeTaskWorldWorker({ worldDir: created.path, worker: "w-beta" });
        expect(NodeFS.existsSync(alpha.path)).toBe(false);
        expect(NodeFS.existsSync(beta.path)).toBe(false);
        expect(NodeFS.existsSync(added.path)).toBe(true);

        // Symlinked worker directory pointing outside .worktrees must be rejected with zero outside deletes.
        const outsideVictim = NodePath.join(tmpRoot, "worker-escape-victim");
        NodeFS.mkdirSync(outsideVictim, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(outsideVictim, "keep.txt"), "safe\n");
        NodeFS.mkdirSync(NodePath.join(created.path, ".worktrees"), { recursive: true });
        NodeFS.symlinkSync(outsideVictim, NodePath.join(created.path, ".worktrees", "w-escape"));
        const escapeExit = yield* Effect.exit(
          removeTaskWorldWorker({ worldDir: created.path, worker: "w-escape" }),
        );
        expect(escapeExit._tag).toBe("Failure");
        expect(NodeFS.existsSync(NodePath.join(outsideVictim, "keep.txt"))).toBe(true);

        // Nested prepareTaskWorldWorker from a symlinked parentWorker must fail rather than falling back.
        const nestedEscapeExit = yield* Effect.exit(
          prepareTaskWorldWorker({
            worldDir: created.path,
            worker: "w-nested-escape",
            parentWorker: "w-escape",
          }),
        );
        expect(nestedEscapeExit._tag).toBe("Failure");
        expect(
          NodeFS.existsSync(NodePath.join(created.path, ".worktrees", "w-nested-escape")),
        ).toBe(false);
        NodeFS.unlinkSync(NodePath.join(created.path, ".worktrees", "w-escape"));

        // Pack into a Slim Capsule and unpack into a second target path (simulating Linux -> m1),
        // preserving uncommitted files, jj history, and rebinding alternates to the read-only mirror.
        const capsuleOut = NodePath.join(tmpRoot, "slim-capsule-out");
        const packed = yield* packTaskWorld({
          worldDir: created.path,
          outDir: capsuleOut,
          shelf: true,
        });
        expect(packed.slug).toBe("e2e-demo");
        expect(packed.repoCount).toBe(1);
        expect(packed.archiveBytes).toBeGreaterThan(0);

        // Only a capsule that matches its world may stand in for it.
        const proven = yield* verifyTaskWorldCapsule({
          worldDir: created.path,
          sourceDir: created.path,
          capsuleDir: capsuleOut,
          cacheDir: cacheRoot,
        });
        expect(proven.files).toBeGreaterThan(0);
        const archivePath = NodePath.join(capsuleOut, "world.tar.gz");
        const archive = NodeFS.readFileSync(archivePath);
        NodeFS.writeFileSync(archivePath, archive.subarray(0, archive.length - 100));
        const damaged = yield* verifyTaskWorldCapsule({
          worldDir: created.path,
          sourceDir: created.path,
          capsuleDir: capsuleOut,
          cacheDir: cacheRoot,
        }).pipe(Effect.flip);
        expect(damaged.message).toContain("world.tar.gz");
        NodeFS.writeFileSync(archivePath, archive);

        const unpackedDir = NodePath.join(tmpRoot, "m1-worlds", "e2e-demo");
        const unpacked = yield* unpackTaskWorld({
          fromDir: capsuleOut,
          toDir: unpackedDir,
          cacheDir: cacheRoot,
        });
        expect(unpacked.path).toBe(unpackedDir);
        expect(NodeFS.readFileSync(NodePath.join(unpackedDir, "demo", "alpha.txt"), "utf8")).toBe(
          "alpha work\n",
        );
        expect(
          rewriteTaskWorldPath(
            NodePath.join(created.path, ".worktrees", "w-alpha"),
            created.path,
            unpackedDir,
          ),
        ).toBe(NodePath.join(unpackedDir, ".worktrees", "w-alpha"));
        expect(
          rewriteTaskWorldPath(NodePath.join(created.path, "..foo"), created.path, unpackedDir),
        ).toBe(NodePath.join(unpackedDir, "..foo"));
        expect(
          shelvedTaskWorldMatch(NodePath.join(unpackedDir, ".worktrees", "w-alpha"), [
            NodePath.join(tmpRoot, "m1-worlds"),
          ]),
        ).toEqual({ slug: "e2e-demo", worldRoot: canonicalTaskWorldPath(unpackedDir) });
        expect(isConfinedTaskWorldRoot(unpackedDir, [NodePath.join(tmpRoot, "m1-worlds")])).toBe(
          true,
        );
        expect(isConfinedTaskWorldRoot(tmpRoot, [NodePath.join(tmpRoot, "m1-worlds")])).toBe(false);
        // A replacement symlink standing at a configured world path pointing to another valid world must be rejected.
        const replacementLink = NodePath.join(tmpRoot, "m1-worlds", "symlink-world");
        NodeFS.symlinkSync(unpackedDir, replacementLink);
        expect(
          isConfinedTaskWorldRoot(replacementLink, [NodePath.join(tmpRoot, "m1-worlds")]),
        ).toBe(false);
        // Worker attribution must canonicalize both root and cwd across symlinks.
        const symlinkedFound = findTaskWorld(replacementLink);
        expect(symlinkedFound).toBeDefined();
        const canonicalWorkerCwd = NodePath.join(
          canonicalTaskWorldPath(unpackedDir),
          ".worktrees",
          "w-alpha",
        );
        expect(taskWorldWorkerAt(symlinkedFound!, canonicalWorkerCwd)?.worker).toBe("w-alpha");
        NodeFS.unlinkSync(replacementLink);
        // Nested configured roots must pick the longest matching root.
        const outerRoot = NodePath.join(tmpRoot, "nested-worlds");
        const innerRoot = NodePath.join(outerRoot, "team");
        expect(
          shelvedTaskWorldMatch(NodePath.join(innerRoot, "demo", ".worktrees", "w1"), [
            outerRoot,
            innerRoot,
          ]),
        ).toEqual({
          slug: "demo",
          worldRoot: canonicalTaskWorldPath(NodePath.join(innerRoot, "demo")),
        });
        // Two configured worlds roots sharing the same slug must produce distinct shelf keys.
        expect(
          taskWorldShelfDirFor(
            tmpRoot,
            "shared-slug",
            NodePath.join(tmpRoot, "worlds-a", "shared-slug"),
          ),
        ).not.toBe(
          taskWorldShelfDirFor(
            tmpRoot,
            "shared-slug",
            NodePath.join(tmpRoot, "worlds-b", "shared-slug"),
          ),
        );
        // Move-owner markers identify worlds staged by a specific inbound move and ignore symlinks.
        markTaskWorldMoveOwner(unpackedDir, "move-123");
        expect(readTaskWorldMoveOwner(unpackedDir)).toBe("move-123");
        const symlinkWorld = NodePath.join(tmpRoot, "symlink-move-world");
        NodeFS.symlinkSync(unpackedDir, symlinkWorld);
        expect(readTaskWorldMoveOwner(symlinkWorld)).toBeUndefined();
        clearTaskWorldMoveOwner(unpackedDir);
        expect(readTaskWorldMoveOwner(unpackedDir)).toBeUndefined();
        yield* removeTaskWorld(unpackedDir, true);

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

  it.effect("removes a world's folder only once its capsule stands, whatever step fails", () =>
    Effect.gen(function* () {
      if (builtWorldBin === undefined || (yield* HostProcess.Platform) !== "linux") return;
      const base = NodePath.join(tmpRoot, "shelf-base");
      const worldsDir = NodePath.join(tmpRoot, "shelf-worlds");
      const { path: root } = yield* createTaskWorld({ slug: "due", area: "schnau", worldsDir });
      const work = NodePath.join(root, "findings.md");
      NodeFS.writeFileSync(work, "a week of findings\n");
      const shelf = taskWorldShelfDirFor(base, "due", root);
      // What git says about it may hold anything, so only the cause carries it.
      const notes = NodePath.join(root, "agent-notes");
      NodeFS.mkdirSync(notes);
      const unread = yield* readTaskWorldWork(root).pipe(Effect.flip);
      expect(unread.message).toContain("The unpushed work of agent-notes can't be read.");
      expect(unread.message).not.toContain("git");
      expect(unread.cause).toContain("git");
      NodeFS.rmdirSync(notes);
      const seen: Array<string> = [];
      const shelveIt = (
        overrides: Partial<Parameters<typeof shelveFolder<{ message: string }, never>>[0]> = {},
      ) =>
        readTaskWorldWork(root).pipe(
          Effect.flatMap(({ asOf }) =>
            shelveFolder<{ message: string }, never>({
              baseDir: base,
              slug: "due",
              root,
              asOf,
              stop: Effect.void,
              stillDue: Effect.void,
              record: () => Effect.void,
              unrecord: Effect.sync(() => void seen.push("unrecorded")),
              onCapsuleFailed: (reason) => void seen.push(reason),
              ...overrides,
            }),
          ),
        );
      const expectUntouched = () => {
        expect(NodeFS.readFileSync(work, "utf8")).toBe("a week of findings\n");
        expect(NodeFS.readdirSync(worldsDir)).toEqual(["due"]);
        expect(NodeFS.existsSync(shelf)).toBe(false);
        expect(NodeFS.existsSync(`${shelf}.packing`)).toBe(false);
      };
      const no = (message: string) => Effect.fail({ message });

      expect((yield* shelveIt({ stop: no("a turn started") }).pipe(Effect.flip)).message).toBe(
        "a turn started",
      );
      expectUntouched();
      // The user reopened its thread while it was packed.
      yield* shelveIt({ stillDue: no("not settled") }).pipe(Effect.flip);
      expectUntouched();
      // Something shows up in it only after the comparison.
      let asked = 0;
      const second = yield* shelveIt({
        stillDue: Effect.suspend(() => (++asked === 2 ? no("a process runs in it") : Effect.void)),
      }).pipe(Effect.flip);
      expect(second.message).toBe("a process runs in it");
      expectUntouched();
      expect(seen).toEqual([]);
      yield* shelveIt({ record: () => no("database is locked") }).pipe(Effect.flip);
      expectUntouched();
      expect(seen.splice(0)).toEqual(["unrecorded"]);
      // The server stops while the folder is aside.
      const reached = yield* Deferred.make<void>();
      const cut = yield* shelveIt({
        stillDue: Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      expect(NodeFS.existsSync(root)).toBe(false);
      yield* Fiber.interrupt(cut);
      expectUntouched();
      const writer = NodeFS.openSync(work, "r+");
      const held = yield* shelveIt().pipe(Effect.flip);
      NodeFS.closeSync(writer);
      expect(held.message).toContain("findings.md: a process has it open for writing");
      expect(seen.splice(0)).toEqual([held.message]);
      expectUntouched();
      // It is in the capsule, but nobody asked whether the host packs a world with such work.
      const late = NodePath.join(root, "late.md");
      const unseen = yield* shelveIt({
        stop: Effect.sync(() => NodeFS.writeFileSync(late, "written after the work was read\n")),
      }).pipe(Effect.flip);
      expect(unseen.message).toContain("after its work was read");
      NodeFS.rmSync(late);
      seen.length = 0;
      expectUntouched();

      const { archiveBytes } = yield* shelveIt({
        record: () =>
          Effect.sync(() => {
            expect(NodeFS.existsSync(NodePath.join(shelf, "capsule.json"))).toBe(true);
            expect(NodeFS.existsSync(root)).toBe(false);
          }),
      });
      expect(archiveBytes).toBeGreaterThan(0);
      expect(NodeFS.readdirSync(worldsDir)).toEqual([]);

      // A crash left a copy beside the capsule: it goes only once it was compared again.
      const copy = NodePath.join(worldsDir, ".t3-shelved-due-0123abcd");
      const clear = clearShelvedCopy({
        baseDir: base,
        copy,
        root,
        processes: Effect.succeed([]),
        mayDelete: Effect.void,
      });
      const restore = unpackTaskWorld({ fromDir: shelf, toDir: copy, finalDir: root });
      yield* restore;
      yield* clear;
      expect(NodeFS.readdirSync(worldsDir)).toEqual([]);
      yield* restore;
      NodeFS.writeFileSync(NodePath.join(copy, "findings.md"), "written since the crash\n");
      expect((yield* clear.pipe(Effect.flip)).message).toContain("findings.md has changed");
      NodeFS.renameSync(shelf, `${shelf}.unpacked`);
      expect((yield* clear.pipe(Effect.flip)).message).toContain("no capsule is left");
      expect(NodeFS.readdirSync(worldsDir)).toEqual([NodePath.basename(copy)]);
      // The same crash while T3 deleted a copy it had compared.
      const mark = provenCopyMark(base, copy);
      NodeFS.mkdirSync(NodePath.dirname(mark), { recursive: true });
      NodeFS.writeFileSync(mark, "");
      yield* clear;
      expect(NodeFS.readdirSync(worldsDir)).toEqual([]);
      expect(NodeFS.existsSync(mark)).toBe(false);
      NodeFS.renameSync(`${shelf}.unpacked`, shelf);
      // A crash right after the capsule was published, seen through a link to the worlds folder.
      yield* unpackTaskWorld({ fromDir: shelf, toDir: shelvingAsideDir(root), finalDir: root });
      const linked = NodePath.join(tmpRoot, "linked-worlds");
      NodeFS.symlinkSync(worldsDir, linked);
      const kept: Array<string> = [];
      const settle = (mayDelete: Effect.Effect<void, { message: string }>) =>
        settleLeftovers({
          baseDir: base,
          worldsRoot: linked,
          mayDelete,
          processes: (dir) => Effect.succeed(dir.startsWith(worldsDir) ? [] : ["wrong path"]),
          onKept: (_, error) => Effect.sync(() => void kept.push(error.message)),
        });
      // A host told to pack nothing deletes nothing either.
      yield* settle(no("stopped"));
      let deletes = 0;
      yield* settle(
        Effect.suspend(() => (++deletes === 1 ? Effect.void : no("stopped meanwhile"))),
      );
      expect(kept.splice(0)).toEqual(["stopped", "stopped meanwhile"]);
      expect(NodeFS.readdirSync(worldsDir)).toEqual([
        expect.stringMatching(/^\.t3-shelved-due-[0-9a-f]{8}$/),
      ]);
      yield* settle(Effect.void);
      expect(kept).toEqual([]);
      expect(NodeFS.readdirSync(worldsDir)).toEqual([]);
      expect(NodeFS.existsSync(NodePath.join(shelf, "capsule.json"))).toBe(true);

      // A new world of the same name must not replace the capsule.
      yield* createTaskWorld({ slug: "due", area: "schnau", worldsDir });
      const taken = yield* shelveIt().pipe(Effect.flip);
      expect(taken.message).toContain("an earlier capsule of it is in");
      NodeFS.writeFileSync(NodePath.join(root, "new.md"), "in the new world\n");
      // An earlier unpacking was cut off halfway.
      const staging = NodePath.join(worldsDir, ".t3-unshelving-due");
      NodeFS.mkdirSync(NodePath.join(staging, "half"), { recursive: true });
      // A damaged capsule leaves everything as it is.
      const archive = NodePath.join(shelf, "world.tar.gz");
      const intact = NodeFS.readFileSync(archive);
      NodeFS.truncateSync(archive, intact.length - 20);
      yield* unshelveFolder({ baseDir: base, root }).pipe(Effect.flip);
      expect(NodeFS.readdirSync(worldsDir)).toEqual(["due"]);
      expect(NodeFS.existsSync(archive)).toBe(true);
      NodeFS.writeFileSync(archive, intact);
      const stray = yield* unshelveFolder({ baseDir: base, root });
      expect(NodeFS.readFileSync(work, "utf8")).toBe("a week of findings\n");
      expect(NodeFS.readFileSync(NodePath.join(stray!, "new.md"), "utf8")).toBe(
        "in the new world\n",
      );
      expect(NodeFS.readdirSync(worldsDir).toSorted()).toEqual(["due", NodePath.basename(stray!)]);
      expect(NodeFS.readdirSync(NodePath.dirname(shelf))).toEqual([]);
    }).pipe(
      Effect.provide(ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer))),
      Effect.provideServiceEffect(
        HostProcess.Environment,
        Effect.sync(() => ({
          ...process.env,
          ...(builtWorldBin === undefined ? {} : { T3CODE_WORLD_BINARY: builtWorldBin }),
        })),
      ),
    ),
  );
});
