// oxlint-disable effecttsgo/node-builtin-import -- task worlds are plain host directories identified by world.toml.
/**
 * Collaborative Task Worlds (Path C, fu-684d1cb6 / fu-69cef423): plain host directories
 * (`~/worlds/<slug>`) with `world.toml`, checked-out `--shared` git + colocated jj repos,
 * portable Env/XDG scoping (`.env/`), and zero bwrap/unionfs-fuse/systemd overhead.
 * Works identically on Linux and macOS (m1) alongside legacy `worldfs` thread worlds.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  WorldId,
  WorldSettings,
  WorldThreadRepo,
  WorldThreadStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

import {
  ManagedWorkspaceError,
  runWorkspaceCommand,
  runWorkspaceCommandOrFail,
} from "../workspace/WorkspaceCommand.ts";
import type { WorldCheckout } from "./worldStatus.ts";

const TASK_WORLD_MANIFEST = "world.toml";
const TASK_WORLD_MANAGED_MARKER = ".env/t3-managed.json";

const SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const AREA_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const RESERVED_TOP_LEVEL = new Set([
  TASK_WORLD_MANIFEST,
  ".world.lock",
  ".env",
  ".worktrees",
  "agent-notes",
  ".git",
  ".jj",
]);

const List = <S extends Schema.Top>(item: S) => Schema.NullOr(Schema.Array(item));

export interface TaskWorldRepoManifest {
  readonly name: string;
  readonly dir: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly addedAt: string | undefined;
}

export interface TaskWorldManifest {
  readonly version: number;
  readonly slug: string;
  readonly area: string;
  readonly createdAt: string | undefined;
  readonly notesRepo: string | undefined;
  readonly originDir: string | undefined;
  readonly repos: ReadonlyArray<TaskWorldRepoManifest>;
}

export interface FoundTaskWorld {
  readonly root: string;
  readonly manifest: TaskWorldManifest;
}

const RawTomlRepo = Schema.Struct({
  name: Schema.String,
  dir: Schema.String,
  branch: Schema.optional(Schema.String),
  base_commit: Schema.optional(Schema.String),
  added_at: Schema.optional(Schema.Unknown),
});

const RawTomlManifest = Schema.Struct({
  version: Schema.Number,
  slug: Schema.String,
  area: Schema.String,
  created_at: Schema.optional(Schema.Unknown),
  notes_repo: Schema.optional(Schema.String),
  origin_dir: Schema.optional(Schema.String),
  repos: Schema.optional(Schema.Array(RawTomlRepo)),
});

const decodeTomlManifest = Schema.decodeUnknownSync(RawTomlManifest);

function formatTomlDate(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.length > 0) return value;
  return undefined;
}

function isValidRelativeRepoPath(value: string): boolean {
  if (value === "" || value.includes("@") || value.includes("\0") || value.includes("\\")) {
    return false;
  }
  return value.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** Reads and validates `<worldDir>/world.toml`, returning undefined when absent or malformed. */
