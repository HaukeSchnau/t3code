// oxlint-disable effecttsgo/node-builtin-import -- a shelved capsule is a host directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

import { canonicalTaskWorldPath } from "../world/TaskWorlds.ts";

/** Where a shelved thread's capsule waits on this host until its next turn unpacks it. */
export function shelvedDirFor(baseDir: string, key: string): string {
  return NodePath.join(baseDir, "capsules", "shelved", key);
}

/**
 * Root-scoped shelf directory for a Task World, keyed by both slug and canonical world root so
 * two configured `worldsDir` roots sharing the same slug never collide.
 */
export function taskWorldShelfDirFor(baseDir: string, slug: string, worldRoot: string): string {
  const canonical = canonicalTaskWorldPath(worldRoot);
  const hash = NodeCrypto.createHash("sha256").update(canonical).digest("hex").slice(0, 12);
  return shelvedDirFor(baseDir, `task-${slug}-${hash}`);
}

const decodeCapsuleSourceDir = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ sourceDir: Schema.optional(Schema.String) })),
);

/** Reads `sourceDir` from a shelved Task World's `capsule.json`, or undefined if unreadable. */
export function readShelvedTaskWorldSourceDir(capsuleMetaPath: string): string | undefined {
  try {
    const raw = NodeFS.readFileSync(capsuleMetaPath, "utf8");
    const parsed = decodeCapsuleSourceDir(raw);
    return parsed.sourceDir;
  } catch {
    return undefined;
  }
}

/** Where a Task World waits while its finished capsule is compared with it. */
export const shelvingAsideDir = (worldRoot: string) =>
  NodePath.join(NodePath.dirname(worldRoot), `.t3-shelving-${NodePath.basename(worldRoot)}`);

/** The world root an aside directory belongs to, or undefined for any other name. */
export function asideWorldRoot(dir: string): string | undefined {
  const slug = /^\.t3-shelving-(.+)$/.exec(NodePath.basename(dir))?.[1];
  return slug === undefined ? undefined : NodePath.join(NodePath.dirname(dir), slug);
}

/** A former world whose capsule was published. It never goes back to its place. */
const SHELVED_COPY = /^\.t3-shelved-(.+)-[0-9a-f]{8}$/;

/** The world root a shelved copy came from, or undefined for any other name. */
export function shelvedCopyRoot(dir: string): string | undefined {
  const slug = SHELVED_COPY.exec(NodePath.basename(dir))?.[1];
  return slug === undefined ? undefined : NodePath.join(NodePath.dirname(dir), slug);
}

/** T3's own record that it compared a copy with its capsule and only the deletion is left. */
export const provenCopyMark = (baseDir: string, copy: string) =>
  NodePath.join(baseDir, "capsules", "proven", NodePath.basename(copy));

/** Makes a file, or a folder's list of names, outlive a power cut. */
export function syncPath(path: string): void {
  const fd = NodeFS.openSync(path, "r");
  try {
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

/** Renames within a folder or between two, and returns once that outlives a power cut. */
export function renameDurably(from: string, to: string): void {
  NodeFS.renameSync(from, to);
  for (const dir of new Set([NodePath.dirname(to), NodePath.dirname(from)])) syncPath(dir);
}

/** What this host already holds of a Task World's place: the world, one aside, or its capsule. */
export const taskWorldHeld = (baseDir: string, worldRoot: string): string | undefined =>
  [
    worldRoot,
    shelvingAsideDir(worldRoot),
    NodePath.join(
      taskWorldShelfDirFor(baseDir, NodePath.basename(worldRoot), worldRoot),
      "capsule.json",
    ),
  ].find((path) => NodeFS.existsSync(path));

/** Moves a world to its place. What stands there is kept beside it, and its new path returned. */
export function putInPlace(from: string, worldRoot: string): string | undefined {
  const stray = NodeFS.existsSync(worldRoot)
    ? `${worldRoot}.stray-${NodeCrypto.randomUUID().slice(0, 8)}`
    : undefined;
  if (stray !== undefined) renameDurably(worldRoot, stray);
  renameDurably(from, worldRoot);
  return stray;
}

/** Gives the folder aside a name that is never put back, once its capsule is on the shelf. */
export function retireAside(worldRoot: string): string {
  const name = `.t3-shelved-${NodePath.basename(worldRoot)}-${NodeCrypto.randomUUID().slice(0, 8)}`;
  const copy = NodePath.join(NodePath.dirname(worldRoot), name);
  renameDurably(shelvingAsideDir(worldRoot), copy);
  return copy;
}

/**
 * Settles what a shelving left aside, whether it ended or a crash cut it off. Until its capsule is
 * published the folder is the world, so it goes back, and what appeared in its place is kept beside
 * it, at the returned path. Afterwards it is a copy, which the sweep deletes once it compared it again: nobody knows what
 * happened to it since the crash.
 */
export function recoverShelving(baseDir: string, worldRoot: string): string | undefined {
  const aside = shelvingAsideDir(worldRoot);
  if (!NodeFS.existsSync(aside)) return undefined;
  const shelf = taskWorldShelfDirFor(baseDir, NodePath.basename(worldRoot), worldRoot);
  if (NodeFS.existsSync(NodePath.join(shelf, "capsule.json"))) {
    retireAside(worldRoot);
    return undefined;
  }
  return putInPlace(aside, worldRoot);
}
