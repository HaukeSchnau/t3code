// oxlint-disable effecttsgo/node-builtin-import -- shared on-disk launcher protocol uses canonical paths and SHA-256 identities.
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { worldThreadSlice } from "../world/threadWorldPaths.ts";

/** Detect registrations even if the launcher is missing, so isolated projects never silently run on the host. */
export async function isSeparateProject(cwd: string, stateDirectory?: string): Promise<boolean> {
  const state = stateDirectory ?? NodePath.join(NodeOS.homedir(), ".local/state/agent-exec");
  let candidate = await NodeFSP.realpath(cwd).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return NodePath.resolve(cwd);
    throw error;
  });
  while (true) {
    const id = NodeCrypto.createHash("sha256").update(candidate).digest("hex").slice(0, 20);
    const exists = await NodeFSP.stat(NodePath.join(state, "projects", `${id}.json`)).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    if (exists) return true;
    const parent = NodePath.dirname(candidate);
    if (candidate === parent) return false;
    candidate = parent;
  }
}

const SeparateWorkspaceMetadata = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  sourceRevision: Schema.optional(Schema.NullOr(Schema.String)),
  profile: Schema.optional(Schema.Literals(["familiar", "minimal"])),
  layout: Schema.optional(Schema.Literals(["repository", "directory", "world"])),
  ready: Schema.optional(Schema.Boolean),
  repositories: Schema.optional(
    Schema.Array(
      Schema.Struct({ path: Schema.String, sourceRevision: Schema.NullOr(Schema.String) }),
    ),
  ),
});

const Registration = Schema.fromJsonString(
  Schema.Struct({
    root: Schema.String,
    home: Schema.optional(Schema.String),
    workspace: Schema.optional(
      Schema.Struct({ ...SeparateWorkspaceMetadata.fields, visibleRoot: Schema.String }),
    ),
    projectId: Schema.optional(Schema.NullOr(Schema.String)),
    world: Schema.optional(Schema.Struct({ thread: Schema.String })),
    network: Schema.optional(Schema.Struct({ address: Schema.String })),
  }),
);

const decodeRegistration = Schema.decodeUnknownSync(Registration);

/** Resolve by the host workspace identity; identical paths in two namespaces are unrelated. */
export async function readSeparateProject(cwd: string, stateDirectory?: string) {
  const state = stateDirectory ?? NodePath.join(NodeOS.homedir(), ".local/state/agent-exec");
  const canonicalCwd = await NodeFSP.realpath(cwd).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return NodePath.resolve(cwd);
    // As in WorkspaceFileSystem: native realpath fails with UNKNOWN on some FUSE drives.
    if (error.code === "UNKNOWN") {
      return new Promise<string>((resolve, reject) =>
        NodeFS.realpath(cwd, (cause, resolved) => (cause ? reject(cause) : resolve(resolved))),
      );
    }
    throw error;
  });
  let candidate = canonicalCwd;
  while (true) {
    const id = NodeCrypto.createHash("sha256").update(candidate).digest("hex").slice(0, 20);
    const contents = await NodeFSP.readFile(
      NodePath.join(state, "projects", `${id}.json`),
      "utf8",
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (contents !== undefined) {
      const record = decodeRegistration(contents);
      if (record.root !== candidate) throw new Error("Invalid project environment root");
      return { ...record, id, canonicalCwd, state: NodePath.join(state, "environments", id) };
    }
    const parent = NodePath.dirname(candidate);
    if (candidate === parent) return undefined;
    candidate = parent;
  }
}

/** pasta's address for the host's loopback inside a project environment (agent-exec's workspaces.py). */
const HOST_LOOPBACK_ALIAS = "10.0.2.2";

/**
 * The agent's view of a registered project: its cwd below the visible root, and host
 * integrations through the environment's gateway because localhost stays private to it.
 */
export async function projectProviderView(cwd: string, stateDirectory?: string) {
  const record = await readSeparateProject(cwd, stateDirectory);
  if (!record) return undefined;
  const workspace = record.workspace;
  return {
    id: record.id,
    // agent-exec can allocate the address during launch, after this view was made.
    listenerAddress: async () => {
      if (!workspace) return "127.0.0.1";
      const current = await readSeparateProject(cwd, stateDirectory);
      const address = current?.network?.address;
      return current?.id === record.id &&
        address &&
        /^127\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(address)
        ? address
        : undefined;
    },
    cwd: workspace?.visibleRoot
      ? NodePath.join(workspace.visibleRoot, NodePath.relative(record.root, record.canonicalCwd))
      : cwd,
    /** The environment's /tmp, which agent-exec also mounts at this host path inside it. */
    scratch: NodePath.join(record.state, "tmp"),
    endpoint: (endpoint: string) => {
      if (!workspace) return endpoint;
      const url = new URL(endpoint);
      if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
        url.hostname = HOST_LOOPBACK_ALIAS;
      }
      return url.toString();
    },
    /** The host's loopback as the agent reaches it, when the agent has its own network. */
    ...(workspace ? { loopbackAlias: HOST_LOOPBACK_ALIAS } : {}),
    /** A thread world's slice, which holds its agent, commands and dev servers. */
    ...(record.world === undefined ? {} : { slice: worldThreadSlice(record.world.thread) }),
  };
}

