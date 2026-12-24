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

// A world whose capsule is proven and published. Only this name may be deleted.
const SHELVED_COPY = /^\.t3-shelved-/;

export const isShelvedCopy = (dir: string) => SHELVED_COPY.test(NodePath.basename(dir));

/**
 * Settles what a shelving left aside, whether it ended or a crash cut it off. Until its capsule is
 * published the folder is the world, so it goes back, and what appeared in its place is kept beside
 * it. Afterwards it is a copy: it gets a name that is never put back, for the caller to delete,
 * before a turn can take the capsule off the shelf.
 */
export function recoverShelving(
  baseDir: string,
  worldRoot: string,
): { readonly stray?: string; readonly shelvedCopy?: string } {
  const aside = shelvingAsideDir(worldRoot);
  if (!NodeFS.existsSync(aside)) return {};
  const id = NodeCrypto.randomUUID().slice(0, 8);
  const slug = NodePath.basename(worldRoot);
  const shelf = taskWorldShelfDirFor(baseDir, slug, worldRoot);
  if (NodeFS.existsSync(NodePath.join(shelf, "capsule.json"))) {
    const shelvedCopy = NodePath.join(NodePath.dirname(worldRoot), `.t3-shelved-${slug}-${id}`);
    NodeFS.renameSync(aside, shelvedCopy);
    return { shelvedCopy };
  }
  if (!NodeFS.existsSync(worldRoot)) {
    NodeFS.renameSync(aside, worldRoot);
    return {};
  }
  const stray = `${worldRoot}.stray-${id}`;
  NodeFS.renameSync(worldRoot, stray);
  NodeFS.renameSync(aside, worldRoot);
  return { stray };
}
