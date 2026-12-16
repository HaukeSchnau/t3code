// oxlint-disable effecttsgo/node-builtin-import -- lstat proves no managed component is a link.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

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
  if (!/^[\w-]{1,128}$/.test(sessionId)) throw new Error("Invalid Antigravity session id");
  if (!/^[0-9a-f]{20}$/.test(projectId)) throw new Error("Invalid Antigravity project id");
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

export async function antigravityProfileRoot(profileDirectory: string, sessionId?: string) {
  const root = await NodeFSP.realpath(profileDirectory).catch(() => undefined);
  if (!root || !sessionId || !/^[\w-]{1,128}$/.test(sessionId)) return root;
  const owner = await NodeFSP.readFile(
    NodePath.join(root, "antigravity-acp", "session-projects", sessionId),
    "utf8",
  ).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : undefined));
  if (owner === null) return root;
  if (!owner || !/^[0-9a-f]{20}$/.test(owner)) return undefined;
  return (await antigravityManagedPath(root, ["antigravity-acp", "projects", owner], "directory"))
    ?.path;
}
