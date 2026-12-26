// oxlint-disable effecttsgo/node-builtin-import -- task worlds are plain host directories identified by world.toml.
/**
 * Collaborative Task Worlds (Path C, fu-684d1cb6 / fu-69cef423): plain host directories
 * (`~/worlds/<slug>`) with `world.toml`, checked-out `--shared` git + colocated jj repos,
 * portable Env/XDG scoping (`.env/`), and zero bwrap/unionfs-fuse/systemd overhead.
 * Works identically on Linux and macOS (m1) alongside legacy `worldfs` thread worlds.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type {
  WorldId,
  WorldSettings,
  WorldThreadRepo,
  WorldThreadStatus,
} from "@t3tools/contracts/world";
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

export interface TaskWorldWorker {
  readonly worker: string;
  readonly root: string;
}

/** Deterministic slug-safe worker name (matches Go `SLUG_PATTERN`) for delegated/forked workspaces. */
export function taskWorldWorkerId(prefix: "w" | "fork", seed: string): string {
  const hash = NodeCrypto.createHash("sha256").update(seed).digest("hex").slice(0, 12);
  return `${prefix}-${hash}`;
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

/** Verifies an existing child directory is a real non-symlink directory confined to `parentReal`. */
function verifyConfinedDir(parentReal: string, name: string): string | undefined {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
    throw new Error(`refusing invalid directory segment '${name}'`);
  }
  const target = NodePath.join(parentReal, name);
  try {
    const st = NodeFS.lstatSync(target);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing to traverse symlink or non-directory at ${target}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const realTarget = NodeFS.realpathSync(target);
  if (
    realTarget !== target ||
    NodePath.dirname(realTarget) !== parentReal ||
    NodePath.basename(realTarget) !== name
  ) {
    throw new Error(`refusing to leave Task World root via ${target}`);
  }
  return realTarget;
}

/** Atomically creates a new non-symlink child directory confined to `parentReal`, failing on EEXIST. */
function createExclusiveConfinedDir(parentReal: string, name: string): string {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
    throw new Error(`refusing invalid directory segment '${name}'`);
  }
  const target = NodePath.join(parentReal, name);
  NodeFS.mkdirSync(target, { mode: 0o700 });
  const verified = verifyConfinedDir(parentReal, name);
  if (verified === undefined) {
    throw new Error(`created directory missing at ${target}`);
  }
  return verified;
}

/** Verifies every path segment of a relative `repoDir` under `baseReal` is a real non-symlink dir. */
function verifyConfinedRelativeDir(baseReal: string, relDir: string): string | undefined {
  if (!isValidRelativeRepoPath(relDir)) {
    throw new Error(`refusing invalid relative repository path '${relDir}'`);
  }
  let current = baseReal;
  for (const segment of relDir.split("/")) {
    const next = verifyConfinedDir(current, segment);
    if (next === undefined) return undefined;
    current = next;
  }
  return current;
}

