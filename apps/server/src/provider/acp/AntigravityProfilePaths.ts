// oxlint-disable effecttsgo/node-builtin-import -- lstat proves no managed component is a link.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

const isSessionId = Schema.is(Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/)));
const isProjectId = Schema.is(Schema.String.check(Schema.isPattern(/^[0-9a-f]{20}$/)));

/**
 * Proves a native runtime entry is at its literal path below the canonical profile: every
 * component exists with the expected type and none is a link. A link could point at another
 * child's transcript or another session's database under the same profile.
 */
export async function antigravityManagedPath(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: NodeFS.Stats } | undefined> {
  let current = profileRoot;
  let info: NodeFS.Stats | undefined;
  for (const [index, segment] of segments.entries()) {
    current = NodePath.join(current, segment);
    info = await NodeFSP.lstat(current).catch(() => undefined);
    const expectFile = kind === "file" && index === segments.length - 1;
    if (
      info === undefined ||
      info.isSymbolicLink() ||
      (expectFile ? !info.isFile() : !info.isDirectory())
    ) {
      return undefined;
    }
  }
  if (info === undefined) return undefined;
  return (await NodeFSP.realpath(current).catch(() => undefined)) === current
    ? { path: current, info }
    : undefined;
}

export function antigravityProjectProfile(profile: string, projectId: string) {
  return NodePath.join(profile, "antigravity-acp", "projects", projectId);
}

// Only the server writes the index. Each agy sees just its project's native directories.
export async function recordAntigravityProject(
  profile: string,
  projectId: string,
  sessionId: string,
) {
  if (!isSessionId(sessionId)) throw new Error("Invalid Antigravity session id");
  if (!isProjectId(projectId)) throw new Error("Invalid Antigravity project id");
  const directory = NodePath.join(profile, "antigravity-acp", "session-projects");
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const file = NodePath.join(directory, sessionId);
  // Publish a complete record without replacing a concurrent claim from another project.
  const staging = await NodeFSP.mkdtemp(NodePath.join(directory, ".owner-"));
  const owner = NodePath.join(staging, "owner");
  try {
    await NodeFSP.writeFile(owner, projectId, { mode: 0o600 });
    await NodeFSP.link(owner, file).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST" || (await NodeFSP.readFile(file, "utf8")) !== projectId)
        throw error;
    });
  } finally {
    await NodeFSP.rm(staging, { recursive: true, force: true });
  }
}

/** No owner means a host session or one created before project partitioning. */
export async function antigravitySessionProject(profile: string, sessionId: string) {
  if (!isSessionId(sessionId)) throw new Error("Invalid Antigravity session id");
  const owner = await NodeFSP.readFile(
    NodePath.join(profile, "antigravity-acp", "session-projects", sessionId),
    "utf8",
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (owner !== null && !isProjectId(owner)) throw new Error("Invalid Antigravity project id");
  return owner;
}

export async function antigravityProfileRoot(profileDirectory: string, sessionId?: string) {
  const root = await NodeFSP.realpath(profileDirectory).catch(() => undefined);
  if (!root || !sessionId || !isSessionId(sessionId)) return root;
  const owner = await antigravitySessionProject(root, sessionId).catch(() => undefined);
  if (owner === null) return root;
  if (owner === undefined) return undefined;
  return (await antigravityManagedPath(root, ["antigravity-acp", "projects", owner], "directory"))
    ?.path;
}
