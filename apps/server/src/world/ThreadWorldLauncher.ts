/**
 * Thread worlds through agent-exec (patches/worlds.md). agent-exec owns the thread's
 * namespaces and its registration with the worldfs daemon; T3 picks the host directory and the
 * daemon's thread key, and reads back the registration that routes the thread's processes.
 */
import {
  type ProjectId,
  type ThreadId,
  WorldHomeChange,
  type WorldId,
  type WorldSettings,
  type WorldThreadUsage,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { readSeparateProject } from "../project/SeparateProjectRegistry.ts";
import { isolatedWorkspacesAvailable } from "../workspace/IsolatedWorkspaces.ts";
import {
  ManagedWorkspaceError,
  runWorkspaceCommand,
  runWorkspaceCommandOrFail,
} from "../workspace/WorkspaceCommand.ts";
import { worldThreadKey } from "./threadWorldPaths.ts";

const decodeRegistration = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      root: Schema.String,
      workspace: Schema.Struct({ id: Schema.optional(Schema.NullOr(Schema.String)) }),
    }),
  ),
);

const fail = (operation: string, detail: string, cause?: unknown) =>
  new ManagedWorkspaceError({ operation, detail, ...(cause === undefined ? {} : { cause }) });

const requireLauncher = Effect.fn("ThreadWorlds.launcher")(function* (operation: string) {
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const launcher = environment.T3CODE_EXECUTION_LAUNCHER;
  if (!launcher || !isolatedWorkspacesAvailable(platform, environment)) {
    return yield* fail(
      operation,
      "This host cannot run threads in a world. Worlds need Linux and the agent-exec launcher.",
    );
  }
  return launcher;
});

export interface ThreadWorldInput {
  readonly root: string;
  readonly world: WorldId;
  readonly settings: WorldSettings;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}

/** `agent-exec world`, which creates the thread world or confirms an existing one. */
export const registerThreadWorld = Effect.fn("ThreadWorlds.register")(function* (
  input: ThreadWorldInput,
) {
  const launcher = yield* requireLauncher("ThreadWorlds.register");
  const thread = worldThreadKey(input.threadId);
  const output = yield* runWorkspaceCommandOrFail({
    operation: "ThreadWorlds.register",
    command: launcher,
    args: [
      "world",
      input.root,
      "--world",
      input.world,
      "--path",
      input.settings.path,
      "--thread",
      thread,
      "--project-id",
      input.projectId,
      ...(input.settings.repo === undefined ? [] : ["--repo", input.settings.repo]),
      ...input.settings.mounts.flatMap((mount) => ["--mount", mount]),
    ],
    timeout: "2 minutes",
  });
  const registration = yield* decodeRegistration(output).pipe(
    Effect.mapError((cause) =>
      fail("ThreadWorlds.register", "agent-exec returned an unreadable registration.", cause),
    ),
  );
  if (registration.root !== input.root || registration.workspace.id !== thread) {
    return yield* fail(
      "ThreadWorlds.register",
      "agent-exec returned another thread world's registration.",
    );
  }
  return input.root;
});

/** The daemon's thread key of a registered thread world, or undefined before registration. */
export const registeredThreadKey = Effect.fn("ThreadWorlds.registeredKey")(function* (
  root: string,
) {
  const environment = yield* HostProcess.Environment;
  const record = yield* Effect.tryPromise({
    try: () => readSeparateProject(root, environment.AGENT_EXEC_STATE),
    catch: (cause) =>
      fail("ThreadWorlds.registeredKey", "Could not read the thread world's registration.", cause),
  });
  return record?.root === root ? (record.workspace?.id ?? undefined) : undefined;
});

/**
 * `agent-exec world-notes`: commits the thread's note changes in the world repo at the thread
 * world's root, merges the remote's, and pushes, unless a file must never leave the machine.
 */