/** Recursively removes empty directories bottom-up under `dirReal`, never following symlinks. */
function pruneEmptyDir(dirReal: string): boolean {
  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(dirReal, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  let allEmpty = true;
  for (const entry of entries) {
    const full = NodePath.join(dirReal, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink() && pruneEmptyDir(full)) {
      continue;
    }
    allEmpty = false;
  }
  if (allEmpty) {
    NodeFS.rmdirSync(dirReal);
    return true;
  }
  return false;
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

/** Ensures `.env/{tmp,claude,codex}` exist strictly inside `worldDir` without following symlinks. */
export function ensureTaskWorldEnvDirs(worldDir: string, home: string = NodeOS.homedir()): void {
  const realWorld = NodeFS.realpathSync(worldDir);
  const envReal = ensureConfinedDir(realWorld, ".env");
  ensureConfinedDir(envReal, "tmp");
  const claudeReal = ensureConfinedDir(envReal, "claude");
  const codexReal = ensureConfinedDir(envReal, "codex");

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

/** Records which inbound capsule move staged this Task World directory so recovery never deletes unowned worlds. */
export function markTaskWorldMoveOwner(worldDir: string, moveId: string): void {
  const realWorld = NodeFS.realpathSync(worldDir);
  const envReal = ensureConfinedDir(realWorld, ".env");
  NodeFS.writeFileSync(
    NodePath.join(envReal, "t3-move-owner.json"),
    `${JSON.stringify({ moveId }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

/** Reads the inbound moveId marker from an unpacked Task World directory, if present and confined. */
export function readTaskWorldMoveOwner(worldDir: string): string | undefined {
  try {
    const worldStat = NodeFS.lstatSync(worldDir);
    if (!worldStat.isDirectory() || worldStat.isSymbolicLink()) return undefined;
    const envReal = verifyConfinedDir(NodeFS.realpathSync(worldDir), ".env");
    if (envReal === undefined) return undefined;
    const marker = NodePath.join(envReal, "t3-move-owner.json");
    const st = NodeFS.lstatSync(marker);
    if (!st.isFile() || st.isSymbolicLink()) return undefined;
    const parsed = JSON.parse(NodeFS.readFileSync(marker, "utf8")) as { readonly moveId?: unknown };
    return typeof parsed.moveId === "string" && parsed.moveId.length > 0
      ? parsed.moveId
      : undefined;
  } catch {
    return undefined;
  }
}

/** Removes the inbound moveId marker once the move has activated. */
export function clearTaskWorldMoveOwner(worldDir: string): void {
  try {
    const worldStat = NodeFS.lstatSync(worldDir);
    if (!worldStat.isDirectory() || worldStat.isSymbolicLink()) return;
    const envReal = verifyConfinedDir(NodeFS.realpathSync(worldDir), ".env");
    if (envReal === undefined) return;
    const marker = NodePath.join(envReal, "t3-move-owner.json");
    const st = NodeFS.lstatSync(marker);
    if (st.isFile() && !st.isSymbolicLink()) {
      NodeFS.unlinkSync(marker);
    }
  } catch {
    // Already gone or inaccessible; activation stays complete.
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
      if (exactRepos.has(rel) && entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (repoAncestors.has(rel) && entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(rel);
        continue;
      }
      loose.push(rel);
    }
  };
  walk("");
  // Also inspect `.worktrees/<worker>` for stray user files outside checked-out `<repo.dir>` trees.
  const worktreesDir = NodePath.join(worldDir, ".worktrees");
  let worktreesStat: NodeFS.Stats | undefined;
  let worktreesUnreadable = false;
  try {
    worktreesStat = NodeFS.lstatSync(worktreesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      worktreesUnreadable = true;
    }
  }
  if (worktreesUnreadable) {
    loose.push(".worktrees");
  } else if (worktreesStat !== undefined) {
    if (worktreesStat.isSymbolicLink() || !worktreesStat.isDirectory()) {
      loose.push(".worktrees");
    } else {
      let workers: ReadonlyArray<NodeFS.Dirent> | undefined;
      try {
        workers = NodeFS.readdirSync(worktreesDir, { withFileTypes: true });
      } catch {
        loose.push(".worktrees");
      }
      for (const workerEntry of workers ?? []) {
        const workerPrefix = `.worktrees/${workerEntry.name}`;
        if (!workerEntry.isDirectory() || workerEntry.isSymbolicLink()) {
          loose.push(workerPrefix);
          continue;
        }
        const walkWorker = (relSub: string) => {
          const fullDir =
            relSub === ""
              ? NodePath.join(worktreesDir, workerEntry.name)
              : NodePath.join(worktreesDir, workerEntry.name, relSub);
          let entries: ReadonlyArray<NodeFS.Dirent>;
          try {
            entries = NodeFS.readdirSync(fullDir, { withFileTypes: true });
          } catch {
            loose.push(relSub === "" ? workerPrefix : `${workerPrefix}/${relSub}`);
            return;
          }
          for (const entry of entries) {
            const relRepo = relSub === "" ? entry.name : `${relSub}/${entry.name}`;
            if (exactRepos.has(relRepo) && entry.isDirectory() && !entry.isSymbolicLink()) {
              continue;
            }
            if (repoAncestors.has(relRepo) && entry.isDirectory() && !entry.isSymbolicLink()) {
              walkWorker(relRepo);
              continue;
            }
            loose.push(`${workerPrefix}/${relRepo}`);
          }
        };
        walkWorker("");
      }
    }
  }
  loose.sort();
  return loose;
}

/**
 * Portable Env/XDG variables isolating a Task World's temp files. Caches stay the host's: they
 * are content-addressed and safe to share between worlds, so a new world starts warm.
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

/** Returns the `.worktrees/<worker>` slice containing `cwd`, if any. */
export function taskWorldWorkerAtCanonical(
  canonicalRoot: string,
  canonicalCwd: string,
  rawRoot: string = canonicalRoot,
): TaskWorldWorker | undefined {
  const worktreesBase = NodePath.join(canonicalRoot, ".worktrees");
  const rel = NodePath.relative(worktreesBase, canonicalCwd);
  if (rel === "" || rel.startsWith("..") || NodePath.isAbsolute(rel)) return undefined;
  const worker = rel.split(NodePath.sep)[0] ?? "";
  if (!SLUG_PATTERN.test(worker)) return undefined;
  return { worker, root: NodePath.join(rawRoot, ".worktrees", worker) };
}

export function taskWorldWorkerAt(
  found: FoundTaskWorld,
  cwd: string | null | undefined,
): TaskWorldWorker | undefined {
  if (!cwd) return undefined;
  return taskWorldWorkerAtCanonical(
    canonicalTaskWorldPath(found.root),
    canonicalTaskWorldPath(cwd),
    found.root,
  );
}

/** Converts a Task World's `world.toml` repos into T3 `WorldCheckout` entries (worker paths when inside `.worktrees/<worker>`). */
export function taskWorldCheckouts(
  found: FoundTaskWorld,
  cwd?: string | null,
): ReadonlyArray<WorldCheckout> {
  const worker = taskWorldWorkerAt(found, cwd);
  const baseRoot = worker?.root ?? found.root;
  return found.manifest.repos.flatMap((repo) => {
    const repoPath = NodePath.join(baseRoot, repo.dir);
    if (worker !== undefined && !NodeFS.existsSync(repoPath)) return [];
    const addedMs = repo.addedAt === undefined ? NaN : Date.parse(repo.addedAt);
    return [
      {
        path: repoPath,
        worldPath: repoPath,
        dir: repo.dir,
        version: repo.baseCommit,
        checkedOutAt: Number.isNaN(addedMs) ? null : addedMs,
      },
    ];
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
          unpushedChanges: Schema.optional(Schema.Number),
          worktrees: Schema.optional(List(Schema.String)),
          error: Schema.optional(Schema.String),
          lostOnTeardown: Schema.Boolean,
        }),
      ),
      notesDirty: Schema.Number,
      notesAhead: Schema.Number,
      notesError: Schema.optional(Schema.String),
      looseFiles: Schema.optional(List(Schema.String)),
      asOf: Schema.optional(Schema.Number),
      lostOnTeardown: Schema.Boolean,
    }),
  ),
);

const CliListResponse = Schema.decodeEffect(Schema.fromJsonString(List(CliManifestSchema)));

const CliWorktreeAddResponse = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      path: Schema.String,
      worker: Schema.String,
      repo: Schema.String,
      rev: Schema.String,
    }),
  ),
);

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

const runTaskWorldStatus = Effect.fn("TaskWorlds.runStatus")(function* (
  worldDir: string,
  asOf = false,
) {
  const environment = yield* HostProcess.Environment;
  const bin = resolveWorldBinary(environment);
  const output = yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.status",
    command: bin,
    args: ["status", ...(asOf ? ["--as-of"] : []), "--json", "--", worldDir],
    timeout: asOf ? "5 minutes" : "30 seconds",
  });
  const parsed = yield* CliStatusResponse(output).pipe(
    Effect.mapError((cause) =>
      fail("TaskWorlds.status", "world status returned unreadable JSON.", cause),
    ),
  );
  return parsed;
});

/** What a Task World holds that no remote has. `empty` is commits that change no file. */
export interface TaskWorldWork {
  readonly kind: "clean" | "empty" | "unpushed";
  readonly detail: string;
  /** From when on `verifyTaskWorldCapsule` sees a change this doesn't account for. */
  readonly asOf: number;
}

export const readTaskWorldWork = Effect.fn("TaskWorlds.work")(function* (worldDir: string) {
  const status = yield* runTaskWorldStatus(worldDir, true);
  const { asOf } = status;
  if (asOf === undefined) {
    return yield* fail("TaskWorlds.work", "This host's world command is older than T3.");
  }
  const repos = status.repos ?? [];
  const unread = repos.find((repo) => repo.error !== undefined);
  const error = unread?.error ?? status.notesError;
  if (error !== undefined) {
    const dir = unread?.dir ?? "agent-notes";
    return yield* fail("TaskWorlds.work", `The unpushed work of ${dir} can't be read.`, error);
  }
  const parts = repos.flatMap((repo) => {
    const changes = repo.unpushedChanges ?? 0;
    return [
      ...(changes > 0 ? [`${repo.dir}: ${changes} commits`] : []),
      ...(repo.dirty > 0 ? [`${repo.dir}: ${repo.dirty} files`] : []),
    ];
  });
  if (status.notesDirty > 0 || status.notesAhead > 0) {
    parts.push(`agent-notes: ${status.notesAhead} commits, ${status.notesDirty} files`);
  }
  const loose = status.looseFiles ?? [];
  if (loose.length > 0) parts.push(`${loose.length} loose files`);
  if (parts.length > 0) return { kind: "unpushed", detail: parts.join(", "), asOf } as const;
  return repos.some((repo) => repo.unpushedJj > 0 || repo.unpushedGit > 0)
    ? ({ kind: "empty", detail: "only commits without changes", asOf } as const)
    : ({ kind: "clean", detail: "nothing unpushed", asOf } as const);
});

export const readTaskWorldStatus = Effect.fn("TaskWorlds.status")(function* (worldDir: string) {
  const parsed = yield* runTaskWorldStatus(worldDir);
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

const addTaskWorldWorktree = Effect.fn("TaskWorlds.worktreeAdd")(function* (input: {
  readonly worldDir: string;
  readonly worker: string;
  readonly repo: string;
  readonly rev?: string | undefined;
}) {
  if (!SLUG_PATTERN.test(input.worker)) {
    return yield* fail("TaskWorlds.worktreeAdd", `Invalid worker name: ${input.worker}`);
  }
  const environment = yield* HostProcess.Environment;
  const bin = resolveWorldBinary(environment);
  const args = [
    "worktree",
    "add",
    "--world",
    input.worldDir,
    ...(input.rev ? ["--rev", input.rev] : []),
    "--json",
    "--",
    input.worker,
    input.repo,
  ];
  const output = yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.worktreeAdd",
    command: bin,
    args,
    timeout: "2 minutes",
  });
  return yield* CliWorktreeAddResponse(output).pipe(
    Effect.mapError((cause) =>
      fail("TaskWorlds.worktreeAdd", "world worktree add returned unreadable JSON.", cause),
    ),
  );
});

const removeTaskWorldWorktree = Effect.fn("TaskWorlds.worktreeRm")(function* (input: {
  readonly worldDir: string;
  readonly worker: string;
  readonly repo: string;
}) {
  if (!SLUG_PATTERN.test(input.worker)) {
    return yield* fail("TaskWorlds.worktreeRm", `Invalid worker name: ${input.worker}`);
  }
  const environment = yield* HostProcess.Environment;
  const bin = resolveWorldBinary(environment);
  yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.worktreeRm",
    command: bin,
    args: ["worktree", "rm", "--world", input.worldDir, "--", input.worker, input.repo],
    timeout: "2 minutes",
  });
});