function relativeWithin(root: string, path: string) {
  const relative = NodePath.relative(root, path);
  return relative === ".." ||
    relative.startsWith(`..${NodePath.sep}`) ||
    NodePath.isAbsolute(relative)
    ? undefined
    : relative;
}

const lexists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    },
  );

/** Resolve namespace files for media and editor reads without falling back to unrelated host files. */
export async function projectHostPath(
  cwd: string,
  filePath: string,
  stateDirectory?: string,
  attachmentsDir?: string,
) {
  const record = await readSeparateProject(cwd, stateDirectory);
  if (!record) return filePath;
  const home = record.home ?? NodeOS.homedir();
  const visibleRoot = record.workspace?.visibleRoot ?? record.root;
  const requested = NodePath.isAbsolute(filePath)
    ? NodePath.normalize(filePath)
    : NodePath.resolve(cwd, filePath);
  // A thread environment sees the host's home with its own writes over it (agent-exec's
  // home_layer.py); a separate project's home is its private directory alone.
  const homeLayer = NodePath.join(record.state, "home");
  const inHome = relativeWithin(home, requested);
  // A path the thread deleted, or one below a folder it deleted, has a unionfs whiteout.
  const deletedInLayer = async (relative: string) => {
    const parts = relative.split(NodePath.sep);
    for (let end = 1; end <= parts.length; end++) {
      const whiteout = `${NodePath.join(homeLayer, ".unionfs", ...parts.slice(0, end))}_HIDDEN~`;
      if (await lexists(whiteout)) return true;
    }
    return false;
  };
  const homeActual =
    record.workspace === undefined ||
    (inHome !== undefined &&
      ((await lexists(NodePath.join(homeLayer, inHome))) || (await deletedInLayer(inHome))))
      ? homeLayer
      : home;
  const attachments = attachmentsDir ?? NodePath.join(home, ".t3/userdata/attachments");
  const mappings = [
    [record.root, record.root],
    [record.state, record.state],
    [attachments, attachments],
    [visibleRoot, record.root],
    ["/tmp", NodePath.join(record.state, "tmp")],
    ["/srv/agent-share", "/srv/agent-share"],
    [home, homeActual],
  ] as const;
  for (const [visible, actual] of mappings) {
    const relative = relativeWithin(visible, requested);
    if (relative === undefined) continue;
    const actualRoot = await NodeFSP.realpath(actual).catch(() => actual);
    const result = NodePath.join(actualRoot, relative);
    // Host realpath must not follow a project symlink into another checkout. A host home path the
    // server can't traverse (EACCES) leads nowhere else either; its read fails on its own.
    const canonical = await NodeFSP.realpath(result).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "EACCES") return result;
      throw error;
    });
    if (relativeWithin(actualRoot, canonical) === undefined)
      throw new Error("Environment file leaves its mounted directory");
    return canonical;
  }
  throw new Error("File is not visible in this project environment");
}

/**
 * The roots among `roots` that agent-exec keeps private state for: their environment, or a removal
 * of it that failed after its rename, which `forget-state` finishes. A root is named as agent-exec
 * names it, by its parent's real path, since a torn-down root itself is gone.
 */
export function rootsWithPrivateState(
  roots: Iterable<string>,
  stateDirectory?: string,
): ReadonlySet<string> {
  const environments = NodePath.join(
    stateDirectory ?? NodePath.join(NodeOS.homedir(), ".local/state/agent-exec"),
    "environments",
  );
  let names: ReadonlyArray<string>;
  try {
    names = NodeFS.readdirSync(environments);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
  const ids = new Set(names.map((name) => /^(?:\.removed-)?([0-9a-f]{20})(?:-|$)/.exec(name)?.[1]));
  const identity = (root: string) => {
    let parent = NodePath.dirname(NodePath.resolve(root));
    try {
      parent = NodeFS.realpathSync(parent);
    } catch {
      // A missing parent is named as given, as agent-exec's resolve() names it.
    }
    const canonical = NodePath.join(parent, NodePath.basename(root));
    return NodeCrypto.createHash("sha256").update(canonical).digest("hex").slice(0, 20);
  };
  return new Set([...roots].filter((root) => ids.has(identity(root))));
}

/** Root changes need an explicit runtime migration, rather than silently dropping registration. */
export async function assertSeparateProjectRootUnchanged(
  projectId: string,
  root: string,
  stateDirectory?: string,
) {
  const directory = NodePath.join(
    stateDirectory ?? NodePath.join(NodeOS.homedir(), ".local/state/agent-exec"),
    "projects",
  );
  const files = await NodeFSP.readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    const record = decodeRegistration(
      await NodeFSP.readFile(NodePath.join(directory, file), "utf8"),
    );
    if (record.projectId === projectId && !record.workspace?.id && record.root !== root) {
      throw new Error(
        "Separate project directories cannot be moved through project settings. Request outside help to migrate the environment.",
      );
    }
  }
}