export const pushThreadWorldNotes = Effect.fn("ThreadWorlds.pushNotes")(function* (root: string) {
  const launcher = yield* requireLauncher("ThreadWorlds.pushNotes");
  yield* runWorkspaceCommandOrFail({
    operation: "ThreadWorlds.pushNotes",
    command: launcher,
    args: ["world-notes", root],
    timeout: "2 minutes",
  });
});

const decodeForgotten = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Literals(["removed", "absent", "registered", "failed"])),
  ),
);

/**
 * `agent-exec forget-state`: removes the private state of thread worlds that have no
 * registration, and keeps it for any that has one. Returns each root's outcome.
 */
export const forgetThreadWorldState = Effect.fn("ThreadWorlds.forgetState")(function* (
  roots: ReadonlyArray<string>,
) {
  const launcher = yield* requireLauncher("ThreadWorlds.forgetState");
  const result = yield* runWorkspaceCommand({
    operation: "ThreadWorlds.forgetState",
    command: launcher,
    args: ["forget-state", ...roots],
    timeout: "10 minutes",
  });
  // A root that fails fails the command too, but stdout still has every root's outcome.
  const outcomes = yield* decodeForgotten(result.stdout).pipe(
    Effect.mapError((cause) =>
      fail(
        "ThreadWorlds.forgetState",
        result.stderr.trim() || "agent-exec returned unreadable outcomes.",
        cause,
      ),
    ),
  );
  return { outcomes, errors: result.stderr.trim() };
});

/**
 * What the world repo's remote doesn't have yet: changed files, and commits on HEAD or a local
 * branch that no remote has (agent-exec's `notes_state`).
 */
export const threadWorldNotesState = Effect.fn("ThreadWorlds.notesState")(function* (root: string) {
  const git = (args: ReadonlyArray<string>) =>
    runWorkspaceCommandOrFail({
      operation: "ThreadWorlds.notesState",
      command: "git",
      args: ["-C", root, ...args],
      timeout: "30 seconds",
    });
  // Whatever `status.showUntrackedFiles` says: an untracked file is work too.
  const changed = yield* git(["status", "--porcelain", "--untracked-files=normal"]);
  const ahead = yield* git([
    "rev-list",
    "--count",
    "HEAD",
    "--branches",
    "--tags",
    "--glob=refs/stas[h]",
    "--not",
    "--remotes=origin",
  ]);
  return {
    dirty: changed === "" ? 0 : changed.split("\n").length,
    ahead: Number.parseInt(ahead, 10) || 0,
  };
});

const decodeHomeChanges = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ changes: Schema.Array(WorldHomeChange), omitted: Schema.Number }),
  ),
);

/** `agent-exec home-changes`: the files the thread wrote over the host's home. */
export const threadWorldHomeChanges = Effect.fn("ThreadWorlds.homeChanges")(function* (
  root: string,
) {
  const launcher = yield* requireLauncher("ThreadWorlds.homeChanges");
  const output = yield* runWorkspaceCommandOrFail({
    operation: "ThreadWorlds.homeChanges",
    command: launcher,
    args: ["home-changes", root],
    timeout: "30 seconds",
  });
  return yield* decodeHomeChanges(output).pipe(
    Effect.mapError((cause) =>
      fail("ThreadWorlds.homeChanges", "agent-exec returned unreadable home changes.", cause),
    ),
  );
});

/**
 * `agent-exec home-keep`: copies the thread's version of a home file or folder into the host's
 * home, and the thread reads the host's file from then on.
 */
export const keepThreadWorldHomeFile = Effect.fn("ThreadWorlds.keepHomeFile")(function* (
  root: string,
  path: string,
) {
  const launcher = yield* requireLauncher("ThreadWorlds.keepHomeFile");
  yield* runWorkspaceCommandOrFail({
    operation: "ThreadWorlds.keepHomeFile",
    command: launcher,
    args: ["home-keep", root, path],
    timeout: "2 minutes",
  });
});