/** Ensures `repoDir` has a native `jj` workspace inside `<worldDir>/.worktrees/<worker>/<repoDir>`. */
export const ensureTaskWorldWorkerRepo = Effect.fn("TaskWorlds.ensureWorkerRepo")(
  function* (input: {
    readonly worldDir: string;
    readonly worker: string;
    readonly repo: string;
    readonly rev?: string | undefined;
  }) {
    if (!SLUG_PATTERN.test(input.worker)) {
      return yield* fail("TaskWorlds.ensureWorkerRepo", `Invalid worker name: ${input.worker}`);
    }
    if (!isValidRelativeRepoPath(input.repo)) {
      return yield* fail("TaskWorlds.ensureWorkerRepo", `Invalid repository path: ${input.repo}`);
    }
    const realWorld = yield* Effect.try({
      try: () => NodeFS.realpathSync(input.worldDir),
      catch: (cause) =>
        fail(
          "TaskWorlds.ensureWorkerRepo",
          `Could not resolve Task World ${input.worldDir}.`,
          cause,
        ),
    });
    const existing = yield* Effect.try({
      try: () => {
        const worktreesReal = verifyConfinedDir(realWorld, ".worktrees");
        if (worktreesReal === undefined) return undefined;
        const workerReal = verifyConfinedDir(worktreesReal, input.worker);
        if (workerReal === undefined) return undefined;
        return verifyConfinedRelativeDir(workerReal, input.repo);
      },
      catch: (cause) =>
        fail(
          "TaskWorlds.ensureWorkerRepo",
          cause instanceof Error ? cause.message : String(cause),
          cause,
        ),
    });
    if (existing !== undefined) {
      if (NodeFS.existsSync(NodePath.join(existing, ".jj"))) return existing;
      return yield* fail(
        "TaskWorlds.ensureWorkerRepo",
        `A non-jj directory already exists at ${existing}.`,
      );
    }
    const added = yield* addTaskWorldWorktree({
      worldDir: realWorld,
      worker: input.worker,
      repo: input.repo,
      rev: input.rev ?? "@",
    });
    return added.path;
  },
);