export function readTaskWorldManifest(worldDir: string): TaskWorldManifest | undefined {
  const manifestPath = NodePath.join(worldDir, TASK_WORLD_MANIFEST);
  let raw: string;
  try {
    const st = NodeFS.lstatSync(manifestPath);
    if (!st.isFile()) return undefined;
    raw = NodeFS.readFileSync(manifestPath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = decodeTomlManifest(parseToml(raw));
    if (
      parsed.version !== 1 ||
      !SLUG_PATTERN.test(parsed.slug) ||
      !AREA_PATTERN.test(parsed.area)
    ) {
      return undefined;
    }
    const repos: Array<TaskWorldRepoManifest> = [];
    const seenDirs: Array<string> = [];
    for (const r of parsed.repos ?? []) {
      if (!isValidRelativeRepoPath(r.name) || !isValidRelativeRepoPath(r.dir)) return undefined;
      const topSegment = r.dir.split("/")[0] ?? "";
      if (RESERVED_TOP_LEVEL.has(topSegment)) return undefined;
      if (
        seenDirs.some(
          (prev) => prev === r.dir || prev.startsWith(`${r.dir}/`) || r.dir.startsWith(`${prev}/`),
        )
      ) {
        return undefined;
      }
      seenDirs.push(r.dir);
      repos.push({
        name: r.name,
        dir: r.dir,
        branch: r.branch ?? "",
        baseCommit: r.base_commit ?? "",
        addedAt: formatTomlDate(r.added_at),
      });
    }
    return {
      version: parsed.version,
      slug: parsed.slug,
      area: parsed.area,
      createdAt: formatTomlDate(parsed.created_at),
      notesRepo: parsed.notes_repo,
      originDir: parsed.origin_dir,
      repos,
    };
  } catch {
    return undefined;
  }
}

/** Walks up from `cwd` looking for a valid `world.toml`. */
export function findTaskWorld(cwd: string | null | undefined): FoundTaskWorld | undefined {
  if (!cwd) return undefined;
  let current = NodePath.resolve(cwd);
  for (;;) {
    const manifest = readTaskWorldManifest(current);
    if (manifest !== undefined) {
      return { root: current, manifest };
    }
    const parent = NodePath.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function isTaskWorld(cwd: string | null | undefined): boolean {
  return findTaskWorld(cwd) !== undefined;
}

function defaultCatalogPath(platform: NodeJS.Platform, home: string = NodeOS.homedir()): string {
  return platform === "darwin" ? NodePath.join(home, "catalog") : "/catalog";
}

export function defaultWorldsDir(home: string = NodeOS.homedir()): string {
  return NodePath.join(home, "worlds");
}

export function configuredWorldsDir(
  settings: WorldSettings | undefined,
  home: string = NodeOS.homedir(),
): string {
  return settings?.worldsDir ?? defaultWorldsDir(home);
}

export function configuredCatalogPath(
  settings: WorldSettings | undefined,
  platform: NodeJS.Platform,
  home: string = NodeOS.homedir(),
): string {
  return settings?.catalogPath ?? defaultCatalogPath(platform, home);
}

export function hasTaskModeWorld(worlds: Readonly<Record<WorldId, WorldSettings>>): boolean {
  return Object.values(worlds).some((world) => world.mode === "task");
}

/** Resolves the `world` CLI binary: env override -> sibling of active release launcher -> `world` on PATH. */
function resolveWorldBinary(environment: NodeJS.ProcessEnv): string {
  const override = environment.T3CODE_WORLD_BINARY?.trim();
  if (override) return override;
  const launcher = environment.T3CODE_EXECUTION_LAUNCHER?.trim();
  if (launcher) {
    const sibling = NodePath.join(NodePath.dirname(launcher), "world");
    if (NodeFS.existsSync(sibling)) return sibling;
  }
  return "world";
}

function ensureConfinedDir(parentReal: string, name: string): string {
  const target = NodePath.join(parentReal, name);
  const assertRealDir = () => {
    const st = NodeFS.lstatSync(target);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing to traverse symlink or non-directory at ${target}`);
    }
  };
  let exists = false;
  try {
    assertRealDir();
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!exists) {
    try {
      NodeFS.mkdirSync(target, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      assertRealDir();
    }
  }
  const realTarget = NodeFS.realpathSync(target);
  if (realTarget !== target) {
    throw new Error(`refusing to leave Task World root via ${target}`);
  }
  return realTarget;
}

/** Ensures `.env/{tmp,claude,codex,cache}` exist strictly inside `worldDir` without following symlinks. */
export function ensureTaskWorldEnvDirs(worldDir: string, home: string = NodeOS.homedir()): void {
  const realWorld = NodeFS.realpathSync(worldDir);
  const envReal = ensureConfinedDir(realWorld, ".env");
  ensureConfinedDir(envReal, "tmp");
  const claudeReal = ensureConfinedDir(envReal, "claude");
  const codexReal = ensureConfinedDir(envReal, "codex");
  ensureConfinedDir(envReal, "cache");

  const linkIfPresent = (src: string, parentReal: string, name: string) => {
    try {
      NodeFS.lstatSync(src);
    } catch {
      return;
    }
    const dst = NodePath.join(parentReal, name);
    try {
      const existing = NodeFS.lstatSync(dst);
      if (!existing.isSymbolicLink()) return;
      NodeFS.unlinkSync(dst);
    } catch {
      // Destination absent.
    }
    try {
      NodeFS.symlinkSync(src, dst);
    } catch {
      // Concurrent setup already wrote the link.
    }
  };
  for (const name of [
    ".credentials.json",
    "settings.json",
    "settings.local.json",
    "skills",
    "plugins",
  ]) {
    linkIfPresent(NodePath.join(home, ".claude", name), claudeReal, name);
  }
  for (const name of ["auth.json", "config.toml", "skills", "plugins"]) {
    linkIfPresent(NodePath.join(home, ".codex", name), codexReal, name);
  }
}

/** Records that T3 created this Task World instance, so sweeps never delete human CLI worlds. */
export function markT3ManagedTaskWorld(worldDir: string, threadId: string): void {
  const realWorld = NodeFS.realpathSync(worldDir);
  const envReal = ensureConfinedDir(realWorld, ".env");
  NodeFS.writeFileSync(
    NodePath.join(envReal, "t3-managed.json"),
    `${JSON.stringify({ createdBy: "t3", threadId }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

/** True only when T3 created this specific Task World directory instance. */
export function isT3ManagedTaskWorld(worldDir: string): boolean {
  try {
    const marker = NodePath.join(worldDir, TASK_WORLD_MANAGED_MARKER);
    const st = NodeFS.lstatSync(marker);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Lists files/directories in `worldDir` outside reserved metadata and checked-out repo paths.
 * Walks intermediate parent dirs of nested checkouts (e.g. `repos/frontend` checks `repos/`).
 */
export function taskWorldLooseFiles(
  worldDir: string,
  repoDirs: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const exactRepos = new Set(repoDirs);
  const repoAncestors = new Set<string>();
  for (const dir of repoDirs) {
    const parts = dir.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      repoAncestors.add(parts.slice(0, i).join("/"));
    }
  }
  const loose: Array<string> = [];
  const walk = (relDir: string) => {
    const fullDir = relDir === "" ? worldDir : NodePath.join(worldDir, relDir);
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(fullDir, { withFileTypes: true });
    } catch {
      loose.push(relDir || "<unreadable>");
      return;
    }
    for (const entry of entries) {
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (relDir === "" && RESERVED_TOP_LEVEL.has(entry.name)) continue;
      if (exactRepos.has(rel)) continue;
      if (repoAncestors.has(rel) && entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(rel);
        continue;
      }
      loose.push(rel);
    }
  };
  walk("");
  return loose;
}

/**
 * Portable Env/XDG variables isolating a Task World's temp files, caches, and pnpm store.
 * Leaves `CLAUDE_CONFIG_DIR` and `CODEX_HOME` to T3's provider adapters so session transcripts,
 * fork, background compaction, rewind, and custom provider accounts keep working.
 */
export function taskWorldEnv(
  found: FoundTaskWorld,
  home: string = NodeOS.homedir(),
): Record<string, string> {
  ensureTaskWorldEnvDirs(found.root, home);
  const envDir = NodePath.join(found.root, ".env");
  const sharedPnpmStore = NodePath.join(home, ".local", "share", "pnpm", "store");
  return {
    WORLD_DIR: found.root,
    WORLD_SLUG: found.manifest.slug,
    WORLD_AREA: found.manifest.area,
    TMPDIR: NodePath.join(envDir, "tmp"),
    XDG_CACHE_HOME: NodePath.join(envDir, "cache"),
    pnpm_config_store_dir: sharedPnpmStore,
    npm_config_store_dir: sharedPnpmStore,
    pnpm_config_package_import_method: "clone-or-copy",
    npm_config_package_import_method: "clone-or-copy",
  };
}

/** Returns Env/XDG overrides when `cwd` sits inside a Task World, or an empty object otherwise. */
export function taskWorldEnvForCwd(
  cwd: string | null | undefined,
  home: string = NodeOS.homedir(),
): Record<string, string> {
  const found = findTaskWorld(cwd);
  return found === undefined ? {} : taskWorldEnv(found, home);
}

/** Converts a Task World's `world.toml` repos into T3 `WorldCheckout` entries (direct host paths). */
export function taskWorldCheckouts(found: FoundTaskWorld): ReadonlyArray<WorldCheckout> {
  return found.manifest.repos.map((repo) => {
    const repoPath = NodePath.join(found.root, repo.dir);
    const addedMs = repo.addedAt === undefined ? NaN : Date.parse(repo.addedAt);
    return {
      path: repoPath,
      worldPath: repoPath,
      dir: repo.dir,
      version: repo.baseCommit,
      checkedOutAt: Number.isNaN(addedMs) ? null : addedMs,
    };
  });
}

const CliRepoEntrySchema = Schema.Struct({
  name: Schema.String,
  dir: Schema.String,
  branch: Schema.String,
  baseCommit: Schema.String,
  addedAt: Schema.optional(Schema.String),
});

const CliManifestSchema = Schema.Struct({
  version: Schema.Number,
  slug: Schema.String,
  area: Schema.String,
  createdAt: Schema.optional(Schema.String),
  notesRepo: Schema.optional(Schema.String),
  originDir: Schema.optional(Schema.String),
  repos: Schema.optional(List(CliRepoEntrySchema)),
});

const CliCreateResponse = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      path: Schema.String,
      manifest: CliManifestSchema,
    }),
  ),
);

const CliAddResponse = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      world: Schema.String,
      repos: List(CliRepoEntrySchema),
    }),
  ),
);

