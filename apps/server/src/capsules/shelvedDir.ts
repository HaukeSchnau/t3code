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