/**
 * Prepares an isolated worker directory `<worldDir>/.worktrees/<worker>` with a native `jj`
 * workspace for every checked-out repository in `world.toml`, starting from `rev` (default `@`,
 * or snapshotted parent worker `@` when `parentWorker` holds that repository).
 */
export const prepareTaskWorldWorker = Effect.fn("TaskWorlds.prepareWorker")(function* (input: {
  readonly worldDir: string;
  readonly worker: string;
  readonly rev?: string | undefined;
  readonly parentWorker?: string | undefined;
}) {
  if (!SLUG_PATTERN.test(input.worker)) {
    return yield* fail("TaskWorlds.prepareWorker", `Invalid worker name: ${input.worker}`);
  }
  if (input.parentWorker !== undefined && !SLUG_PATTERN.test(input.parentWorker)) {
    return yield* fail(
      "TaskWorlds.prepareWorker",
      `Invalid parent worker name: ${input.parentWorker}`,
    );
  }
  const manifest = readTaskWorldManifest(input.worldDir);
  if (manifest === undefined) {
    return yield* fail(
      "TaskWorlds.prepareWorker",
      `No valid Task World (world.toml) found at ${input.worldDir}.`,
    );
  }
  const realWorld = yield* Effect.try({
    try: () => NodeFS.realpathSync(input.worldDir),
    catch: (cause) =>
      fail("TaskWorlds.prepareWorker", `Could not resolve Task World ${input.worldDir}.`, cause),
  });
  const environment = yield* HostProcess.Environment;
  const jjEnv: NodeJS.ProcessEnv = {
    ...environment,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: environment.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
  };
  let workerRoot: string | undefined;
  const attemptedRepos: Array<string> = [];
  const rollback = Effect.gen(function* () {
    const rollbackErrors: Array<string> = [];
    for (const prior of [...attemptedRepos].reverse()) {
      const removed = yield* Effect.result(
        removeTaskWorldWorktree({
          worldDir: realWorld,
          worker: input.worker,
          repo: prior,
        }),
      );
      if (removed._tag === "Failure") {
        rollbackErrors.push(`${prior}: ${removed.failure.message}`);
      }
    }
    if (workerRoot !== undefined) {
      const targetRoot = workerRoot;
      yield* Effect.try({
        try: () => pruneEmptyDir(targetRoot),
        catch: (cause) =>
          rollbackErrors.push(
            `prune ${targetRoot}: ${cause instanceof Error ? cause.message : String(cause)}`,
          ),
      }).pipe(Effect.ignore);
    }
    if (rollbackErrors.length > 0) {
      yield* Effect.logWarning("Incomplete Task World worker rollback", {
        worldDir: realWorld,
        worker: input.worker,
        errors: rollbackErrors,
      });
    }
  });

  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const createdRoot = yield* Effect.try({
        try: () => {
          const worktreesReal = ensureConfinedDir(realWorld, ".worktrees");
          return createExclusiveConfinedDir(worktreesReal, input.worker);
        },
        catch: (cause) =>
          fail("TaskWorlds.prepareWorker", "Could not create confined worker directory.", cause),
      });
      workerRoot = createdRoot;
      for (const repo of manifest.repos) {
        let repoRev = input.rev ?? "@";
        if (input.rev === undefined && input.parentWorker !== undefined) {
          const parentRepoPath = yield* Effect.try({
            try: () => {
              const worktreesReal = verifyConfinedDir(realWorld, ".worktrees");
              if (worktreesReal === undefined) return undefined;
              const parentReal = verifyConfinedDir(worktreesReal, input.parentWorker!);
              if (parentReal === undefined) return undefined;
              return verifyConfinedRelativeDir(parentReal, repo.dir);
            },
            catch: (cause) =>
              fail(
                "TaskWorlds.prepareWorker",
                cause instanceof Error ? cause.message : String(cause),
                cause,
              ),
          });
          if (parentRepoPath !== undefined) {
            // Snapshot live uncommitted edits in the parent worker workspace before branching from it.
            yield* restore(
              runWorkspaceCommandOrFail({
                operation: "TaskWorlds.snapshotParentWorker",
                command: "jj",
                args: [
                  "--no-pager",
                  "--config",
                  "signing.behavior=drop",
                  "-R",
                  parentRepoPath,
                  "status",
                ],
                env: jjEnv,
                timeout: "1 minute",
              }),
            );
            repoRev = `"${`${input.parentWorker}:${repo.dir}`.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"@`;
          }
        }
        // Record before invoking the CLI so interruption or decode failure after `jj workspace add`
        // still runs rollback for this repository.
        attemptedRepos.push(repo.dir);
        yield* restore(
          addTaskWorldWorktree({
            worldDir: realWorld,
            worker: input.worker,
            repo: repo.dir,
            rev: repoRev,
          }),
        );
      }
      return {
        worker: input.worker,
        path: createdRoot,
        repos: [...attemptedRepos],
      };
    }).pipe(Effect.onError(() => rollback)),
  );
});