const CliStatusResponse = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      slug: Schema.String,
      area: Schema.String,
      path: Schema.String,
      repos: List(
        Schema.Struct({
          name: Schema.String,
          dir: Schema.String,
          dirty: Schema.Number,
          unpushedGit: Schema.Number,
          unpushedJj: Schema.Number,
          worktrees: Schema.optional(List(Schema.String)),
          error: Schema.optional(Schema.String),
          lostOnTeardown: Schema.Boolean,
        }),
      ),
      notesDirty: Schema.Number,
      notesAhead: Schema.Number,
      notesError: Schema.optional(Schema.String),
      lostOnTeardown: Schema.Boolean,
    }),
  ),
);

const CliListResponse = Schema.decodeEffect(Schema.fromJsonString(List(CliManifestSchema)));

const fail = (operation: string, detail: string, cause?: unknown) =>
  new ManagedWorkspaceError({ operation, detail, ...(cause === undefined ? {} : { cause }) });

export const createTaskWorld = Effect.fn("TaskWorlds.create")(function* (input: {
  readonly slug: string;
  readonly area: WorldId;
  readonly notesRepo?: string | undefined;
  readonly worldsDir?: string | undefined;
}) {
  const environment = yield* HostProcess.Environment;
  const bin = resolveWorldBinary(environment);
  const args = [
    "create",
    "--area",
    input.area,
    ...(input.notesRepo ? ["--notes-repo", input.notesRepo] : []),
    ...(input.worldsDir ? ["--root", input.worldsDir] : []),
    "--json",
    "--",
    input.slug,
  ];
  const output = yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.create",
    command: bin,
    args,
    timeout: "2 minutes",
  });
  return yield* CliCreateResponse(output).pipe(
    Effect.mapError((cause) =>
      fail("TaskWorlds.create", "world create returned unreadable JSON.", cause),
    ),
  );
});