const sliceNumber = (value: string | undefined) => {
  // systemd prints `[not set]` or the 64-bit maximum for a value it has no limit or reading for.
  const parsed = value === undefined || !/^\d+$/.test(value) ? undefined : Number(value);
  return parsed !== undefined && Number.isSafeInteger(parsed) ? parsed : undefined;
};

/** What a thread's slice holds now and at its peak; undefined while the slice doesn't run. */
export const threadSliceUsage = Effect.fn("ThreadWorlds.sliceUsage")(function* (slice: string) {
  const result = yield* runWorkspaceCommand({
    operation: "ThreadWorlds.sliceUsage",
    command: "systemctl",
    args: [
      "--user",
      "show",
      slice,
      "--property=ActiveState,MemoryCurrent,MemoryPeak,MemoryMax,CPUUsageNSec",
    ],
    timeout: "5 seconds",
  });
  const values = new Map(
    result.stdout
      .split("\n")
      .map((line) => line.split("=", 2) as [string, string | undefined])
      .map(([key, value]) => [key, value?.trim()] as const),
  );
  const current = sliceNumber(values.get("MemoryCurrent"));
  if (values.get("ActiveState") !== "active" || current === undefined) return undefined;
  const peak = sliceNumber(values.get("MemoryPeak"));
  const max = sliceNumber(values.get("MemoryMax"));
  const cpu = sliceNumber(values.get("CPUUsageNSec"));
  return {
    memoryCurrentBytes: current,
    ...(peak === undefined ? {} : { memoryPeakBytes: peak }),
    ...(max === undefined ? {} : { memoryMaxBytes: max }),
    ...(cpu === undefined ? {} : { cpuSeconds: cpu / 1e9 }),
  } satisfies WorldThreadUsage;
});

/** What a capsule export found running in the thread, none of which moves (patches/capsules.md). */
export const CapsuleResidue = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("process"),
    unit: Schema.String,
    command: Schema.String,
    cwd: Schema.optional(Schema.NullOr(Schema.String)),
    ports: Schema.optional(Schema.Array(Schema.Number)),
    /** The T3 thread it runs for, from the environment T3 gives agents and terminals. */
    thread: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("service"),
    name: Schema.String,
    command: Schema.optional(Schema.NullOr(Schema.String)),
    cwd: Schema.optional(Schema.NullOr(Schema.String)),
    port: Schema.optional(Schema.NullOr(Schema.Number)),
    url: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]);
export type CapsuleResidue = typeof CapsuleResidue.Type;

const decodeCapsuleExport = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      residue: Schema.Array(CapsuleResidue),
      bytes: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
    }),
  ),
);

/**
 * `agent-exec capsule-export`: records what runs in the thread, stops it, has worldfs hold it
 * still, and packs its world and layer into `dir`. It deletes nothing.
 */
export const exportThreadCapsule = Effect.fn("ThreadWorlds.capsuleExport")(function* (
  root: string,
  dir: string,
) {
  const launcher = yield* requireLauncher("ThreadWorlds.capsuleExport");
  const output = yield* runWorkspaceCommandOrFail({
    operation: "ThreadWorlds.capsuleExport",
    command: launcher,
    args: ["capsule-export", root, "--out", dir],
    timeout: "20 minutes",
  });
  return yield* decodeCapsuleExport(output).pipe(
    Effect.mapError((cause) =>
      fail(
        "ThreadWorlds.capsuleExport",
        "agent-exec returned an unreadable capsule summary.",
        cause,
      ),
    ),
  );
});

const decodeWorldStop = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ residue: Schema.Array(CapsuleResidue) })),
);

/**
 * `agent-exec world-stop`: stops everything the thread world runs, as `retire` does, keeping its
 * files, and returns what ran.
 */