/** Safely removes every `jj` workspace belonging to `worker` and cleans up its empty folder. */
export const removeTaskWorldWorker = Effect.fn("TaskWorlds.removeWorker")(function* (input: {
  readonly worldDir: string;
  readonly worker: string;
}) {
  if (!SLUG_PATTERN.test(input.worker)) {
    return yield* fail("TaskWorlds.removeWorker", `Invalid worker name: ${input.worker}`);
  }
  const manifest = readTaskWorldManifest(input.worldDir);
  if (manifest === undefined) {
    return yield* fail(
      "TaskWorlds.removeWorker",
      `No valid Task World (world.toml) found at ${input.worldDir}.`,
    );
  }
  const realWorld = yield* Effect.try({
    try: () => NodeFS.realpathSync(input.worldDir),
    catch: (cause) =>
      fail("TaskWorlds.removeWorker", `Could not resolve Task World ${input.worldDir}.`, cause),
  });
  const workerReal = yield* Effect.try({
    try: () => {
      const worktreesReal = verifyConfinedDir(realWorld, ".worktrees");
      if (worktreesReal === undefined) return undefined;
      return verifyConfinedDir(worktreesReal, input.worker);
    },
    catch: (cause) =>
      fail(
        "TaskWorlds.removeWorker",
        cause instanceof Error ? cause.message : String(cause),
        cause,
      ),
  });
  if (workerReal === undefined) return;
  for (const repo of manifest.repos) {
    const repoReal = yield* Effect.try({
      try: () => verifyConfinedRelativeDir(workerReal, repo.dir),
      catch: (cause) =>
        fail(
          "TaskWorlds.removeWorker",
          cause instanceof Error ? cause.message : String(cause),
          cause,
        ),
    });
    if (repoReal === undefined) continue;
    yield* removeTaskWorldWorktree({
      worldDir: realWorld,
      worker: input.worker,
      repo: repo.dir,
    });
  }
  yield* Effect.try({
    try: () => {
      pruneEmptyDir(workerReal);
    },
    catch: (cause) =>
      fail("TaskWorlds.removeWorker", "Could not prune empty worker directory.", cause),
  });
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
  readonly cwd?: string | null;
}): string {
  const areaCatalog = NodePath.join(input.catalogPath, input.found.manifest.area);
  const worker = taskWorldWorkerAt(input.found, input.cwd);
  const checkedOut =
    input.found.manifest.repos.length === 0
      ? "none yet"
      : input.found.manifest.repos.map((r) => `${r.dir} (${r.name})`).join(", ");
  return [
    `This thread runs in Collaborative Task World \`${input.found.manifest.slug}\` (area \`${input.found.manifest.area}\`) at \`${input.found.root}\`.`,
    ...(worker === undefined
      ? []
      : [
          `- You are in isolated \`jj\` worker workspace \`${worker.worker}\` at \`${worker.root}\` (branched from the lead's live \`@\`). Edit repositories inside \`${worker.root}\`; the lead integrates your changes via \`jj\`.`,
        ]),
    `- Browse any repository in the area read-only under \`${areaCatalog}/\` (writes there fail with EROFS) or search with \`librarian_search\`.`,
    worker === undefined
      ? `- Before editing a repository, check it out into this Task World with \`world_add\` (or \`world add <repo>\`). Checked-out repos: ${checkedOut}.`
      : `- Before editing a repository, check it out into your worker workspace with \`world_add\` (or \`world add <repo> && world worktree add ${worker.worker} <repo>\`). Checked-out repos: ${checkedOut}.`,
    `- Each checked-out repo is a real host directory with colocated \`jj\` and private git state; shared mirrors are read-only.`,
    `- Use \`world_status\` to check dirty/unpushed work and active worker worktrees. Teardown refuses to delete unpushed work.`,
    `- Ports are shared with the host and every other Task World. Run servers with \`agent-service run <name> --port auto -- <command>\` and listen on \`$PORT\`; names are scoped to this world. Never hard-code a port, and turn off reuse of an already-running server (such as Playwright's \`reuseExistingServer\`), which can attach to another world's server.`,
  ].join("\n");
}