export const addTaskWorldRepo = Effect.fn("TaskWorlds.add")(function* (input: {
  readonly worldDir: string;
  readonly repo: string;
  readonly dir?: string | undefined;
  readonly cacheDir?: string | undefined;
}) {
  const environment = yield* HostProcess.Environment;
  const bin = resolveWorldBinary(environment);
  const cacheDir = input.cacheDir ?? environment.WORLDS_CACHE_ROOT;
  const args = [
    "add",
    "--world",
    input.worldDir,
    ...(input.dir ? ["--dir", input.dir] : []),
    ...(cacheDir ? ["--cache", cacheDir] : []),
    "--json",
    "--",
    input.repo,
  ];
  const output = yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.add",
    command: bin,
    args,
    timeout: "2 minutes",
  });
  const parsed = yield* CliAddResponse(output).pipe(
    Effect.mapError((cause) =>
      fail("TaskWorlds.add", "world add returned unreadable JSON.", cause),
    ),
  );
  const first = parsed.repos?.[0];
  if (first === undefined) {
    return yield* fail("TaskWorlds.add", "world add returned no repository entry.");
  }
  return {
    world: parsed.world,
    name: first.name,
    dir: first.dir,
    path: NodePath.join(parsed.world, first.dir),
    branch: first.branch,
    baseCommit: first.baseCommit,
  };
});