export const stopThreadWorld = Effect.fn("ThreadWorlds.stop")(function* (root: string) {
  const launcher = yield* requireLauncher("ThreadWorlds.stop");
  const output = yield* runWorkspaceCommandOrFail({
    operation: "ThreadWorlds.stop",
    command: launcher,
    args: ["world-stop", root],
    // Recovery caps the whole step; agent-exec bounds each systemctl stop itself.
    timeout: "10 minutes",
  });
  const stopped = yield* decodeWorldStop(output).pipe(
    Effect.mapError((cause) =>
      fail("ThreadWorlds.stop", "agent-exec returned an unreadable list of what ran.", cause),
    ),
  );
  return stopped.residue;
});

const KeptBranchFields = Schema.Struct({
  name: Schema.String,
  commit: Schema.String,
  here: Schema.String,
  ref: Schema.String,
});
/** A thread's branch the target already held at another commit (native/worldfs/README.md). */
export const KeptBranch = Schema.Struct({ repo: Schema.String, ...KeptBranchFields.fields });
export type KeptBranch = typeof KeptBranch.Type;

const decodeCapsuleImport = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      root: Schema.String,
      repos: Schema.optional(
        Schema.Array(
          Schema.Struct({
            repo: Schema.String,
            kept: Schema.optional(Schema.Array(KeptBranchFields)),
          }),
        ),
      ),
    }),
  ),
);

/**
 * `agent-exec capsule-import`: unpacks a capsule's world and layer at `root` and registers it
 * under this host's project for the world. Returns the branches it kept at this host's commits.
 */
export const importThreadCapsule = Effect.fn("ThreadWorlds.capsuleImport")(function* (
  root: string,
  dir: string,
  projectId: string,
) {
  const launcher = yield* requireLauncher("ThreadWorlds.capsuleImport");
  const output = yield* runWorkspaceCommandOrFail({
    operation: "ThreadWorlds.capsuleImport",
    command: launcher,
    args: ["capsule-import", root, "--from", dir, "--project-id", projectId],
    timeout: "20 minutes",
  });
  const imported = yield* decodeCapsuleImport(output).pipe(
    Effect.mapError((cause) =>
      fail("ThreadWorlds.capsuleImport", "agent-exec returned an unreadable registration.", cause),
    ),
  );
  if (imported.root !== root) {
    return yield* fail(
      "ThreadWorlds.capsuleImport",
      "agent-exec returned another thread world's registration.",
    );
  }
  return (imported.repos ?? []).flatMap(({ repo, kept }): ReadonlyArray<KeptBranch> =>
    (kept ?? []).map((branch) => ({ repo, ...branch })),
  );
});

/** `agent-exec capsule-hold`: worldfs holds the thread before anything stops it. */
export const holdThreadCapsule = Effect.fn("ThreadWorlds.capsuleHold")(function* (root: string) {
  const launcher = yield* requireLauncher("ThreadWorlds.capsuleHold");
  yield* runWorkspaceCommandOrFail({
    operation: "ThreadWorlds.capsuleHold",
    command: launcher,
    args: ["capsule-hold", root],
    timeout: "1 minute",
  });
});

/** `agent-exec capsule-release`: an aborted move lets worldfs move the thread's repos again. */
export const releaseThreadCapsule = Effect.fn("ThreadWorlds.capsuleRelease")(function* (
  root: string,
) {
  const launcher = yield* requireLauncher("ThreadWorlds.capsuleRelease");
  yield* runWorkspaceCommandOrFail({
    operation: "ThreadWorlds.capsuleRelease",
    command: launcher,
    args: ["capsule-release", root],
    timeout: "1 minute",
  });
});

/**
 * `agent-exec retire --remove-checkout --moved`: removes a thread world whose work now lives in
 * a capsule or on another host, home layer included.
 */
export const retireMovedThreadWorld = Effect.fn("ThreadWorlds.retireMoved")(function* (
  root: string,
) {
  const launcher = yield* requireLauncher("ThreadWorlds.retireMoved");
  yield* runWorkspaceCommandOrFail({
    operation: "ThreadWorlds.retireMoved",
    command: launcher,
    args: ["retire", root, "--remove-checkout", "--moved"],
    timeout: "5 minutes",
  });
});