/** Validates a Task World slug against the strict single-segment pattern (no traversal). */
export function isValidTaskWorldSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug);
}

/**
 * Canonicalizes a host path through existing symlinks (e.g. macOS `/var` -> `/private/var` or
 * symlinked `worldsDir`), preserving non-existent tail segments when the directory is shelved or
 * not yet created.
 */
export function canonicalTaskWorldPath(inputPath: string): string {
  const resolved = NodePath.resolve(inputPath);
  const suffix: Array<string> = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = NodeFS.realpathSync(cursor);
      return suffix.length === 0 ? real : NodePath.join(real, ...suffix.reverse());
    } catch {
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) return resolved;
      suffix.push(NodePath.basename(cursor));
      cursor = parent;
    }
  }
}

const isContainedRelative = (rel: string): boolean =>
  rel !== "" && rel !== ".." && !rel.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(rel);

/**
 * Translates a thread's `worktreePath` when a Task World moves between hosts with different
 * home prefixes (e.g. Linux `/home/user/worlds/<slug>` <-> macOS `/Users/user/worlds/<slug>`),
 * preserving any relative worker or repo subpath and handling symlinked source roots.
 */
export function rewriteTaskWorldPath(
  worktreePath: string | null,
  sourceRoot: string,
  targetRoot: string,
  sourceAltRoots: ReadonlyArray<string> = [],
): string | null {
  if (worktreePath === null) return null;
  const target = NodePath.resolve(targetRoot);
  const candidatePaths = [NodePath.resolve(worktreePath)];
  const canonicalWorktree = canonicalTaskWorldPath(worktreePath);
  if (canonicalWorktree !== candidatePaths[0]) candidatePaths.push(canonicalWorktree);
  const roots = new Set<string>([
    NodePath.resolve(sourceRoot),
    canonicalTaskWorldPath(sourceRoot),
    ...sourceAltRoots.flatMap((r) => [NodePath.resolve(r), canonicalTaskWorldPath(r)]),
  ]);
  for (const candidate of candidatePaths) {
    for (const root of roots) {
      if (candidate === root) return target;
      const rel = NodePath.relative(root, candidate);
      if (isContainedRelative(rel)) {
        return NodePath.join(target, rel);
      }
    }
  }
  return worktreePath;
}