export const readTaskWorldStatus = Effect.fn("TaskWorlds.status")(function* (worldDir: string) {
  const environment = yield* HostProcess.Environment;
  const bin = resolveWorldBinary(environment);
  const output = yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.status",
    command: bin,
    args: ["status", "--json", "--", worldDir],
    timeout: "30 seconds",
  });
  const parsed = yield* CliStatusResponse(output).pipe(
    Effect.mapError((cause) =>
      fail("TaskWorlds.status", "world status returned unreadable JSON.", cause),
    ),
  );
  const manifest = readTaskWorldManifest(worldDir);
  const repos: Array<WorldThreadRepo> = [];
  if (
    manifest?.notesRepo !== undefined ||
    parsed.notesDirty > 0 ||
    parsed.notesAhead > 0 ||
    parsed.notesError !== undefined
  ) {
    repos.push({
      repo: manifest?.notesRepo ?? "agent-notes",
      dir: "agent-notes",
      checkedOut: true,
      dirty: parsed.notesDirty,
      commits: parsed.notesAhead,
      branches: [],
      lostOnTeardown:
        parsed.notesDirty > 0 || parsed.notesAhead > 0 || parsed.notesError !== undefined,
      ...(parsed.notesError === undefined ? {} : { error: parsed.notesError }),
    });
  }
  for (const r of parsed.repos ?? []) {
    repos.push({
      repo: r.name,
      dir: r.dir,
      checkedOut: true,
      dirty: r.dirty,
      commits: r.unpushedGit + r.unpushedJj,
      branches: [],
      ...(r.worktrees && r.worktrees.length > 0 ? { worktrees: r.worktrees } : {}),
      lostOnTeardown: r.lostOnTeardown,
      ...(r.error === undefined ? {} : { error: r.error }),
    });
  }
  return {
    world: parsed.area,
    path: parsed.path,
    available: true,
    repos,
    refusals: [],
  } satisfies WorldThreadStatus;
});

export const removeTaskWorld = Effect.fn("TaskWorlds.remove")(function* (
  worldDir: string,
  force = false,
) {
  const environment = yield* HostProcess.Environment;
  const bin = resolveWorldBinary(environment);
  yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.remove",
    command: bin,
    args: ["rm", ...(force ? ["--force"] : []), "--", worldDir],
    timeout: "2 minutes",
  });
});

export const listTaskWorlds = Effect.fn("TaskWorlds.list")(function* (worldsDir?: string) {
  const environment = yield* HostProcess.Environment;
  const bin = resolveWorldBinary(environment);
  const output = yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.list",
    command: bin,
    args: ["ls", ...(worldsDir ? ["--root", worldsDir] : []), "--json"],
    timeout: "15 seconds",
  });
  const parsed = yield* CliListResponse(output).pipe(
    Effect.mapError((cause) =>
      fail("TaskWorlds.list", "world ls returned unreadable JSON.", cause),
    ),
  );
  const rootDir = NodePath.resolve(worldsDir ?? defaultWorldsDir());
  return (parsed ?? []).map((entry) => ({
    slug: entry.slug,
    area: entry.area,
    path: NodePath.join(rootDir, entry.slug),
    repos: (entry.repos ?? []).map((r) => ({ name: r.name, dir: r.dir })),
  }));
});