/**
 * Resolves a Task World's slug and canonical root directory from a `cwd` even after the Task World
 * directory has been removed on disk (e.g. while shelved), picking the longest matching configured
 * worlds root when roots nest.
 */
export function shelvedTaskWorldMatch(
  cwd: string,
  worldsRoots: ReadonlyArray<string>,
): { readonly slug: string; readonly worldRoot: string } | undefined {
  const canonicalCwd = canonicalTaskWorldPath(cwd);
  let best:
    | { readonly rootLen: number; readonly slug: string; readonly worldRoot: string }
    | undefined;
  for (const root of worldsRoots) {
    const canonicalRoot = canonicalTaskWorldPath(root);
    const rel = NodePath.relative(canonicalRoot, canonicalCwd);
    if (!isContainedRelative(rel)) continue;
    const first = rel.split(NodePath.sep)[0];
    if (first === undefined || !SLUG_PATTERN.test(first)) continue;
    if (best === undefined || canonicalRoot.length > best.rootLen) {
      best = {
        rootLen: canonicalRoot.length,
        slug: first,
        worldRoot: NodePath.join(canonicalRoot, first),
      };
    }
  }
  return best === undefined ? undefined : { slug: best.slug, worldRoot: best.worldRoot };
}

/**
 * Verifies that `root` is a direct, non-symlink child directory `<worldsRoot>/<slug>` of one of
 * `worldsRoots` before any destructive removal or automatic lifecycle action. Checks `lstatSync`
 * on the unresolved `root` path first so a symlink standing at `root` pointing to another
 * configured world is always rejected.
 */
export function isConfinedTaskWorldRoot(root: string, worldsRoots: ReadonlyArray<string>): boolean {
  const resolved = NodePath.resolve(root);
  try {
    const unresolvedStat = NodeFS.lstatSync(resolved);
    if (unresolvedStat.isSymbolicLink() || !unresolvedStat.isDirectory()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  const match = shelvedTaskWorldMatch(resolved, worldsRoots);
  if (match === undefined) return false;
  const canonical = canonicalTaskWorldPath(resolved);
  if (canonical !== match.worldRoot) return false;
  try {
    const st = NodeFS.lstatSync(canonical);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  return true;
}

const CliPackResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      slug: Schema.String,
      area: Schema.String,
      repoCount: Schema.Number,
      archiveBytes: Schema.Number,
    }),
  ),
);

const CliUnpackResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      path: Schema.String,
    }),
  ),
);

// Free space a shelf leaves on the host's disk beside the largest archive it could write.
export const SHELF_RESERVE_BYTES = 10 * 1024 ** 3;

/**
 * Packs a Task World into a Slim Capsule (`capsule.json` + `world.tar.gz`) via `world pack`. One for
 * this host's shelf, whose world then goes, leaves out less and runs at the lowest priority.
 */
export const packTaskWorld = Effect.fn("TaskWorlds.pack")(function* (input: {
  readonly worldDir: string;
  readonly outDir: string;
  readonly shelf?: boolean;
}) {
  const environment = yield* HostProcess.Environment;
  const bin = resolveWorldBinary(environment);
  const output = yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.pack",
    command: bin,
    args: [
      "pack",
      "--out",
      input.outDir,
      ...(input.shelf
        ? ["--shelf", "--background", "--reserve-bytes", String(SHELF_RESERVE_BYTES)]
        : []),
      "--json",
      "--",
      input.worldDir,
    ],
    timeout: "30 minutes",
  });
  return yield* CliPackResponse(output).pipe(
    Effect.mapError((cause) =>
      fail("TaskWorlds.pack", "world pack returned unreadable JSON.", cause),
    ),
  );
});

const CliVerifyResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      files: Schema.Number,
      bytes: Schema.Number,
      leftOut: Schema.Record(Schema.String, Schema.Number),
    }),
  ),
);

/** Compares a finished shelf capsule with its world, moved since from `sourceDir` to `worldDir`. */
export const verifyTaskWorldCapsule = Effect.fn("TaskWorlds.verify")(function* (input: {
  readonly worldDir: string;
  readonly sourceDir: string;
  readonly capsuleDir: string;
  /** Refuses what changed since `readTaskWorldWork` read the world. */
  readonly asOf?: number;
  readonly cacheDir?: string | undefined;
}) {
  const environment = yield* HostProcess.Environment;
  const cacheDir = input.cacheDir ?? environment.WORLDS_CACHE_ROOT;
  const output = yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.verify",
    command: resolveWorldBinary(environment),
    args: [
      "verify",
      "--background",
      "--source",
      input.sourceDir,
      "--capsule",
      input.capsuleDir,
      ...(input.asOf === undefined ? [] : ["--as-of", String(input.asOf)]),
      ...(cacheDir ? ["--cache", cacheDir] : []),
      "--json",
      "--",
      input.worldDir,
    ],
    timeout: "30 minutes",
  });
  return yield* CliVerifyResponse(output).pipe(
    Effect.mapError((cause) =>
      fail("TaskWorlds.verify", "world verify returned unreadable JSON.", cause),
    ),
  );
});

/** Unpacks a Slim Capsule into `toDir` and rebinds alternates to this host's mirrors. */
export const unpackTaskWorld = Effect.fn("TaskWorlds.unpack")(function* (input: {
  readonly fromDir: string;
  readonly toDir: string;
  readonly finalDir?: string | undefined;
  readonly cacheDir?: string | undefined;
}) {
  const environment = yield* HostProcess.Environment;
  const bin = resolveWorldBinary(environment);
  const cacheDir = input.cacheDir ?? environment.WORLDS_CACHE_ROOT;
  const output = yield* runWorkspaceCommandOrFail({
    operation: "TaskWorlds.unpack",
    command: bin,
    args: [
      "unpack",
      "--from",
      input.fromDir,
      "--to",
      input.toDir,
      ...(input.finalDir ? ["--final-dir", input.finalDir] : []),
      ...(cacheDir ? ["--cache", cacheDir] : []),
      "--json",
    ],
    timeout: "30 minutes",
  });
  return yield* CliUnpackResponse(output).pipe(
    Effect.mapError((cause) =>
      fail("TaskWorlds.unpack", "world unpack returned unreadable JSON.", cause),
    ),
  );
});