/** Native git commit + rebase + push for `<worldDir>/agent-notes` (zero agent-exec dependency). */
export const pushTaskWorldNotes = Effect.fn("TaskWorlds.pushNotes")(function* (worldDir: string) {
  const notesDir = NodePath.join(worldDir, "agent-notes");
  if (!NodeFS.existsSync(NodePath.join(notesDir, ".git"))) return;
  const environment = yield* HostProcess.Environment;
  const gitEnv: NodeJS.ProcessEnv = {
    ...environment,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: environment.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
  };
  const git = (args: ReadonlyArray<string>) =>
    runWorkspaceCommand({
      operation: "TaskWorlds.pushNotes",
      command: "git",
      args: ["-C", notesDir, ...args],
      env: gitEnv,
      timeout: "1 minute",
    });
  const status = yield* git(["status", "--porcelain"]);
  if (status.code !== 0) {
    return yield* fail("TaskWorlds.pushNotes", status.stderr.trim() || "git status failed");
  }
  if (status.stdout.trim() !== "") {
    const add = yield* git(["add", "-A"]);
    if (add.code !== 0) {
      return yield* fail("TaskWorlds.pushNotes", add.stderr.trim() || "git add failed");
    }
    const commit = yield* git(["commit", "-q", "-m", "chore(notes): update agent notes"]);
    if (commit.code !== 0 && !commit.stdout.includes("nothing to commit")) {
      return yield* fail("TaskWorlds.pushNotes", commit.stderr.trim() || "git commit failed");
    }
  }
  const ahead = yield* git(["rev-list", "--count", "HEAD", "--not", "--remotes=origin"]);
  if (ahead.code !== 0) {
    return yield* fail("TaskWorlds.pushNotes", ahead.stderr.trim() || "git rev-list failed");
  }
  const aheadCount = Number.parseInt(ahead.stdout.trim(), 10);
  if (Number.isNaN(aheadCount)) {
    return yield* fail("TaskWorlds.pushNotes", `unreadable ahead count: ${ahead.stdout.trim()}`);
  }
  if (aheadCount === 0) return;
  const pull = yield* git(["pull", "--rebase", "--autostash", "--quiet", "origin"]);
  if (pull.code !== 0) {
    yield* git(["rebase", "--abort"]);
    return yield* fail("TaskWorlds.pushNotes", pull.stderr.trim() || "git pull --rebase failed");
  }
  const push = yield* git(["push", "--quiet", "origin", "HEAD"]);
  if (push.code !== 0) {
    return yield* fail("TaskWorlds.pushNotes", push.stderr.trim() || "git push failed");
  }
});

/** Concise runtime instructions injected into agents working inside a Collaborative Task World. */
export function taskWorldInstructions(input: {
  readonly found: FoundTaskWorld;
  readonly catalogPath: string;
}): string {
  const areaCatalog = NodePath.join(input.catalogPath, input.found.manifest.area);
  const checkedOut =
    input.found.manifest.repos.length === 0
      ? "none yet"
      : input.found.manifest.repos.map((r) => `${r.dir} (${r.name})`).join(", ");
  return [
    `This thread runs in Collaborative Task World \`${input.found.manifest.slug}\` (area \`${input.found.manifest.area}\`) at \`${input.found.root}\`.`,
    `- Browse any repository in the area read-only under \`${areaCatalog}/\` (writes there fail with EROFS) or search with \`librarian_search\`.`,
    `- Before editing a repository, check it out into this Task World with \`world_add\` (or \`world add <repo>\`). Checked-out repos: ${checkedOut}.`,
    `- Each checked-out repo is a real host directory with colocated \`jj\` and private git state; shared mirrors are read-only.`,
    `- Use \`world_status\` to check dirty/unpushed work and active worker worktrees. Teardown refuses to delete unpushed work.`,
  ].join("\n");
}
