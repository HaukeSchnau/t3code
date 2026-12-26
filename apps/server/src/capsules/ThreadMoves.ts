// oxlint-disable effecttsgo/node-builtin-import -- capsules are host directories and tar files.
/**
 * Moving a world thread to another host between turns, and shelving one on this host
 * (patches/capsules.md, schnau/t3code#301). The source drives a move over its peer link to the
 * target, because links point one way: offer, stop, pack, copy, unpack there, then one write here
 * (the flip, `move.state: "moved"`) hands the thread over, and the target activates it.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  type CapsuleOfferRequest,
  CapsuleOfferResult,
  type CapsuleStepResult,
  CapsuleStepResult as CapsuleStepResultSchema,
  type ThreadMove,
  ThreadMoveError,
  type ThreadMoveStep,
  type ThreadMoveTargetsResult,
} from "@t3tools/contracts/capsules";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type WorldId } from "@t3tools/contracts/world";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { freeAgentSlots, memoryPressureNote } from "@t3tools/shared/placement";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as LocalPlacement from "../placement/LocalPlacement.ts";
import * as Placement from "../placement/Placement.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import {
  removeWorkspaceDirectory,
  runWorkspaceCommandOrFail,
} from "../workspace/WorkspaceCommand.ts";
import {
  withWorkspaceLease,
  withWorkspaceRemovalReservation,
} from "../workspace/workspaceLease.ts";
import {
  CapsuleResidue,
  exportThreadCapsule,
  importThreadCapsule,
  holdThreadCapsule,
  registeredThreadKey,
  releaseThreadCapsule,
  retireMovedThreadWorld,
} from "../world/ThreadWorldLauncher.ts";
import {
  isInWorlds,
  threadWorldOf,
  worldProjectRoot,
  worldThreadKey,
} from "../world/threadWorldPaths.ts";
import {
  canonicalTaskWorldPath,
  clearTaskWorldMoveOwner,
  configuredWorldsDir,
  findTaskWorld,
  isConfinedTaskWorldRoot,
  isT3ManagedTaskWorld,
  isValidTaskWorldSlug,
  markTaskWorldMoveOwner,
  packTaskWorld,
  SHELF_RESERVE_BYTES,
  readTaskWorldManifest,
  readTaskWorldMoveOwner,
  readTaskWorldWork,
  type TaskWorldWork,
  removeTaskWorld,
  rewriteTaskWorldPath,
  shelvedTaskWorldMatch,
  unpackTaskWorld,
} from "../world/TaskWorlds.ts";
import { branchClashRefusal, carriedBranches } from "./branchClash.ts";
import { type CapsuleRecord, exportThreadRecord, importThreadRecords } from "./CapsuleRecord.ts";
import { moveBlocker, moveTargetNote, threadRunsWork, transferBlocker } from "./moveGate.ts";
import {
  AFTER_MOVE_MS,
  AFTER_REFUSAL_MS,
  CANDIDATES_PER_CHECK,
  FULL_CHECKS_BEFORE_MOVE,
  REBALANCE_INTERVAL,
  type RebalanceShell,
  isTaskWorldGroupIdle,
  rebalanceCandidates,
  sharesWorld,
} from "./rebalance.ts";
import {
  shelvedDirFor,
  shelvingAsideDir,
  taskWorldHeld,
  taskWorldShelfDirFor,
} from "./shelvedDir.ts";
import { worldfsRequest, worldfsSocketPath } from "../world/WorldfsClient.ts";
import { worldfsCannotMove, worldfsStats, worldUsers } from "../world/worldfsRelease.ts";
import { SETTLED_STATE_KEPT_MS } from "../world/worldTeardown.ts";
import {
  lastTouchedMs,
  moveEnded,
  settleLeftovers,
  settleShelving,
  shelvableWork,
  shelveFolder,
  stillInUse,
} from "./taskWorldShelf.ts";
import { WAITING_TURNS_INTERVAL, moveWaitingTurn } from "./waitingTurns.ts";
import { processesIn } from "./worldProcesses.ts";
import { moveNoteText } from "./moveNote.ts";
import {
  type MoveRow,
  type MoveTrigger,
  decodeDetail,
  encodeDetail,
  makeMoveRows,
} from "./moveRows.ts";
import { idleWorldKeys } from "./vouch.ts";

export const CAPSULE_OFFER_PATH = "/mcp/capsule/offer";
export const CAPSULE_UPLOAD_PATH = "/mcp/capsule/upload";
export const CAPSULE_UNPACK_PATH = "/mcp/capsule/unpack";
export const CAPSULE_ACTIVATE_PATH = "/mcp/capsule/activate";
export const CAPSULE_DISCARD_PATH = "/mcp/capsule/discard";

const CALL_TIMEOUT = Duration.seconds(30);
// The capsule body itself: about 200 MB for a t3code thread world without node_modules.
export const UPLOAD_TIMEOUT = Duration.minutes(30);
const UNPACK_POLL = Duration.seconds(3);
const UNPACK_DEADLINE_MS = 30 * 60_000;
// As often as a host checks for room (`LocalPlacement`).
const STAY_CHECK_INTERVAL = "3 seconds";
const RETRY_INTERVAL = "30 seconds";
// All agent-exec's retire prints when no thread world is registered at the root.
const UNREGISTERED_ROOT = "agent-exec: No separate environment registered here";
const SHELVE_SWEEP_INTERVAL = "30 minutes";
// Packing and comparing a world takes minutes, so one that failed waits this long.
const FAILED_SHELF_RETRY_MS = 6 * 60 * 60_000;
// Below this much available memory the sweep leaves the rest of the worlds for later.
const SHELVE_MIN_MEMORY_BYTES = 2 * 1024 ** 3;
const MOVE_STATE_SHOWN_MS = 60 * 60_000;

const rowThreadIds = (row: MoveRow): ReadonlyArray<ThreadId> => {
  const detail = decodeDetail(row.detail_json);
  const ids = [row.thread_id as ThreadId];
  for (const id of detail.threadIds ?? []) {
    if (!ids.includes(id as ThreadId)) ids.push(id as ThreadId);
  }
  return ids;
};

const isTaskRow = (row: MoveRow): boolean => decodeDetail(row.detail_json).kind === "task";

/** A move nobody asked for, which must not end or start anything the user left as it is. */
const isAutomatic = (row: MoveRow): boolean => {
  const { trigger } = decodeDetail(row.detail_json);
  return trigger === "rebalance" || trigger === "waiting";
};

const pathInsideRoot = (candidate: string | null, root: string): boolean => {
  if (candidate === null) return false;
  const resolved = canonicalTaskWorldPath(candidate);
  const resolvedRoot = canonicalTaskWorldPath(root);
  return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${NodePath.sep}`);
};

const fail = (message: string) => new ThreadMoveError({ message });

/** An attachment file the capsule lacked, sent with the activation as base64. */
export const CapsuleAttachment = Schema.Struct({ name: Schema.String, data: Schema.String });
type CapsuleAttachment = typeof CapsuleAttachment.Type;
const isThreadMoveError = Schema.is(ThreadMoveError);
const decodeResidue = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(CapsuleResidue)),
);

export class ThreadMoves extends Context.Service<
  ThreadMoves,
  {
    /** Starts moving the thread to a linked host; the move runs on after this returns its id. */
    readonly move: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly reason: string;
      readonly trigger: MoveTrigger;
      /** Starts the next turn on the target with this message, as an agent's move asks. */
      readonly continuation?: string;
      /** The waiting turn the move is for; it is undone once that turn no longer waits. */
      readonly waitingRunId?: RunId;
      /** For automatic Task World rebalance: reject if new collaborators attached before the lease. */
      readonly expectedThreadIds?: ReadonlyArray<ThreadId>;
    }) => Effect.Effect<{ readonly moveId: string }, ThreadMoveError>;
    /**
     * Moves the thread once its current turn has ended, as an agent's own move asks: the agent
     * calls it last in its turn.
     */
    readonly scheduleMove: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly reason: string;
      readonly trigger: MoveTrigger;
      readonly continuation?: string;
    }) => Effect.Effect<{ readonly moveId: string }, ThreadMoveError>;
    /** Packs the thread's world into a capsule on this host and removes the world. */
    readonly shelve: (threadId: ThreadId) => Effect.Effect<void, ThreadMoveError>;
    /** The hosts the thread could move to now, or why it can't move. */
    readonly targets: (
      threadId: ThreadId,
      /** Asks for a move nobody made, because the thread's turn waits for room. */
      forWaitingTurn?: boolean,
    ) => Effect.Effect<ThreadMoveTargetsResult, ThreadMoveError>;
    /** Why the thread, with those that move along, can't move now, or undefined. */
    readonly blocker: (threadId: ThreadId) => Effect.Effect<string | undefined>;
    readonly offer: (input: CapsuleOfferRequest) => Effect.Effect<CapsuleOfferResult>;
    readonly receive: (
      moveId: string,
      body: Stream.Stream<Uint8Array, unknown>,
    ) => Effect.Effect<{ readonly sha256: string; readonly bytes: number }, ThreadMoveError>;
    readonly unpack: (input: {
      readonly moveId: string;
      readonly sha256: string;
      readonly bytes: number;
    }) => Effect.Effect<CapsuleStepResult>;
    readonly activate: (input: {
      readonly moveId: string;
      readonly record: CapsuleRecord;
      readonly records?: ReadonlyArray<CapsuleRecord> | undefined;
      readonly closedTerminals?: number | undefined;
      /** Its messages say which of them the move held; an older source's don't. */
      readonly marksMoveHolds?: boolean | undefined;
      readonly attachments?: ReadonlyArray<CapsuleAttachment> | undefined;
    }) => Effect.Effect<CapsuleStepResult>;
    readonly discard: (moveId: string) => Effect.Effect<CapsuleStepResult>;
  }
>()("t3/capsules/ThreadMoves") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const terminals = yield* TerminalManager.TerminalManager;
  const links = yield* PeerLinks.PeerLinks;
  const local = yield* LocalPlacement.LocalPlacement;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projects = yield* ProjectService.ProjectService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const sql = yield* SqlClient.SqlClient;
  const httpClient = yield* HttpClient.HttpClient;
  const processContext = yield* Effect.context<ProcessRunner.ProcessRunner>();
  const layerScope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const sqlContext = yield* Effect.context<SqlClient.SqlClient>();

  // Moves this process is still running, so the reconcile loop leaves them alone.
  const running = new Set<string>();
  // Task World canonical roots currently being shelved, serialized against `prepareMove`.
  const shelvingRoots = new Set<string>();
  // Why each world stayed unpacked so far, so a sweep logs each reason once.
  const keptWorlds = new Map<string, Set<string>>();
  // Worlds whose capsule failed, which costs minutes to try again, and until when the sweep waits.
  const failedShelves = new Map<string, { readonly reason: string; readonly retryAtMs: number }>();
  const capsulesDir = NodePath.join(config.baseDir, "capsules");
  const outgoingDir = (moveId: string) => NodePath.join(capsulesDir, "outgoing", moveId);
  const incomingDir = (moveId: string) => NodePath.join(capsulesDir, "incoming", moveId);
  const taskWorldUnpackStageDir = (root: string, moveId: string) => {
    const safeMoveId = moveId.replace(/[^A-Za-z0-9._-]/g, "_");
    return NodePath.join(NodePath.dirname(NodePath.resolve(root)), `.t3-unpack-${safeMoveId}`);
  };
  const shelvedDir = (key: string) => shelvedDirFor(config.baseDir, key);

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const environmentId = yield* serverEnvironment.getEnvironmentId;
  const environmentLabel = (yield* serverEnvironment.getDescriptor).label;

  const { readRow, insertRow, setRowState, updateDetail } = makeMoveRows(sql);

  /** For the writes a move depends on: the flip, and the undo that frees the thread again. */
  const recordMove = Effect.fn("ThreadMoves.recordMove")(function* (
    threadId: ThreadId,
    move: ThreadMove | null,
    options?: { readonly unlessQueueHeld?: boolean },
  ) {
    yield* threads
      .dispatch({
        type: "thread.move.set",
        commandId: CommandId.make(yield* randomUuidV4),
        threadId,
        move,
        ...options,
      })
      .pipe(Effect.mapError((cause) => fail(`Could not record the move: ${String(cause)}`)));
  });

  /** For progress the thread shows; a move goes on without it. */
  const setMove = (threadId: ThreadId, move: ThreadMove | null) =>
    recordMove(threadId, move).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not record a thread's move", { threadId, cause }),
      ),
    );

  /** Resumes the queue once a move ended, without what the user stopped or a failure holds. */
  const resumeQueue = Effect.fn("ThreadMoves.resumeQueue")(
    function* (threadId: ThreadId, moveHoldsOnly = true) {
      yield* threads.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(yield* randomUuidV4),
        threadId,
        moveHoldsOnly,
      });
    },
    (effect, threadId, _moveHoldsOnly?: boolean) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("A moved thread had no queue to resume", { threadId, cause }),
        ),
      ),
  );

  const records = (threadId: ThreadId) =>
    Effect.zipWith(
      threads.getThreadRecords(threadId, [
        "runs",
        "runtimeRequests",
        "providerThreads",
        "providerSessions",
        "subagents",
      ]),
      threads.getAgentWatches(threadId),
      (read, agentWatches) => ({ ...read, agentWatches }),
    ).pipe(Effect.mapError((cause) => fail(`Could not read the thread: ${String(cause)}`)));

  /** The thread's world on this host (legacy `worldfs` or Path C Task World), or a refusal. */
  const worldOf = Effect.fn("ThreadMoves.worldOf")(function* (worktreePath: string | null) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(() => fail("Could not read this host's settings.")),
    );
    const legacy =
      worktreePath === null
        ? undefined
        : threadWorldOf(config.baseDir, settings.worlds, worktreePath);
    if (legacy !== undefined) {
      return { kind: "worldfs" as const, ...legacy };
    }
    if (worktreePath !== null && !isInWorlds(config.baseDir, worktreePath)) {
      const found = findTaskWorld(worktreePath);
      if (found !== undefined) {
        const worldSettings = settings.worlds[found.manifest.area];
        if (worldSettings === undefined) {
          return yield* fail(`This host doesn't serve the ${found.manifest.area} area.`);
        }
        const worldsDir = configuredWorldsDir(worldSettings);
        const canonicalRoot = canonicalTaskWorldPath(found.root);
        const configuredRoot = NodePath.join(NodePath.resolve(worldsDir), found.manifest.slug);
        if (
          !isConfinedTaskWorldRoot(canonicalRoot, [worldsDir]) ||
          NodePath.basename(canonicalRoot) !== found.manifest.slug
        ) {
          return yield* fail(
            "Only Task Worlds stored under this host's configured worlds directory can move as capsules.",
          );
        }
        return {
          kind: "task" as const,
          id: found.manifest.area,
          root: canonicalRoot,
          altRoot:
            found.root !== canonicalRoot
              ? found.root
              : configuredRoot !== canonicalRoot
                ? configuredRoot
                : undefined,
          slug: found.manifest.slug,
          settings: worldSettings,
        };
      }
    }
    return yield* fail(
      "Only threads in a world move as capsules. A repository thread moves by handoff: t3_thread_handoff, or Continue on another machine in its menu.",
    );
  });

  /** All live, un-moved threads attached to a Task World root (lead + workers/forks). */
  const attachedTaskWorldThreads = Effect.fn("ThreadMoves.attachedTaskWorldThreads")(function* (
    taskWorldRoot: string,
    primaryThreadId?: ThreadId,
  ) {
    const snapshot = yield* threads
      .getShellSnapshot()
      .pipe(
        Effect.mapError((cause) => fail(`Could not list threads in Task World: ${String(cause)}`)),
      );
    const attached = [...snapshot.threads, ...snapshot.archivedThreads].filter(
      (shell) => shell.move?.state !== "moved" && pathInsideRoot(shell.worktreePath, taskWorldRoot),
    );
    const ids: Array<ThreadId> = primaryThreadId === undefined ? [] : [primaryThreadId];
    for (const shell of attached) {
      if (!ids.includes(shell.id)) ids.push(shell.id);
    }
    return { ids, shells: attached };
  });

  /** The threads' turns that no worker has started on, which a move takes along. */
  const waitingTurnsOf = (threadIds: ReadonlyArray<ThreadId>) =>
    outbox.waitingTurnStarts.pipe(
      Effect.map((starts) =>
        starts.filter((start) => start.untried && threadIds.includes(start.threadId)),
      ),
      Effect.mapError((cause) => fail(`Could not read the waiting turns: ${String(cause)}`)),
    );

  /** Whether the thread's terminal runs a program; one that can't be read counts as busy. */
  const terminalBusy = (threadId: ThreadId) =>
    terminals.hasActiveSubprocess({ threadId }).pipe(Effect.orElseSucceed(() => true));

  const blocker = Effect.fn("ThreadMoves.blocker")(
    function* (
      threadId: ThreadId,
      options: {
        readonly ownMoveId?: string | undefined;
        readonly coMovingThreadIds?: ReadonlySet<string> | undefined;
      } = {},
    ) {
      // Read before the runs: a start claimed in between then shows as running.
      const waiting = yield* waitingTurnsOf([threadId]);
      const current = yield* records(threadId);
      return (
        transferBlocker(current) ??
        moveBlocker(current, options.ownMoveId, options.coMovingThreadIds, waiting)
      );
    },
    Effect.orElseSucceed(() => "the thread could not be read"),
  );

  const groupBlocker = Effect.fn("ThreadMoves.groupBlocker")(function* (
    threadIds: ReadonlyArray<ThreadId>,
    options: { readonly ownMoveId?: string } = {},
  ) {
    const coMovingThreadIds = threadIds.length > 1 ? new Set<string>(threadIds) : undefined;
    for (const tid of threadIds) {
      const reason = yield* blocker(tid, { ...options, coMovingThreadIds });
      if (reason !== undefined) {
        return tid === threadIds[0] ? reason : `collaborating thread ${tid}: ${reason}`;
      }
    }
    return undefined;
  });

  const configuredTaskWorldsRoots = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(Effect.option);
    const roots = new Set<string>([configuredWorldsDir(undefined)]);
    if (Option.isSome(settings)) {
      for (const worldSettings of Object.values(settings.value.worlds)) {
        roots.add(configuredWorldsDir(worldSettings));
      }
    }
    return [...roots];
  });

  /** Removes a Task World directory on teardown/cleanup, failing closed outside configured roots. */
  const removeTaskWorldRoot = Effect.fn("ThreadMoves.removeTaskWorldRoot")(function* (
    root: string,
  ) {
    const roots = yield* configuredTaskWorldsRoots;
    if (!isConfinedTaskWorldRoot(root, roots)) {
      return yield* fail(`Refusing to remove directory outside configured worlds roots: ${root}`);
    }
    const canonical = canonicalTaskWorldPath(root);
    if (!NodeFS.existsSync(canonical)) return;
    if (readTaskWorldManifest(canonical) !== undefined) {
      yield* removeTaskWorld(canonical, true).pipe(
        Effect.provide(processContext),
        Effect.mapError((error) => fail(error.message)),
      );
      return;
    }
    yield* removeDir(canonical);
  });

  const post = Effect.fn("ThreadMoves.post")(function* <A, I>(
    to: EnvironmentId,
    path: string,
    body: unknown,
    schema: Schema.Codec<A, I>,
  ) {
    const link = yield* links.resolve(to).pipe(Effect.mapError((error) => fail(error.message)));
    const request = yield* HttpClientRequest.post(`${link.url}${path}`).pipe(
      HttpClientRequest.setHeaders({ authorization: `Bearer ${link.token}` }),
      HttpClientRequest.bodyJson(body),
      Effect.mapError(() => fail("Could not encode the request.")),
    );
    const response = yield* httpClient.execute(request).pipe(
      Effect.timeout(CALL_TIMEOUT),
      Effect.mapError(() => fail(`${link.link.label} did not answer.`)),
    );
    if (response.status !== 200) {
      return yield* fail(`${link.link.label} answered HTTP ${response.status}.`);
    }
    const json = yield* response.json.pipe(
      Effect.timeout(CALL_TIMEOUT),
      Effect.mapError(() => fail(`${link.link.label} did not finish answering.`)),
    );
    return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
      Effect.mapError(() => fail(`${link.link.label} answered in an unexpected shape.`)),
    );
  });

  const upload = Effect.fn("ThreadMoves.upload")(function* (
    to: EnvironmentId,
    moveId: string,
    file: string,
  ) {
    const link = yield* links.resolve(to).pipe(Effect.mapError((error) => fail(error.message)));
    const bytes = NodeFS.statSync(file).size;
    const body = Stream.fromAsyncIterable(
      NodeFS.createReadStream(file) as AsyncIterable<Uint8Array>,
      (cause) => fail(`Could not read the capsule: ${String(cause)}`),
    );
    const request = HttpClientRequest.post(
      `${link.url}${CAPSULE_UPLOAD_PATH}?moveId=${encodeURIComponent(moveId)}`,
    ).pipe(
      HttpClientRequest.setHeaders({ authorization: `Bearer ${link.token}` }),
      HttpClientRequest.bodyStream(body, {
        contentType: "application/x-tar",
        contentLength: bytes,
      }),
    );
    const response = yield* httpClient.execute(request).pipe(
      Effect.timeout(UPLOAD_TIMEOUT),
      Effect.mapError(() => fail(`${link.link.label} did not take the capsule.`)),
    );
    if (response.status !== 200) {
      const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      return yield* fail(`${link.link.label} refused the capsule: ${text || response.status}`);
    }
  });

  const run = (operation: string, command: string, args: ReadonlyArray<string>) =>
    runWorkspaceCommandOrFail({ operation, command, args, timeout: "30 minutes" }).pipe(
      Effect.provide(processContext),
      Effect.mapError((error) => fail(error.message)),
    );

  const sha256File = (file: string) =>
    Effect.tryPromise({
      try: async () => {
        const hash = NodeCrypto.createHash("sha256");
        for await (const chunk of NodeFS.createReadStream(file)) hash.update(chunk as Buffer);
        return hash.digest("hex");
      },
      catch: (cause) => fail(`Could not read the capsule: ${String(cause)}`),
    });

  /** What agent-exec found running in the thread before it stopped it. */
  const readResidue = (dir: string) =>
    Effect.try({
      try: () => NodeFS.readFileSync(NodePath.join(dir, "residue.json"), "utf8"),
      catch: () => fail("The capsule has no residue."),
    }).pipe(
      Effect.flatMap(decodeResidue),
      Effect.orElseSucceed((): ReadonlyArray<CapsuleResidue> => []),
    );

  const makeDir = (path: string) =>
    Effect.try({
      try: () => NodeFS.mkdirSync(path, { recursive: true }),
      catch: (cause) => fail(`Could not make the capsule's folder: ${String(cause)}`),
    });

  const removeDir = (path: string) =>
    Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true }));

  const removeIncoming = (moveId: string) =>
    removeDir(incomingDir(moveId)).pipe(
      Effect.andThen(
        Effect.sync(() => NodeFS.rmSync(`${incomingDir(moveId)}.tar`, { force: true })),
      ),
    );

  const attachmentNames = (threadId: string, dir: string) => {
    const segment = toSafeThreadAttachmentSegment(threadId);
    if (segment === null || !NodeFS.existsSync(dir)) return [];
    return NodeFS.readdirSync(dir).filter((name) => name.startsWith(`${segment}-`));
  };

  const copyAttachments = (threadId: string, from: string, to: string) =>
    Effect.sync(() => {
      const names = attachmentNames(threadId, from);
      if (names.length > 0) NodeFS.mkdirSync(to, { recursive: true });
      for (const name of names) {
        NodeFS.copyFileSync(NodePath.join(from, name), NodePath.join(to, name));
      }
    });

  /** Attachments of messages queued after the capsule was packed travel with the activation. */
  const lateAttachments = (row: MoveRow) =>
    Effect.sync(() => {
      const outAttachmentsDir = NodePath.join(outgoingDir(row.move_id), "attachments");
      const files: Array<CapsuleAttachment> = [];
      for (const tid of rowThreadIds(row)) {
        const packed = new Set(attachmentNames(tid, outAttachmentsDir));
        for (const name of attachmentNames(tid, config.attachmentsDir)) {
          if (packed.has(name)) continue;
          files.push({
            name,
            data: NodeFS.readFileSync(NodePath.join(config.attachmentsDir, name)).toString(
              "base64",
            ),
          });
        }
      }
      return files;
    });

  const writeAttachments = (
    threadIds: ReadonlyArray<string>,
    files: ReadonlyArray<CapsuleAttachment>,
  ) =>
    Effect.sync(() => {
      const segments = threadIds
        .map((id) => toSafeThreadAttachmentSegment(id))
        .filter((segment): segment is string => segment !== null);
      // The peer names them: only plain file names of these threads' attachments land here.
      const safe = files.filter(
        (file) =>
          NodePath.basename(file.name) === file.name &&
          segments.some((segment) => file.name.startsWith(`${segment}-`)),
      );
      if (safe.length > 0) NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
      for (const file of safe) {
        NodeFS.writeFileSync(
          NodePath.join(config.attachmentsDir, file.name),
          Buffer.from(file.data, "base64"),
        );
      }
    });

  /** Ends the thread's provider sessions and terminals; fails when a turn started meanwhile. */
  const stopThread = Effect.fn("ThreadMoves.stopThread")(function* (threadId: ThreadId) {
    const current = yield* records(threadId);
    const throughRunOrdinal = Math.max(0, ...current.runs.map((candidate) => candidate.ordinal));
    for (const session of current.providerSessions) {
      if (!(yield* sessions.isLive(session.id))) continue;
      const others = yield* sessions.otherWorkingThreads({
        providerSessionId: session.id,
        threadId,
      });
      if (others.length > 0) {
        yield* sessions
          .detach({ providerSessionId: session.id, threadId, detail: "The thread moves away." })
          .pipe(Effect.mapError((error) => fail(error.message)));
        continue;
      }
      const released = yield* sessions
        .releaseUnlessBusy({
          providerSessionId: session.id,
          ownProviderThreadIds: [],
          throughRunOrdinal,
          // The agent can finish background work after the gate looked.
          keepIf: waitingTurnsOf([threadId]).pipe(
            Effect.map((starts) => starts.some((start) => start.holdsWake)),
            Effect.orElseSucceed(() => true),
          ),
          reason: "manual_shutdown",
          detail: "The thread moves away.",
        })
        .pipe(Effect.mapError((error) => fail(error.message)));
      if (!released) return yield* fail("The agent got new work while the thread was stopping.");
    }
    const busyTerminal = yield* terminals
      .hasActiveSubprocess({ threadId })
      .pipe(Effect.orElseSucceed(() => false));
    yield* terminals.close({ threadId, deleteHistory: false }).pipe(Effect.ignore);
    return busyTerminal ? 1 : 0;
  });

  /**
   * Gives up the move once the turn it takes along was admitted here, so moving never makes a turn
   * wait longer than staying would, or once the user stopped that turn.
   */
  const checkStays = Effect.fn("ThreadMoves.checkStays")(function* (row: MoveRow) {
    const waiting = yield* waitingTurnsOf(rowThreadIds(row));
    const admitted = new Set(yield* local.admittedStarts);
    if (waiting.some((start) => admitted.has(start.runId))) {
      yield* updateDetail(row.move_id, "source", { stays: "room" });
      return yield* fail(`Room for the waiting turn opened on ${environmentLabel} first.`);
    }
    const latest = yield* readRow(row.move_id, "source");
    const taken =
      latest === undefined ? [] : (decodeDetail(latest.detail_json).waitingRunIds ?? []);
    if (taken.every((runId) => waiting.some((start) => start.runId === runId))) return;
    yield* updateDetail(row.move_id, "source", { stays: "stopped" });
    return yield* fail("The waiting turn was stopped.");
  });

  const step = Effect.fn("ThreadMoves.step")(function* (
    row: MoveRow,
    stepName: ThreadMoveStep,
    detail: Partial<ThreadMove> = {},
  ) {
    yield* setRowState(row.move_id, "source", stepName);
    const reason = decodeDetail(row.detail_json).reason;
    const at = yield* now;
    const movePayload: ThreadMove = {
      state: "moving",
      moveId: row.move_id,
      environmentId: row.peer_environment_id as EnvironmentId,
      label: row.peer_label,
      step: stepName,
      ...(reason === undefined ? {} : { reason }),
      at,
      ...detail,
    };
    for (const tid of rowThreadIds(row)) {
      yield* setMove(tid, movePayload);
    }
  });

  /**
   * Undoes a move that never flipped: the thread(s) stay here and run again. A restart replays it
   * from `aborting`; once the thread(s) are free here, only the target's copy is left to discard.
   */
  const abortSource = Effect.fn("ThreadMoves.abortSource")(function* (row: MoveRow, error: string) {
    const { stays } = decodeDetail(row.detail_json);
    yield* Effect.logWarning("A thread move was undone", { moveId: row.move_id, error });
    yield* setRowState(row.move_id, "source", "aborting", error);
    if (!isTaskRow(row)) {
      // Clearing a hold that never came is a no-op, so a failure here is worth another try.
      yield* releaseThreadCapsule(row.root).pipe(
        Effect.provide(processContext),
        Effect.mapError((cause) =>
          fail(`Could not let the thread run here again: ${cause.message}`),
        ),
      );
    }
    yield* removeDir(outgoingDir(row.move_id));
    yield* Effect.sync(() => NodeFS.rmSync(`${outgoingDir(row.move_id)}.tar`, { force: true }));
    const at = yield* now;
    for (const tid of rowThreadIds(row)) {
      yield* recordMove(
        tid,
        stays !== undefined
          ? null
          : {
              state: "failed",
              moveId: row.move_id,
              environmentId: row.peer_environment_id as EnvironmentId,
              label: row.peer_label,
              error,
              at,
            },
      );
      yield* resumeQueue(tid);
    }
    // The turns it held may start here again.
    yield* outbox.notifyAvailable(["turns"], rowThreadIds(row).length);
    yield* setRowState(row.move_id, "source", "discarding", error);
    yield* discardOnTarget(row);
  });

  // A failed undo leaves the row `aborting`, which the reconcile loop replays.
  const undoMove = (row: MoveRow, error: string) =>
    abortSource(row, error).pipe(
      Effect.catch((failure) =>
        Effect.logWarning("A thread move is not undone yet", {
          moveId: row.move_id,
          reason: failure.message,
        }),
      ),
    );

  const discardOnTarget = (row: MoveRow) =>
    post(
      row.peer_environment_id as EnvironmentId,
      CAPSULE_DISCARD_PATH,
      { moveId: row.move_id },
      CapsuleStepResultSchema,
    ).pipe(
      Effect.flatMap((result) =>
        result.state === "done" ? setRowState(row.move_id, "source", "aborted") : Effect.void,
      ),
      Effect.catch((error) =>
        Effect.logDebug("The target hasn't discarded the capsule yet", {
          moveId: row.move_id,
          reason: error.message,
        }),
      ),
    );

  /** Offer, stop, pack, copy and unpack, then the flip. Everything before the flip undoes. */
  const runSource = Effect.fn("ThreadMoves.runSource")(function* (row: MoveRow) {
    const threadId = row.thread_id as ThreadId;
    const threadIds = rowThreadIds(row);
    const world = yield* worldOf((yield* records(threadId)).thread.worktreePath);
    const { reason, trigger } = decodeDetail(row.detail_json);
    const waiting = (yield* waitingTurnsOf(threadIds)).map((start) => start.runId);
    yield* updateDetail(row.move_id, "source", {
      waitingRunIds: [...(decodeDetail(row.detail_json).waitingRunIds ?? []), ...waiting],
    });
    const offer = yield* post(
      row.peer_environment_id as EnvironmentId,
      CAPSULE_OFFER_PATH,
      {
        moveId: row.move_id,
        threadId,
        ...(world.kind === "task"
          ? {
              kind: "task" as const,
              slug: world.slug,
              threadIds,
              ...(world.altRoot === undefined ? {} : { sourceAltRoot: world.altRoot }),
            }
          : { kind: "worldfs" as const, carried: yield* carriedBranches(world.root) }),
        world: world.id,
        root: world.root,
        worldPath: world.settings.path,
        source: { environmentId, label: environmentLabel },
        ...(reason === undefined ? {} : { reason }),
        // An older target drops `needsRoom`, but refuses a trigger it doesn't know.
        ...(trigger === undefined ? {} : { trigger }),
        ...(trigger === "waiting" ? { needsRoom: true } : {}),
      } satisfies CapsuleOfferRequest,
      CapsuleOfferResult,
    );
    if (offer.full === true) yield* updateDetail(row.move_id, "source", { stays: "full" });
    if (!offer.accepted)
      return yield* fail(offer.reason ?? `${row.peer_label} refused the thread.`);

    const continuation = decodeDetail(row.detail_json).continuation;
    if (continuation !== undefined) {
      // Queued while the thread moves, so it travels in the rows and starts the next turn there.
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(yield* randomUuidV4),
          threadId,
          messageId: MessageId.make(yield* randomUuidV4),
          text: continuation,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.mapError((cause) => fail(`Could not queue the continuation: ${String(cause)}`)),
        );
    }
    yield* step(row, "stop");
    if (world.kind === "task") {
      // Re-verify no new collaborating thread joined the Task World after prepareMove.
      const currentAttached = yield* attachedTaskWorldThreads(world.root, threadId);
      const planned = new Set<string>(threadIds);
      if (currentAttached.ids.some((id) => !planned.has(id))) {
        return yield* fail(
          "A new thread joined this Task World while the move was starting; retry once it settles.",
        );
      }
    }
    const blocked = yield* groupBlocker(threadIds, { ownMoveId: row.move_id });
    if (blocked !== undefined) return yield* fail(`The thread can't move now: ${blocked}.`);
    yield* checkStays(row);
    if (world.kind === "worldfs") {
      // A worldfs that can't hold refuses here, before the session and terminals stop.
      yield* holdThreadCapsule(world.root).pipe(
        Effect.provide(processContext),
        Effect.mapError((error) => fail(error.message)),
      );
    }
    if (isAutomatic(row)) {
      for (const tid of threadIds) {
        const busy = yield* terminals
          .hasActiveSubprocess({ threadId: tid })
          .pipe(Effect.orElseSucceed(() => true));
        if (busy) return yield* fail("A program started in the thread's terminal.");
      }
    }
    let closedTerminals = 0;
    for (const tid of threadIds) {
      closedTerminals += yield* stopThread(tid);
    }

    yield* Effect.raceFirst(
      deliver(row, world, closedTerminals),
      checkStays(row).pipe(
        Effect.repeat(Schedule.spaced(STAY_CHECK_INTERVAL)),
        Effect.andThen(Effect.never),
      ),
    );
    if (world.kind === "task") {
      // Re-verify no new collaborating thread attached while packing, copying, or unpacking.
      const currentAttached = yield* attachedTaskWorldThreads(world.root, threadId);
      const planned = new Set<string>(threadIds);
      if (currentAttached.ids.some((id) => !planned.has(id))) {
        return yield* fail(
          "A new thread joined this Task World while the move was in progress; retry once it settles.",
        );
      }
    }
    yield* checkStays(row);
    yield* flip(row);
  });

  /** Packs the stopped world, copies it over and waits until the target has unpacked it. */
  const deliver = Effect.fn("ThreadMoves.deliver")(function* (
    row: MoveRow,
    world: Effect.Success<ReturnType<typeof worldOf>>,
    closedTerminals: number,
  ) {
    const threadIds = rowThreadIds(row);
    yield* step(row, "pack");
    const dir = outgoingDir(row.move_id);
    yield* removeDir(dir);
    yield* makeDir(dir);
    let residue: ReadonlyArray<unknown> = [];
    if (world.kind === "task") {
      yield* packTaskWorld({ worldDir: world.root, outDir: dir }).pipe(
        Effect.provide(processContext),
        Effect.mapError((error) => fail(error.message)),
      );
    } else {
      const exported = yield* exportThreadCapsule(world.root, dir).pipe(
        Effect.provide(processContext),
        Effect.mapError((error) => fail(error.message)),
      );
      residue = exported.residue;
    }
    yield* updateDetail(row.move_id, "source", { residue, closedTerminals });
    for (const tid of threadIds) {
      yield* copyAttachments(tid, config.attachmentsDir, NodePath.join(dir, "attachments"));
    }
    const tar = `${dir}.tar`;
    yield* run("ThreadMoves.pack", "tar", ["-C", dir, "-cf", tar, "."]);
    const bytes = NodeFS.statSync(tar).size;
    const sha256 = yield* sha256File(tar);
    yield* updateDetail(row.move_id, "source", { bytes });

    yield* step(row, "copy", { bytes });
    yield* upload(row.peer_environment_id as EnvironmentId, row.move_id, tar);

    yield* step(row, "unpack", { bytes });
    const deadline = (yield* Clock.currentTimeMillis) + UNPACK_DEADLINE_MS;
    for (;;) {
      const result = yield* post(
        row.peer_environment_id as EnvironmentId,
        CAPSULE_UNPACK_PATH,
        { moveId: row.move_id, sha256, bytes },
        CapsuleStepResultSchema,
      );
      if (result.state === "ready") break;
      if (result.state === "failed") return yield* fail(result.error ?? "Unpacking failed there.");
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* fail(`${row.peer_label} took too long to unpack.`);
      }
      yield* Effect.sleep(UNPACK_POLL);
    }
  });

  /**
   * Commits the durable `flipping` point of no return first so a crash midway through recording
   * `moved` across collaborating threads always finishes flipping instead of undoing a partial flip.
   */
  const flip = Effect.fn("ThreadMoves.flip")(function* (row: MoveRow) {
    yield* setRowState(row.move_id, "source", "flipping");
    const reason = decodeDetail(row.detail_json).reason;
    const at = yield* now;
    const movedPayload: ThreadMove = {
      state: "moved",
      moveId: row.move_id,
      environmentId: row.peer_environment_id as EnvironmentId,
      label: row.peer_label,
      ...(reason === undefined ? {} : { reason }),
      at,
    };
    for (const tid of rowThreadIds(row)) {
      yield* recordMove(tid, movedPayload);
    }
    yield* setRowState(row.move_id, "source", "flipped");
    yield* activateOnTarget(row);
  });

  /** The rows travel after the flip, when moved threads take no message and start no run. */
  const activateOnTarget = Effect.fn("ThreadMoves.activateOnTarget")(function* (row: MoveRow) {
    const threadIds = rowThreadIds(row);
    const exportedRecords = yield* Effect.forEach(threadIds, (tid) =>
      exportThreadRecord(tid).pipe(
        Effect.provide(sqlContext),
        Effect.mapError((error) => fail(error.message)),
      ),
    );
    const latestRow = yield* readRow(row.move_id, "source");
    const closedTerminals = latestRow?.detail_json
      ? (decodeDetail(latestRow.detail_json).closedTerminals ?? 0)
      : 0;
    const result = yield* post(
      row.peer_environment_id as EnvironmentId,
      CAPSULE_ACTIVATE_PATH,
      {
        moveId: row.move_id,
        record: exportedRecords[0]!,
        ...(exportedRecords.length > 1 ? { records: exportedRecords } : {}),
        closedTerminals,
        marksMoveHolds: true,
        attachments: yield* lateAttachments(row),
      },
      CapsuleStepResultSchema,
    );
    if (result.state === "failed") {
      // The flip stands; the target keeps getting asked until it takes the thread.
      return yield* fail(result.error ?? `${row.peer_label} could not take the thread yet.`);
    }
    if (result.state !== "done") return;
    yield* setRowState(row.move_id, "source", "activated");
    yield* cleanUpSource(row);
  });

  const cleanUpSource = Effect.fn("ThreadMoves.cleanUpSource")(function* (row: MoveRow) {
    if (isTaskRow(row)) {
      const canonicalRoot = canonicalTaskWorldPath(row.root);
      yield* withWorkspaceRemovalReservation(
        fs,
        pathService,
        canonicalRoot,
        withWorkspaceLease(
          canonicalRoot,
          Effect.gen(function* () {
            const remaining = yield* attachedTaskWorldThreads(canonicalRoot);
            if (remaining.ids.length > 0) {
              yield* Effect.logWarning(
                "Skipping moved Task World directory removal because new threads attached on source",
                { root: row.root, threadIds: remaining.ids },
              );
              return;
            }
            yield* removeTaskWorldRoot(row.root);
          }),
        ),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("The moved Task World stays here for now", {
            root: row.root,
            reason: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
    } else {
      yield* retireMovedThreadWorld(row.root).pipe(
        Effect.provide(processContext),
        Effect.catch((error) =>
          Effect.logWarning("The moved thread's world stays here for now", {
            root: row.root,
            reason: error.message,
          }),
        ),
      );
    }
    yield* removeDir(outgoingDir(row.move_id));
    yield* Effect.sync(() => NodeFS.rmSync(`${outgoingDir(row.move_id)}.tar`, { force: true }));
    yield* setRowState(row.move_id, "source", "done");
    yield* Effect.logInfo("A thread moved away", {
      threadId: row.thread_id,
      threadCount: rowThreadIds(row).length,
      to: row.peer_label,
    });
  });

  /** Checks a move and records it; `scheduled` waits for the thread's current turn to end. */
  const prepareMove = Effect.fn("ThreadMoves.prepareMove")(function* (
    input: Parameters<ThreadMoves["Service"]["move"]>[0],
    state: "offered" | "scheduled",
  ) {
    if (input.environmentId === environmentId) return yield* fail("The thread already runs here.");
    const current = yield* records(input.threadId);
    const transferBlocked = transferBlocker(current);
    if (transferBlocked !== undefined) {
      return yield* fail(`The thread can't move now: ${transferBlocked}.`);
    }
    const world = yield* worldOf(current.thread.worktreePath);
    if (world.kind === "worldfs") {
      // Before the move is recorded: a daemon that can't hold or pack would leave it moving.
      const cannot = yield* worldfsCannotMove(environmentLabel);
      if (cannot !== undefined) return yield* fail(cannot);
    }
    const claimRow = Effect.gen(function* () {
      if (world.kind === "task" && shelvingRoots.has(world.root)) {
        return yield* fail("This Task World is currently being shelved.");
      }
      const threadIds =
        world.kind === "task"
          ? (yield* attachedTaskWorldThreads(world.root, input.threadId)).ids
          : [input.threadId];
      if (input.expectedThreadIds !== undefined) {
        const expected = new Set<string>(input.expectedThreadIds);
        if (threadIds.some((id) => !expected.has(id))) {
          return yield* fail("A new collaborating thread joined this Task World.");
        }
      }
      if (state === "offered") {
        const blocked = yield* groupBlocker(threadIds);
        if (blocked !== undefined) return yield* fail(`The thread can't move now: ${blocked}.`);
      }
      const link = Option.getOrUndefined(
        yield* links.get(input.environmentId).pipe(Effect.mapError((error) => fail(error.message))),
      );
      if (link === undefined) return yield* fail("This host has no link to that environment.");
      if (link.access !== "full-access") {
        return yield* fail(`The link to ${link.label} needs full access to move a thread there.`);
      }
      const row: MoveRow = {
        move_id: yield* randomUuidV4,
        role: "source",
        thread_id: input.threadId,
        peer_environment_id: input.environmentId,
        peer_label: link.label,
        root: world.root,
        world: world.id,
        state,
        detail_json: encodeDetail({
          reason: input.reason,
          trigger: input.trigger,
          kind: world.kind,
          ...(world.kind === "task"
            ? {
                slug: world.slug,
                sourceRoot: world.root,
                ...(world.altRoot === undefined ? {} : { sourceAltRoot: world.altRoot }),
                threadIds,
              }
            : {}),
          ...(input.continuation === undefined ? {} : { continuation: input.continuation }),
          ...(input.waitingRunId === undefined ? {} : { waitingRunIds: [input.waitingRunId] }),
        }),
        error: null,
      };
      // Unique indexes enforce one unfinished move per thread and per canonical world root.
      const claimed = yield* insertRow(row).pipe(
        Effect.as(true),
        Effect.catchDefect(() => Effect.succeed(false)),
      );
      if (!claimed) {
        const [pending] = yield* sql<{ readonly move_id: string }>`
          SELECT move_id FROM capsule_moves
          WHERE (thread_id = ${input.threadId} OR root = ${world.root}) AND role = 'source'
            AND state NOT IN ('done', 'aborted', 'discarding')
          LIMIT 1
        `.pipe(Effect.orDie);
        if (pending === undefined) return yield* Effect.die("Could not record the move.");
        return yield* fail(
          world.kind === "task"
            ? "This Task World is already moving."
            : "The thread is already moving.",
        );
      }
      return row;
    });
    // Serialize Task World source claims with `shelve` on the same canonical root lease.
    return world.kind === "task"
      ? yield* withWorkspaceLease(world.root, claimRow)
      : yield* claimRow;
  });

  /**
   * Runs a recorded move to its flip, or undoes it. A move that can't start goes back to
   * `onRefusal`: a scheduled one waits for the next reconcile, one asked for now is refused.
   */
  const startSource = Effect.fn("ThreadMoves.startSource")(function* (
    row: MoveRow,
    onRefusal: "scheduled" | "aborted",
  ) {
    running.add(row.move_id);
    yield* setRowState(row.move_id, "source", "offered");
    const reason = decodeDetail(row.detail_json).reason;
    const at = yield* now;
    const movingPayload: ThreadMove = {
      state: "moving",
      moveId: row.move_id,
      environmentId: row.peer_environment_id as EnvironmentId,
      label: row.peer_label,
      step: "stop",
      ...(reason === undefined ? {} : { reason }),
      at,
    };
    // `moving` is what holds new messages here, so a move that can't record it on every thread
    // doesn't start and clears any partial locks it just recorded.
    const lockedThreads: Array<ThreadId> = [];
    const unlessQueueHeld = isAutomatic(row);
    yield* Effect.forEach(rowThreadIds(row), (tid) =>
      recordMove(tid, movingPayload, { unlessQueueHeld }).pipe(
        Effect.tap(() => Effect.sync(() => lockedThreads.push(tid))),
      ),
    ).pipe(
      Effect.tapError((error) =>
        Effect.forEach(lockedThreads, (tid) =>
          recordMove(tid, null).pipe(Effect.andThen(resumeQueue(tid)), Effect.ignore),
        ).pipe(
          Effect.andThen(
            setRowState(
              row.move_id,
              "source",
              onRefusal,
              onRefusal === "aborted" ? error.message : undefined,
            ),
          ),
          Effect.andThen(Effect.sync(() => running.delete(row.move_id))),
        ),
      ),
    );
    const settleFailure = (error: string) =>
      readRow(row.move_id, "source").pipe(
        Effect.flatMap((latest) =>
          latest === undefined ||
          latest.state === "flipping" ||
          latest.state === "flipped" ||
          latest.state === "activated"
            ? Effect.logWarning("A moved thread waits for its new host", {
                moveId: row.move_id,
                reason: error,
              })
            : undoMove(latest, error),
        ),
      );
    yield* runSource(row).pipe(
      Effect.catch((error) => settleFailure(error.message)),
      Effect.catchCause((cause) =>
        settleFailure("The move stopped unexpectedly.").pipe(
          Effect.andThen(Effect.logError("A thread move failed", { moveId: row.move_id, cause })),
        ),
      ),
      Effect.ensuring(Effect.sync(() => running.delete(row.move_id))),
      Effect.forkIn(layerScope),
    );
  });

  const move: ThreadMoves["Service"]["move"] = Effect.fn("ThreadMoves.move")(function* (input) {
    const row = yield* prepareMove(input, "offered");
    yield* startSource(row, "aborted");
    return { moveId: row.move_id };
  });

  const scheduleMove: ThreadMoves["Service"]["scheduleMove"] = Effect.fn(
    "ThreadMoves.scheduleMove",
  )(function* (input) {
    const row = yield* prepareMove(input, "scheduled");
    return { moveId: row.move_id };
  });

  /** The thread's world, or why it has none that moves, and what holds the move back now. */
  const gateOf = Effect.fn("ThreadMoves.gateOf")(function* (threadId: ThreadId) {
    const current = yield* records(threadId);
    const world = yield* worldOf(current.thread.worktreePath).pipe(Effect.result);
    if (world._tag === "Failure") return { world, blocked: world.failure.message };
    const gate =
      world.success.kind === "task"
        ? yield* groupBlocker((yield* attachedTaskWorldThreads(world.success.root, threadId)).ids)
        : yield* blocker(threadId);
    return {
      world,
      blocked: gate === undefined ? null : `The thread can't move now: ${gate}.`,
    };
  });

  const targets: ThreadMoves["Service"]["targets"] = Effect.fn("ThreadMoves.targets")(
    function* (threadId, forWaitingTurn) {
      const { world, blocked } = yield* gateOf(threadId);
      const stored = yield* links.stored.pipe(Effect.orElseSucceed(() => []));
      const candidates = yield* Effect.forEach(
        stored.filter((link) => link.access === "full-access"),
        (link) =>
          Effect.gen(function* () {
            const report = yield* post(
              link.environmentId,
              "/mcp/placement/report",
              world._tag === "Success" ? { match: { kind: "world", world: world.success.id } } : {},
              Schema.Struct({
                label: Schema.String,
                capsules: Schema.optional(Schema.Boolean),
                updating: Schema.optional(Schema.Boolean),
                keepsRoomForArrivals: Schema.optional(Schema.Boolean),
                worlds: Schema.Array(Schema.String),
                platform: Schema.String,
              }),
            ).pipe(Effect.option);
            if (Option.isNone(report)) {
              return {
                environmentId: link.environmentId,
                label: link.label,
                admissible: false,
                note: "doesn't answer",
              };
            }
            const value = report.value;
            const note = moveTargetNote(
              value,
              world._tag === "Success" ? world.success : undefined,
              forWaitingTurn,
            );
            return {
              environmentId: link.environmentId,
              label: value.label,
              admissible: note === null,
              note,
            };
          }),
        { concurrency: "unbounded" },
      );
      return { blocked, targets: candidates };
    },
  );

  const offer: ThreadMoves["Service"]["offer"] = Effect.fn("ThreadMoves.offer")(function* (input) {
    const refuse = (reason: string) => ({ accepted: false, reason });
    const needsRoom = input.needsRoom === true || input.trigger === "waiting";
    const settings = yield* settingsService.getSettings.pipe(Effect.option);
    if (Option.isNone(settings)) return refuse("this host's settings can't be read");
    const world = settings.value.worlds[input.world as WorldId];
    if (world === undefined) return refuse(`${environmentLabel} doesn't serve that world`);
    const isTask = input.kind === "task";
    let targetRoot = input.root;
    if (isTask) {
      if (input.slug === undefined || !isValidTaskWorldSlug(input.slug)) {
        return refuse("invalid Task World slug");
      }
      targetRoot = canonicalTaskWorldPath(NodePath.join(configuredWorldsDir(world), input.slug));
      if (taskWorldHeld(config.baseDir, targetRoot) !== undefined) {
        return refuse(`${environmentLabel} already has a Task World named ${input.slug}`);
      }
      const [conflicting] = yield* sql<{ readonly move_id: string }>`
        SELECT move_id FROM capsule_moves
        WHERE root = ${targetRoot} AND role = 'target' AND move_id != ${input.moveId}
          AND state NOT IN ('active', 'discarded', 'failed')
        LIMIT 1
      `.pipe(Effect.orDie);
      if (conflicting !== undefined) {
        return refuse(`${environmentLabel} is already receiving a Task World named ${input.slug}`);
      }
    } else {
      if (world.path !== input.worldPath) {
        return refuse(
          `${environmentLabel} shows that world at ${world.path}, not ${input.worldPath}`,
        );
      }
      const here = threadWorldOf(config.baseDir, settings.value.worlds, input.root);
      if (here === undefined || here.root !== input.root) {
        return refuse(`${environmentLabel} keeps its thread worlds at another path`);
      }
      if (NodeFS.existsSync(input.root) && NodeFS.readdirSync(input.root).length > 0) {
        return refuse(`${environmentLabel} already has a thread world at that path`);
      }
    }
    const report = yield* local.report();
    if (report.updating === true) return refuse(`${environmentLabel} is updating`);
    if (!isTask) {
      // Before the source stops anything: a daemon that can't import fails only after the copy.
      const cannot = yield* worldfsCannotMove(environmentLabel);
      if (cannot !== undefined) return refuse(cannot);
      if (input.carried !== undefined) {
        const clash = yield* branchClashRefusal({
          world: input.world,
          carried: input.carried,
          label: environmentLabel,
        });
        if (clash !== undefined) return refuse(clash);
      }
    }
    const project = yield* projects
      .getByWorkspaceRoot(worldProjectRoot(config.baseDir, input.world as WorldId))
      .pipe(
        Effect.flatMap((found) =>
          Option.isSome(found)
            ? Effect.succeedSome(found.value.id)
            : projects.listShells().pipe(
                Effect.map((all) => {
                  const match = all.find((p) => p.world === input.world);
                  return match === undefined ? Option.none<ProjectId>() : Option.some(match.id);
                }),
              ),
        ),
        Effect.orElseSucceed(() => Option.none<ProjectId>()),
      );
    if (Option.isNone(project))
      return refuse(`${environmentLabel} has no project for that world yet`);
    const existing = yield* readRow(input.moveId, "target");
    if (existing === undefined) {
      const offeredThreads =
        input.threadIds !== undefined && input.threadIds.length > 0
          ? [...new Set([input.threadId, ...input.threadIds])]
          : [input.threadId];
      let claimed = false;
      const claim = insertRow({
        move_id: input.moveId,
        role: "target",
        thread_id: input.threadId,
        peer_environment_id: input.source.environmentId,
        peer_label: input.source.label,
        root: targetRoot,
        world: input.world,
        state: "offered",
        detail_json: encodeDetail({
          projectId: project.value,
          kind: isTask ? "task" : "worldfs",
          ...(isTask
            ? {
                slug: input.slug,
                sourceRoot: input.root,
                ...(input.sourceAltRoot === undefined
                  ? {}
                  : { sourceAltRoot: input.sourceAltRoot }),
                threadIds: offeredThreads,
              }
            : {}),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(needsRoom
            ? { trigger: "waiting" as const }
            : input.trigger === undefined
              ? {}
              : { trigger: input.trigger }),
        }),
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            claimed = true;
          }),
        ),
        Effect.catchDefect(() => Effect.void),
      );
      const full = needsRoom
        ? yield* local.admitArrival(project.value, claim)
        : yield* Effect.as(claim, null);
      if (full !== null) return { ...refuse(`${environmentLabel} ${full}`), full: true };
      if (!claimed) {
        const replayed = yield* readRow(input.moveId, "target");
        if (replayed === undefined) {
          return refuse(
            isTask
              ? `${environmentLabel} is already receiving a Task World named ${input.slug}`
              : `${environmentLabel} is already receiving a thread world at that path`,
          );
        }
      }
    }
    return { accepted: true };
  });

  const receive: ThreadMoves["Service"]["receive"] = Effect.fn("ThreadMoves.receive")(
    function* (moveId, body) {
      const row = yield* readRow(moveId, "target");
      if (row === undefined || row.state !== "offered") return yield* fail("No such move here.");
      const file = `${incomingDir(moveId)}.tar`;
      yield* makeDir(NodePath.dirname(file));
      const hash = NodeCrypto.createHash("sha256");
      let bytes = 0;
      const out = NodeFS.createWriteStream(file);
      yield* body.pipe(
        Stream.runForEach((chunk) =>
          Effect.tryPromise({
            try: () =>
              new Promise<void>((resolve, reject) => {
                hash.update(chunk);
                bytes += chunk.byteLength;
                out.write(chunk, (error) => (error ? reject(error) : resolve()));
              }),
            catch: (cause) => fail(`Could not store the capsule: ${String(cause)}`),
          }),
        ),
        Effect.mapError((cause) =>
          isThreadMoveError(cause) ? cause : fail("The capsule upload broke off."),
        ),
        Effect.ensuring(
          Effect.promise(() => new Promise<void>((resolve) => out.end(() => resolve()))),
        ),
      );
      yield* updateDetail(moveId, "target", { bytes });
      yield* setRowState(moveId, "target", "received");
      return { sha256: hash.digest("hex"), bytes };
    },
  );

  const unpack: ThreadMoves["Service"]["unpack"] = Effect.fn("ThreadMoves.unpack")(
    function* (input) {
      const row = yield* readRow(input.moveId, "target");
      if (row === undefined) return { state: "failed", error: "No such move here." };
      if (row.state === "ready") return { state: "ready" };
      if (row.state === "unpacking") return { state: "pending" };
      if (row.state === "failed")
        return { state: "failed", error: row.error ?? "Unpacking failed." };
      if (row.state !== "received")
        return { state: "failed", error: `The move is ${row.state} here.` };
      // Guard synchronously before any SQL yield so concurrent unpack calls cannot race and
      // reconcile never mistakes this live unpack for a cut-off one.
      if (running.has(input.moveId)) return { state: "pending" };
      running.add(input.moveId);
      let handedOff = false;
      return yield* Effect.gen(function* () {
        const claimedAt = yield* now;
        const claimed = yield* sql<{ readonly move_id: string }>`
          UPDATE capsule_moves SET state = 'unpacking', updated_at = ${claimedAt},
            detail_json = json_set(detail_json, '$.steps.unpacking', ${claimedAt})
          WHERE move_id = ${input.moveId} AND role = 'target' AND state = 'received'
          RETURNING move_id
        `.pipe(Effect.orDie);
        if (claimed.length === 0) {
          const fresh = yield* readRow(input.moveId, "target");
          if (fresh?.state === "ready") return { state: "ready" as const };
          if (fresh?.state === "unpacking") return { state: "pending" as const };
          if (fresh?.state === "failed") {
            return { state: "failed" as const, error: fresh.error ?? "Unpacking failed." };
          }
          return {
            state: "failed" as const,
            error: `The move is ${fresh?.state ?? "missing"} here.`,
          };
        }
        const file = `${incomingDir(input.moveId)}.tar`;
        const sha256 = yield* sha256File(file).pipe(Effect.orElseSucceed(() => ""));
        const size = yield* Effect.try({
          try: () => NodeFS.statSync(file).size,
          catch: () => -1,
        }).pipe(Effect.orElseSucceed(() => -1));
        if (sha256 !== input.sha256 || size !== input.bytes) {
          yield* setRowState(input.moveId, "target", "failed", "The capsule arrived damaged.");
          return { state: "failed" as const, error: "The capsule arrived damaged." };
        }
        let published = false;
        yield* Effect.gen(function* () {
          const dir = incomingDir(input.moveId);
          yield* removeDir(dir);
          yield* makeDir(dir);
          yield* run("ThreadMoves.unpack", "tar", ["-C", dir, "-xf", file]);
          if (isTaskRow(row)) {
            const stageDir = taskWorldUnpackStageDir(row.root, input.moveId);
            yield* removeWorkspaceDirectory(stageDir).pipe(Effect.ignore);
            yield* unpackTaskWorld({
              fromDir: dir,
              toDir: stageDir,
              finalDir: row.root,
            }).pipe(
              Effect.provide(processContext),
              Effect.mapError((error) => fail(error.message)),
            );
            yield* Effect.try({
              try: () => markTaskWorldMoveOwner(stageDir, input.moveId),
              catch: (cause) =>
                fail(
                  `Could not mark staged Task World owner: ${cause instanceof Error ? cause.message : String(cause)}`,
                ),
            });
            yield* withWorkspaceRemovalReservation(
              fs,
              pathService,
              row.root,
              withWorkspaceLease(
                row.root,
                Effect.try({
                  try: () => {
                    try {
                      NodeFS.lstatSync(row.root);
                      throw new Error(`Target Task World path already exists: ${row.root}`);
                    } catch (error) {
                      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                        throw error;
                      }
                    }
                    const held = taskWorldHeld(config.baseDir, row.root);
                    if (held !== undefined) {
                      throw new Error(`This host still holds a Task World of that name: ${held}`);
                    }
                    NodeFS.renameSync(stageDir, row.root);
                    published = true;
                  },
                  catch: (cause) => fail(cause instanceof Error ? cause.message : String(cause)),
                }),
              ),
            );
          } else {
            yield* importThreadCapsule(
              row.root,
              dir,
              decodeDetail(row.detail_json).projectId ?? "",
            ).pipe(
              Effect.provide(processContext),
              Effect.mapError((error) => fail(error.message)),
            );
          }
          yield* setRowState(input.moveId, "target", "ready");
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (isTaskRow(row)) {
                yield* removeWorkspaceDirectory(
                  taskWorldUnpackStageDir(row.root, input.moveId),
                ).pipe(Effect.ignore);
                if (published && readTaskWorldMoveOwner(row.root) === input.moveId) {
                  yield* removeTaskWorldRoot(row.root).pipe(Effect.ignore);
                }
              }
              yield* setRowState(input.moveId, "target", "failed", error.message);
              yield* removeDir(incomingDir(input.moveId));
            }),
          ),
          Effect.ensuring(Effect.sync(() => running.delete(input.moveId))),
          Effect.forkIn(layerScope),
        );
        handedOff = true;
        return { state: "pending" as const };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (!handedOff) running.delete(input.moveId);
          }),
        ),
      );
    },
  );

  const activate: ThreadMoves["Service"]["activate"] = Effect.fn("ThreadMoves.activate")(
    function* (input) {
      const row = yield* readRow(input.moveId, "target");
      if (row === undefined) return { state: "failed", error: "No such move here." };
      const expectedThreadIds = rowThreadIds(row);
      if (row.state === "active") {
        // A restart may have cut off the end of the activation that got here.
        for (const tid of expectedThreadIds) {
          yield* resumeQueue(tid, input.marksMoveHolds === true);
        }
        yield* removeIncoming(row.move_id);
        return { state: "done" };
      }
      if (row.state !== "ready")
        return { state: "failed", error: `The move is ${row.state} here.` };
      const incomingRecords =
        input.records !== undefined && input.records.length > 0 ? input.records : [input.record];
      const expectedSet = new Set<string>(expectedThreadIds);
      const seenSet = new Set<string>();
      for (const rec of incomingRecords) {
        if (!expectedSet.has(rec.threadId) || seenSet.has(rec.threadId)) {
          return { state: "failed", error: "The activation records do not match this move." };
        }
        seenSet.add(rec.threadId);
      }
      if (seenSet.size !== expectedSet.size) {
        return {
          state: "failed",
          error: "The activation is missing collaborating thread records.",
        };
      }
      const detail = decodeDetail(row.detail_json);
      const residue = isTaskRow(row) ? [] : yield* readResidue(incomingDir(row.move_id));
      const at = yield* DateTime.now;
      const arrived: ThreadMove = {
        state: "arrived",
        moveId: row.move_id,
        environmentId: row.peer_environment_id as EnvironmentId,
        label: row.peer_label,
        ...(detail.reason === undefined ? {} : { reason: detail.reason }),
        note: moveNoteText({
          from: row.peer_label,
          to: environmentLabel,
          at,
          reason: detail.reason,
          residue,
          closedTerminals: input.closedTerminals ?? 0,
        }),
        at: DateTime.formatIso(at),
      };
      const entriesToImport: Array<{
        readonly record: CapsuleRecord;
        readonly rewritePayload: (payload: Record<string, unknown>) => Record<string, unknown>;
      }> = [];
      let sameMoveReplayCount = 0;
      const altRoots = detail.sourceAltRoot === undefined ? [] : [detail.sourceAltRoot];
      for (const rec of incomingRecords) {
        const [existing] = yield* sql<{
          readonly move_state: string | null;
          readonly move_id: string | null;
        }>`
          SELECT json_extract(payload_json, '$.move.state') AS move_state,
                 json_extract(payload_json, '$.move.moveId') AS move_id
          FROM orchestration_v2_projection_threads WHERE thread_id = ${rec.threadId}
        `.pipe(Effect.orDie);
        if (existing === undefined || existing.move_state === "moved") {
          entriesToImport.push({
            record: rec,
            rewritePayload: (payload) => {
              const translatedWorktreePath =
                detail.kind === "task" &&
                detail.sourceRoot !== undefined &&
                typeof payload["worktreePath"] === "string"
                  ? rewriteTaskWorldPath(
                      payload["worktreePath"],
                      detail.sourceRoot,
                      row.root,
                      altRoots,
                    )
                  : payload["worktreePath"];
              return {
                ...payload,
                ...(translatedWorktreePath === undefined
                  ? {}
                  : { worktreePath: translatedWorktreePath }),
                move: arrived,
              };
            },
          });
        } else if (existing.move_state === "arrived" && existing.move_id === row.move_id) {
          sameMoveReplayCount += 1;
        } else {
          return {
            state: "failed",
            error: `This host already runs collaborating thread ${rec.threadId}.`,
          };
        }
      }
      if (
        entriesToImport.length > 0 &&
        entriesToImport.length !== incomingRecords.length &&
        sameMoveReplayCount !== incomingRecords.length
      ) {
        return {
          state: "failed",
          error:
            "Activation conflict: only part of the collaborating thread group can be imported.",
        };
      }
      if (entriesToImport.length > 0) {
        const imported = yield* importThreadRecords({
          entries: entriesToImport,
          projectId: detail.projectId as ProjectId,
        }).pipe(Effect.provide(sqlContext), Effect.result);
        if (imported._tag === "Failure") {
          return { state: "failed", error: imported.failure.message };
        }
      }
      for (const tid of expectedThreadIds) {
        yield* copyAttachments(
          tid,
          NodePath.join(incomingDir(row.move_id), "attachments"),
          config.attachmentsDir,
        );
      }
      yield* writeAttachments(expectedThreadIds, input.attachments ?? []);
      // Before the row stops holding the room, or a turn waiting here would take it.
      if (detail.trigger === "waiting") {
        yield* local.startArrival(row.thread_id as ThreadId, row.move_id);
      }
      yield* setRowState(row.move_id, "target", "active");
      if (isTaskRow(row)) {
        yield* Effect.sync(() => clearTaskWorldMoveOwner(row.root));
      }
      // The event that tells clients the threads are here; the rows above already hold them.
      for (const tid of expectedThreadIds) {
        yield* setMove(tid, arrived);
        yield* resumeQueue(tid, input.marksMoveHolds === true);
      }
      yield* removeIncoming(row.move_id);
      yield* Effect.logInfo("A thread moved here", {
        threadId: row.thread_id,
        threadCount: expectedThreadIds.length,
        from: row.peer_label,
      });
      return { state: "done" };
    },
  );

  const discard: ThreadMoves["Service"]["discard"] = Effect.fn("ThreadMoves.discard")(
    function* (moveId) {
      const row = yield* readRow(moveId, "target");
      if (row === undefined || row.state === "discarded") return { state: "done" };
      if (row.state === "active")
        return { state: "failed", error: "The thread already runs here." };
      if (row.state === "unpacking") return { state: "pending" };
      if (row.state === "ready") {
        if (isTaskRow(row)) {
          yield* removeWorkspaceDirectory(taskWorldUnpackStageDir(row.root, row.move_id)).pipe(
            Effect.ignore,
          );
          if (readTaskWorldMoveOwner(row.root) === row.move_id) {
            yield* removeTaskWorldRoot(row.root).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not remove a discarded Task World", {
                  root: row.root,
                  reason: error.message,
                }),
              ),
            );
          }
        } else {
          yield* retireMovedThreadWorld(row.root).pipe(
            Effect.provide(processContext),
            Effect.catch((error) =>
              Effect.logWarning("Could not remove a discarded capsule's world", {
                root: row.root,
                reason: error.message,
              }),
            ),
          );
        }
      }
      yield* removeIncoming(moveId);
      yield* setRowState(moveId, "target", "discarded");
      return { state: "done" };
    },
  );

  /**
   * After a restart, a move that never flipped is undone, and a flipped one keeps asking its
   * target to activate. A target's unpack that a restart cut off fails.
   */
  const reconcile = Effect.gen(function* () {
    const pending = yield* sql<MoveRow>`
      SELECT * FROM capsule_moves
      WHERE state NOT IN ('done', 'aborted', 'active', 'discarded', 'failed')
    `.pipe(Effect.orDie);
    for (const row of pending) {
      if (row.role === "target") {
        // Read again after the moves above: an unpack that ended meanwhile wrote its outcome.
        if (
          row.state === "unpacking" &&
          !running.has(row.move_id) &&
          (yield* readRow(row.move_id, "target"))?.state === "unpacking"
        ) {
          // The offer found the root empty, so whatever a cut-off import left there is this move's.
          // Unregistered files stay in the way of the next offer, so they go too.
          if (isTaskRow(row)) {
            yield* removeWorkspaceDirectory(taskWorldUnpackStageDir(row.root, row.move_id)).pipe(
              Effect.ignore,
            );
            // Only remove row.root when its move-owner marker proves this move staged it;
            // never delete a locally created or unowned Task World during restart recovery.
            if (readTaskWorldMoveOwner(row.root) === row.move_id) {
              yield* removeTaskWorldRoot(row.root).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("A cut-off Task World unpack left files behind", {
                    root: row.root,
                    reason: error.message,
                  }),
                ),
              );
            }
          } else {
            yield* retireMovedThreadWorld(row.root).pipe(
              Effect.provide(processContext),
              // Only when agent-exec has nothing registered there: no mounts, nothing it tracks.
              Effect.catch((error) =>
                error.detail === UNREGISTERED_ROOT
                  ? run("ThreadMoves.clearRoot", "rm", ["-rf", "--one-file-system", row.root])
                  : Effect.fail(fail(error.message)),
              ),
              Effect.catch((error) =>
                Effect.logWarning("A cut-off unpack left files behind", {
                  root: row.root,
                  reason: error.message,
                }),
              ),
            );
          }
          yield* removeIncoming(row.move_id);
          yield* setRowState(
            row.move_id,
            "target",
            "failed",
            "The host restarted while unpacking.",
          );
        }
        continue;
      }
      if (running.has(row.move_id)) continue;
      // The query ran before `running` was read: a move that ended since must not be undone.
      if ((yield* readRow(row.move_id, "source"))?.state !== row.state) continue;
      if (row.state === "scheduled") {
        const blocked = yield* groupBlocker(rowThreadIds(row));
        if (blocked === undefined) {
          yield* startSource(row, "scheduled").pipe(
            Effect.catch((error) =>
              Effect.logWarning("A scheduled move couldn't start", {
                moveId: row.move_id,
                reason: error.message,
              }),
            ),
          );
        } else if (blocked !== "a turn is running" && !blocked.endsWith(": a turn is running")) {
          yield* setRowState(row.move_id, "source", "aborted", blocked);
          const at = yield* now;
          for (const tid of rowThreadIds(row)) {
            yield* setMove(tid, {
              state: "failed",
              moveId: row.move_id,
              environmentId: row.peer_environment_id as EnvironmentId,
              label: row.peer_label,
              error: `The thread couldn't move: ${blocked}.`,
              at,
            });
          }
        }
        continue;
      }
      if (row.state === "flipping") {
        yield* flip(row).pipe(
          Effect.catch((error) =>
            Effect.logDebug("A flipping move still waits to finish", {
              moveId: row.move_id,
              reason: error.message,
            }),
          ),
        );
      } else if (row.state === "flipped") {
        yield* activateOnTarget(row).pipe(
          Effect.catch((error) =>
            Effect.logDebug("A moved thread still waits for its new host", {
              moveId: row.move_id,
              reason: error.message,
            }),
          ),
        );
      } else if (row.state === "activated") {
        yield* cleanUpSource(row);
      } else if (row.state === "aborting") {
        yield* undoMove(row, row.error ?? "The host restarted during the move.");
      } else if (row.state === "discarding") {
        yield* discardOnTarget(row);
      } else {
        yield* undoMove(row, "The host restarted during the move.");
      }
    }
    // A turn that unpacked a shelved world took its shelf; the thread is no longer shelved.
    const shelved = yield* sql<{
      readonly thread_id: string;
      readonly worktree_path: string | null;
    }>`
      SELECT thread_id, json_extract(payload_json, '$.worktreePath') AS worktree_path
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.move.state') = 'shelved'
    `.pipe(Effect.orDie);
    const worldsRoots = yield* configuredTaskWorldsRoots;
    for (const { thread_id, worktree_path } of shelved) {
      const legacyShelf = shelvedDir(worldThreadKey(thread_id as ThreadId));
      const taskMatch =
        worktree_path !== null && !isInWorlds(config.baseDir, worktree_path)
          ? shelvedTaskWorldMatch(worktree_path, worldsRoots)
          : undefined;
      const taskShelf =
        taskMatch === undefined
          ? undefined
          : NodePath.join(
              taskWorldShelfDirFor(config.baseDir, taskMatch.slug, taskMatch.worldRoot),
              "capsule.json",
            );
      if (
        !NodeFS.existsSync(legacyShelf) &&
        (taskShelf === undefined || !NodeFS.existsSync(taskShelf))
      ) {
        yield* setMove(thread_id as ThreadId, null);
      }
    }
    // "arrived" and "failed" stay on the thread a while, then go once a later turn has started.
    const shown = yield* sql<{ readonly thread_id: string; readonly at: string }>`
      SELECT thread_id, json_extract(payload_json, '$.move.at') AS at
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.move.state') IN ('arrived', 'failed')
    `.pipe(Effect.orDie);
    const nowMs = yield* Clock.currentTimeMillis;
    for (const row of shown) {
      const atMs = Date.parse(row.at);
      if (!(nowMs - atMs > MOVE_STATE_SHOWN_MS)) continue;
      const threadId = row.thread_id as ThreadId;
      const runs = yield* records(threadId).pipe(
        Effect.map((current) => current.runs),
        Effect.orElseSucceed(() => []),
      );
      if (
        runs.some((run) => run.startedAt !== null && DateTime.toEpochMillis(run.startedAt) > atMs)
      ) {
        yield* setMove(threadId, null);
      }
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Capsule move reconcile failed", { cause })),
  );

  const packTaskWorlds = settingsService.getSettings.pipe(
    Effect.map((settings) => settings.packTaskWorlds),
  );

  const shelveTaskWorld = Effect.fn("ThreadMoves.shelveTaskWorld")(
    function* (slug: string, root: string) {
      yield* settleShelving(config.baseDir, root);
      const [moving] = yield* sql<{ readonly move_id: string }>`
      SELECT move_id FROM capsule_moves
      WHERE root = ${root} AND role = 'source'
        AND state NOT IN ('done', 'aborted', 'discarding')
      LIMIT 1
    `.pipe(Effect.orDie);
      if (moving !== undefined) return yield* fail("it is already moving");
      const nowMs = yield* Clock.currentTimeMillis;
      const earlier = failedShelves.get(root);
      if (earlier !== undefined && nowMs < earlier.retryAtMs) return yield* fail(earlier.reason);
      const decide = Effect.fn("ThreadMoves.decideShelf")(function* (
        work: Effect.Effect<TaskWorldWork, { readonly message: string }>,
      ) {
        // A thread that has no world of its own runs in its project's folder.
        const inside = (yield* projects
          .listShells()
          .pipe(
            Effect.mapError((cause) => fail(`the projects can't be read: ${String(cause)}`)),
          )).filter(({ workspaceRoot }) => pathInsideRoot(workspaceRoot, root));
        const { ids, shells } = yield* attachedTaskWorldThreads(root);
        const holds = yield* shelvableWork<{ readonly message: string }, never>({
          shells,
          nowMs,
          pack: packTaskWorlds,
          records,
          terminalBusy,
          projects: inside.map(({ title }) => title),
          processes: processesIn([root, shelvingAsideDir(root)], platform),
          work,
        });
        return { ids, work: holds };
      });
      const { ids, work } = yield* decide(
        readTaskWorldWork(root).pipe(Effect.provide(processContext)),
      );
      const moveId = yield* randomUuidV4;
      const { archiveBytes, leftOut } = yield* shelveFolder({
        baseDir: config.baseDir,
        slug,
        root,
        asOf: work.asOf,
        stop: Effect.forEach(ids, stopThread, { discard: true }),
        stillDue: Effect.gen(function* () {
          const now = yield* decide(Effect.succeed(work));
          if (now.ids.length !== ids.length || now.ids.some((id) => !ids.includes(id))) {
            return yield* fail("another thread joined it meanwhile");
          }
        }),
        record: Effect.fn("ThreadMoves.recordShelved")(function* (bytes: number) {
          const at = yield* now;
          for (const id of ids) yield* recordMove(id, { state: "shelved", moveId, bytes, at });
        }),
        unrecord: Effect.forEach(ids, (id) => recordMove(id, null).pipe(Effect.ignore), {
          discard: true,
        }),
        onCapsuleFailed: (reason) =>
          failedShelves.set(root, { reason, retryAtMs: nowMs + FAILED_SHELF_RETRY_MS }),
      }).pipe(Effect.provide(processContext));
      keptWorlds.delete(root);
      failedShelves.delete(root);
      yield* Effect.logInfo("Shelved a Task World", {
        slug,
        threadCount: ids.length,
        root,
        bytes: archiveBytes,
        work: work.detail,
        leftOut,
      });
    },
    Effect.mapError((error) => fail(error.message)),
  );

  const shelve: ThreadMoves["Service"]["shelve"] = Effect.fn("ThreadMoves.shelve")(
    function* (threadId) {
      const { thread } = yield* records(threadId);
      const world = yield* worldOf(thread.worktreePath);
      if (world.kind === "task") {
        const canonicalRoot = canonicalTaskWorldPath(world.root);
        // Overlapping removal reservation blocks turn startup in both root and `.worktrees/<worker>`.
        yield* withWorkspaceRemovalReservation(
          fs,
          pathService,
          canonicalRoot,
          withWorkspaceLease(
            canonicalRoot,
            Effect.suspend(() => {
              shelvingRoots.add(canonicalRoot);
              return shelveTaskWorld(world.slug, canonicalRoot);
            }).pipe(Effect.ensuring(Effect.sync(() => shelvingRoots.delete(canonicalRoot)))),
          ),
        );
        return;
      }
      const dir = shelvedDir(worldThreadKey(threadId));
      // Any end before the shelf is recorded, a defect or an interrupt included, releases the hold.
      const undoPack = releaseThreadCapsule(world.root).pipe(
        Effect.provide(processContext),
        Effect.andThen(removeDir(dir)),
        Effect.exit,
        Effect.asVoid,
      );
      // Turn startup takes the same lease and unpacks a shelf before it starts, so no turn runs
      // in a world while it is packed or removed.
      yield* withWorkspaceLease(
        NodePath.resolve(thread.worktreePath ?? world.root),
        Effect.gen(function* () {
          const blocked = moveBlocker(yield* records(threadId));
          if (blocked !== undefined) {
            return yield* fail(`The thread can't be shelved now: ${blocked}.`);
          }
          // Only the packing is interruptible: once the shelf is recorded, nothing may undo it.
          const bytes = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const packed = yield* restore(
                Effect.gen(function* () {
                  yield* holdThreadCapsule(world.root).pipe(
                    Effect.provide(processContext),
                    Effect.mapError((error) => fail(error.message)),
                  );
                  yield* stopThread(threadId);
                  yield* removeDir(dir);
                  yield* makeDir(dir);
                  return yield* exportThreadCapsule(world.root, dir).pipe(
                    Effect.provide(processContext),
                    Effect.mapError((error) => fail(error.message)),
                  );
                }),
              ).pipe(Effect.onError(() => undoPack));
              const total = Object.values(packed.bytes ?? {}).reduce(
                (sum, value) => sum + value,
                0,
              );
              yield* recordMove(threadId, {
                state: "shelved",
                moveId: yield* randomUuidV4,
                bytes: total,
                at: yield* now,
              }).pipe(Effect.onError(() => undoPack));
              return total;
            }),
          );
          // From here the shelf is the thread's newest copy, whatever a failed retire leaves.
          yield* retireMovedThreadWorld(world.root).pipe(
            Effect.provide(processContext),
            Effect.catch((error) =>
              Effect.logWarning("A shelved thread's world goes at its next turn", {
                root: world.root,
                reason: error.message,
              }),
            ),
          );
          yield* Effect.logInfo("Shelved a thread world", { threadId, root: world.root, bytes });
        }),
      );
    },
  );

  const freeDiskBytes = Effect.sync(() => {
    const { bavail, bsize } = NodeFS.statfsSync(config.baseDir);
    return bavail * bsize;
  });

  /** Says why a world due for packing stays, once per world and reason. */
  const logKept = (message: string, root: string, error: { readonly message: string }) =>
    Effect.suspend(() => {
      const known = keptWorlds.get(root) ?? new Set();
      if (known.has(error.message)) return Effect.void;
      keptWorlds.set(root, known.add(error.message));
      return Effect.logInfo(message, { root, reason: error.message });
    });

  /**
   * Packs settled and archived threads' worlds that sat untouched for days. `ThreadWorlds.ensure`
   * unpacks a shelved world before a turn.
   */
  const shelveSweep = Effect.gen(function* () {
    for (const worldsRoot of yield* configuredTaskWorldsRoots) {
      yield* settleLeftovers<{ readonly message: string }, never>({
        baseDir: config.baseDir,
        worldsRoot,
        mayDelete: packTaskWorlds.pipe(
          Effect.filterOrFail(
            (pack) => pack !== "never",
            () => fail("this host packs no Task Worlds"),
          ),
          Effect.asVoid,
        ),
        processes: (dir) => processesIn([dir], platform),
        onKept: (dir, error) => logKept("What a shelving left stays", dir, error),
      }).pipe(Effect.provide(processContext));
    }
    const snapshot = yield* threads.getShellSnapshot();
    const nowMs = yield* Clock.currentTimeMillis;
    const allShells = [...snapshot.threads, ...snapshot.archivedThreads];
    const visitedTaskWorlds = new Set<string>();
    for (const shell of allShells) {
      // The folder of these two is gone.
      if (
        shell.worktreePath === null ||
        shell.move?.state === "moved" ||
        shell.move?.state === "shelved"
      ) {
        continue;
      }
      if (!isInWorlds(config.baseDir, shell.worktreePath)) {
        const foundTask = findTaskWorld(shell.worktreePath);
        if (foundTask !== undefined) {
          const canonicalRoot = canonicalTaskWorldPath(foundTask.root);
          if (visitedTaskWorlds.has(canonicalRoot)) continue;
          visitedTaskWorlds.add(canonicalRoot);
          // Never automatically shelve or delete human CLI-created Task Worlds.
          if (!isT3ManagedTaskWorld(canonicalRoot)) continue;
          const group = allShells.filter(
            (candidate) =>
              candidate.move?.state !== "moved" &&
              pathInsideRoot(candidate.worktreePath, canonicalRoot),
          );
          // `shelve` decides under the world's lease; this only spares it worlds in use.
          const inUse = group
            .map((member) => stillInUse(member, nowMs))
            .find(Predicate.isNotUndefined);
          if (inUse !== undefined) {
            yield* logKept("A Task World stays unpacked", canonicalRoot, { message: inUse });
            continue;
          }
          const freeBytes = yield* freeDiskBytes;
          if (freeBytes < SHELF_RESERVE_BYTES) {
            yield* Effect.logInfo("The host is short of disk; the sweep packs the rest later", {
              freeBytes,
            });
            return;
          }
          const { resources } = yield* local.report();
          const pressure = memoryPressureNote(resources);
          if (pressure !== null || resources.availableMemoryBytes < SHELVE_MIN_MEMORY_BYTES) {
            yield* Effect.logInfo("The host is short of memory; the sweep packs the rest later", {
              pressure,
              availableMemoryBytes: resources.availableMemoryBytes,
            });
            return;
          }
          yield* shelve(shell.id).pipe(
            Effect.catch((error) => logKept("A Task World stays unpacked", canonicalRoot, error)),
          );
        }
        continue;
      }
      const settled = shell.archivedAt !== null || shell.settledAt != null;
      if (!settled || !moveEnded(shell) || !NodeFS.existsSync(shell.worktreePath)) continue;
      if (nowMs - lastTouchedMs(shell) < SETTLED_STATE_KEPT_MS) continue;
      // A process the user left running in the thread's terminal keeps the world.
      const busy = yield* terminalBusy(shell.id);
      yield* (busy ? Effect.fail(fail("its terminal runs a program")) : shelve(shell.id)).pipe(
        Effect.catch((error) =>
          logKept("A thread world stays unpacked", shell.worktreePath ?? shell.id, error),
        ),
      );
    }
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("Shelve sweep failed", { cause })));

  /**
   * The worldfs daemon follows a new release only once no thread namespace is live, and a dev
   * server left in one kept tower's daemon on the old build for days. T3 vouches for the worlds
   * the upgrade waits on where no thread runs anything: no turn or background work, no provider
   * session and no open terminal. What else runs there, such as that dev server, keeps running.
   */
  const vouchIdleThreads = Effect.gen(function* () {
    // The daemon holds a world launched after this busy, though the vouch reaches it later.
    const scannedAt = yield* Clock.currentTimeMillis;
    const stats = yield* worldfsStats;
    const waitingFor = new Set(Option.getOrUndefined(stats)?.upgrade?.waitingFor ?? []);
    if (waitingFor.size === 0) return;
    const snapshot = yield* threads.getShellSnapshot();
    const usersByRoot = worldUsers(
      config.baseDir,
      [...snapshot.threads, ...snapshot.archivedThreads].map((shell) => ({
        threadId: shell.id,
        worktreePath: shell.worktreePath,
      })),
    );
    // An idle shell still holds its directory in the world, which an upgrade would break.
    const openTerminals = new Set(
      (yield* terminals.listMetadata)
        .filter((terminal) => terminal.status === "running")
        .map((terminal) => terminal.threadId),
    );
    const runs = Effect.fn("ThreadMoves.runsInWorld")(function* (threadId: ThreadId) {
      if (openTerminals.has(threadId)) return true;
      const current = yield* records(threadId).pipe(Effect.option);
      if (Option.isNone(current) || threadRunsWork(current.value)) return true;
      // A session that is still opening has its provider running in the world already.
      for (const session of current.value.providerSessions) {
        if (yield* sessions.isLiveOrOpening(session.id)) return true;
      }
      return false;
    });
    const idle = yield* idleWorldKeys(
      waitingFor,
      usersByRoot,
      (root) =>
        registeredThreadKey(root).pipe(
          Effect.provide(processContext),
          Effect.orElseSucceed(() => undefined),
        ),
      runs,
    );
    if (idle.length === 0) return;
    yield* worldfsRequest(
      worldfsSocketPath(yield* HostProcess.Environment),
      { method: "upgrade", idle, since: scannedAt },
      5_000,
    );
    yield* Effect.logInfo("Vouched for idle threads so worldfs can follow its release", {
      idle,
      waitingFor,
    });
  }).pipe(
    // A daemon from before vouching refuses the method; it follows its release the old way.
    Effect.catchCause((cause) => Effect.logDebug("Could not help worldfs upgrade", { cause })),
  );

  yield* forkParked(
    reconcile.pipe(Effect.delay("20 seconds"), Effect.repeat(Schedule.spaced(RETRY_INTERVAL))),
  );
  yield* forkParked(vouchIdleThreads.pipe(Effect.repeat(Schedule.spaced("1 minute"))));
  yield* forkParked(
    shelveSweep.pipe(
      Effect.delay("5 minutes"),
      Effect.repeat(Schedule.spaced(SHELVE_SWEEP_INTERVAL)),
    ),
  );

  return {
    move,
    scheduleMove,
    shelve,
    targets,
    blocker: (threadId) =>
      gateOf(threadId).pipe(
        Effect.map(({ blocked }) => blocked ?? undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    offer,
    receive,
    unpack,
    activate,
    discard,
  } satisfies ThreadMoves["Service"];
});

export const layer = Layer.effect(ThreadMoves, make).pipe(Layer.provide(ProcessRunner.layer));

/**
 * Moves threads off a host without room (patches/capsules.md): an idle world thread when the host
 * stays full, so its next turn runs where there is room, and a Task World whose turn has waited too
 * long. A message that arrives meanwhile goes along, as with any move.
 */
export const layerRebalance = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const moves = yield* ThreadMoves;
    const local = yield* LocalPlacement.LocalPlacement;
    const placement = yield* Placement.Placement;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const terminals = yield* TerminalManager.TerminalManager;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const self = yield* serverEnvironment.getEnvironmentId;
    const sql = yield* SqlClient.SqlClient;
    const fullChecks = yield* Ref.make(0);
    // Threads a check while this host stays full already asked about, so the next check asks others.
    const asked = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
    // Both checks start at most one move between them.
    const deciding = yield* Semaphore.make(1);

    const automaticMoveRuns = sql`
      SELECT 1 FROM capsule_moves
      WHERE role = 'source' AND state NOT IN ('done', 'aborted', 'discarding')
        AND json_extract(detail_json, '$.trigger') IN ('rebalance', 'waiting')
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => true),
    );

    // The thread's own move record fades from it an hour after a later run starts; its rows don't.
    const movedRecently = (threadId: ThreadId, nowMs: number) =>
      sql<{ readonly at: string | null }>`
        SELECT MAX(updated_at) AS at FROM capsule_moves
        WHERE thread_id = ${threadId} AND json_extract(detail_json, '$.stays') IS NULL
      `.pipe(
        Effect.map(([row]) => row?.at != null && nowMs - Date.parse(row.at) < AFTER_MOVE_MS),
        Effect.orElseSucceed(() => true),
      );

    /** Every thread of the T3-made Task World at that path, which all move together. */
    const taskWorldGroup = <Shell extends RebalanceShell>(
      worktreePath: string | null,
      shells: ReadonlyArray<Shell>,
    ) => {
      if (worktreePath === null || isInWorlds(config.baseDir, worktreePath)) return undefined;
      const foundTask = findTaskWorld(worktreePath);
      if (foundTask === undefined || !isT3ManagedTaskWorld(foundTask.root)) return undefined;
      const root = canonicalTaskWorldPath(foundTask.root);
      const group = shells.filter(
        (candidate) =>
          candidate.move?.state !== "moved" && pathInsideRoot(candidate.worktreePath, root),
      );
      return { root, group };
    };

    /**
     * Hosts that lately refused the thread for lack of room, which they can measure larger than
     * placement does here. Asking one again at every check would also hold up the turns behind it.
     */
    const lateRefusals = Effect.fn("ThreadMoves.lateRefusals")(function* (threadId: ThreadId) {
      const since = DateTime.formatIso(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - AFTER_REFUSAL_MS),
      );
      const rows = yield* sql<{ readonly peer: EnvironmentId; readonly error: string | null }>`
        SELECT peer_environment_id AS peer, error FROM capsule_moves
        WHERE role = 'source' AND thread_id = ${threadId} AND updated_at >= ${since}
          AND json_extract(detail_json, '$.stays') = 'full'
      `;
      return rows.map(({ peer, error }) => [peer, error ?? "had no room"] as const);
    });

    /** The host with room that takes the thread over a full-access link, if any does. */
    const targetFor = Effect.fn("ThreadMoves.targetFor")(
      function* (
        shell: Pick<OrchestrationV2ThreadShell, "id" | "projectId" | "providerInstanceId">,
        full: string,
        forWaitingTurn = false,
      ) {
        // Before asking every host, which takes a while when one is off.
        if ((yield* moves.blocker(shell.id)) !== undefined) return undefined;
        const targets = yield* moves.targets(shell.id, forWaitingTurn);
        if (targets.blocked !== null || !targets.targets.some((target) => target.admissible)) {
          return undefined;
        }
        const preview = yield* placement.preview({
          projectId: shell.projectId,
          instanceId: shell.providerInstanceId,
          workspaceStrategy: { type: "root" },
          hasContext: false,
          mayClone: false,
          runtimeMode: "full-access",
          // This host is full by its own measure, though this thread's project may fit here.
          refused: new Map([[self, full], ...(yield* lateRefusals(shell.id))]),
          excluded: new Map(
            targets.targets.flatMap((target) =>
              target.admissible ? [] : [[target.environmentId, target.note ?? "takes no moves"]],
            ),
          ),
        });
        return preview !== null &&
          !preview.wait &&
          preview.environmentId !== self &&
          targets.targets.some(
            (target) => target.admissible && target.environmentId === preview.environmentId,
          )
          ? preview
          : undefined;
      },
      Effect.orElseSucceed(() => undefined),
    );

    /** Why this host has no room for one more agent, a release drain aside; else undefined. */
    const hostFull = local.report().pipe(
      Effect.map((report) => {
        const room = freeAgentSlots({ ...report, updating: false });
        return room.slots < 1
          ? `${report.label} stayed full (${room.note ?? "no room"})`
          : undefined;
      }),
    );

    const rebalance = Effect.gen(function* () {
      const full = yield* hostFull;
      if (full === undefined) {
        yield* Ref.set(asked, new Set());
        return yield* Ref.set(fullChecks, 0);
      }
      if ((yield* Ref.updateAndGet(fullChecks, (count) => count + 1)) < FULL_CHECKS_BEFORE_MOVE) {
        return;
      }
      if (yield* automaticMoveRuns) return;
      const nowMs = yield* Clock.currentTimeMillis;
      const fullSnapshot = yield* threads.getShellSnapshot();
      const allLiveShells = [...fullSnapshot.threads, ...fullSnapshot.archivedThreads];
      const all = rebalanceCandidates(fullSnapshot.threads, nowMs, (worktreePath) => {
        if (isInWorlds(config.baseDir, worktreePath)) return true;
        const foundTask = findTaskWorld(worktreePath);
        return foundTask !== undefined && isT3ManagedTaskWorld(foundTask.root);
      });
      const before = yield* Ref.get(asked);
      const unasked = all.filter((shell) => !before.has(shell.id));
      // Every thread had its turn: start over.
      if (unasked.length === 0) yield* Ref.set(asked, new Set());
      const candidates = unasked.length === 0 ? all : unasked;
      // A move resumes the thread's queue, which would start runs the user held with Stop.
      const queued = (threadId: ThreadId) =>
        threads
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.some((run) => run.status === "queued")));
      // Legacy worlds skip shared roots (`sharesWorld`); multi-thread Task Worlds move atomically
      // once every attached thread is idle, quiet, unqueued, and has no active terminal.
      const groupForCandidate = (shell: (typeof candidates)[number]) =>
        taskWorldGroup(shell.worktreePath, allLiveShells);
      const inUse = Effect.fn("ThreadMoves.rebalanceInUse")(
        function* (shell: (typeof candidates)[number]) {
          const root = shell.worktreePath;
          if (root === null) return true;
          const taskGroup = groupForCandidate(shell);
          if (taskGroup !== undefined) {
            if (!isTaskWorldGroupIdle(taskGroup.group, nowMs)) return true;
            for (const member of taskGroup.group) {
              if (
                (yield* terminals.hasActiveSubprocess({ threadId: member.id })) ||
                (yield* queued(member.id)) ||
                (yield* movedRecently(member.id, nowMs))
              ) {
                return true;
              }
            }
            return false;
          }
          if (yield* terminals.hasActiveSubprocess({ threadId: shell.id })) {
            return true;
          }
          const sharing = yield* threads.getShellSnapshot({ worktreePath: root });
          return sharesWorld(shell, sharing.threads);
        },
        Effect.orElseSucceed(() => true),
      );
      const probedTaskRoots = new Set<string>();
      let probed = 0;
      for (const shell of candidates) {
        if (probed >= CANDIDATES_PER_CHECK) return;
        const taskGroup = groupForCandidate(shell);
        if (taskGroup !== undefined && probedTaskRoots.has(taskGroup.root)) continue;
        if ((yield* queued(shell.id)) || (yield* movedRecently(shell.id, nowMs))) continue;
        if (yield* inUse(shell)) continue;
        if (taskGroup !== undefined) probedTaskRoots.add(taskGroup.root);
        probed++;
        const groupIds =
          taskGroup === undefined ? [shell.id] : taskGroup.group.map((member) => member.id);
        yield* Ref.update(asked, (ids) => {
          const next = new Set(ids);
          for (const id of groupIds) next.add(id);
          return next;
        });
        const target = yield* targetFor(shell, full);
        if (target === undefined) continue;
        // The user may have queued and held a message on any thread in the group while hosts were asked.
        let anyQueued = false;
        for (const id of groupIds) {
          if (yield* queued(id)) {
            anyQueued = true;
            break;
          }
        }
        if (anyQueued) continue;
        // Re-check Task World membership after remote RPCs so a newly joined collaborator cannot
        // enter an automatic move without passing idle and queued checks.
        if (taskGroup !== undefined) {
          const freshSnapshot = yield* threads.getShellSnapshot();
          const checkedGroup = new Set<string>(groupIds);
          const hasNewMember = [...freshSnapshot.threads, ...freshSnapshot.archivedThreads].some(
            (candidate) =>
              candidate.move?.state !== "moved" &&
              pathInsideRoot(candidate.worktreePath, taskGroup.root) &&
              !checkedGroup.has(candidate.id),
          );
          if (hasNewMember) continue;
        }
        const moved = yield* moves
          .move({
            threadId: shell.id,
            environmentId: target.environmentId,
            reason: full,
            trigger: "rebalance",
            ...(taskGroup === undefined ? {} : { expectedThreadIds: groupIds }),
          })
          .pipe(Effect.option);
        if (Option.isSome(moved)) {
          yield* Effect.logInfo("Moving an idle thread off a full host", {
            threadId: shell.id,
            threadCount: groupIds.length,
            to: target.label,
          });
          yield* Ref.set(asked, new Set());
          return yield* Ref.set(fullChecks, 0);
        }
      }
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("Rebalance check failed", { cause })));

    const moveWaiting = Effect.gen(function* () {
      const { starts, note } = yield* local.waitingTurns;
      if (starts.length === 0) return;
      const reason = `${(yield* serverEnvironment.getDescriptor).label} ${note}`;
      const nowMs = yield* Clock.currentTimeMillis;
      const shells = yield* Effect.cached(
        threads
          .getShellSnapshot()
          .pipe(Effect.map((snapshot) => [...snapshot.threads, ...snapshot.archivedThreads])),
      );
      yield* moveWaitingTurn({
        nowMs,
        afterMinutes: (yield* settingsService.getSettings).moveWaitingTurnsAfterMinutes,
        starts,
        automaticMoveRuns,
        taskWorldOf: (threadId) =>
          shells.pipe(
            Effect.map((all) => {
              const own = all.find((shell) => shell.id === threadId);
              return own === undefined ? undefined : taskWorldGroup(own.worktreePath, all)?.group;
            }),
            Effect.orElseSucceed(() => undefined),
          ),
        movedRecently: (threadId) => movedRecently(threadId, nowMs),
        // The move would stop a program in its terminal, start messages the user holds, and leave a
        // run that still prepares behind.
        inUse: (threadId) =>
          Effect.zipWith(
            terminals.hasActiveSubprocess({ threadId }),
            threads.getThreadRecords(threadId, ["runs"]),
            (busy, { runs }) =>
              busy ||
              runs.some(
                (run) =>
                  run.status === "preparing" || (run.status === "queued" && run.queueHeld === true),
              ),
          ).pipe(Effect.orElseSucceed(() => true)),
        targetFor: (shell) => targetFor(shell, reason, true),
        move: (shell, group, to, waitingRunId) =>
          moves
            .move({
              threadId: shell.id,
              environmentId: to.environmentId,
              reason,
              trigger: "waiting",
              waitingRunId,
              expectedThreadIds: group.map((member) => member.id),
            })
            .pipe(
              Effect.tap(() =>
                Effect.logInfo("Moving a turn that waited for room", {
                  threadId: shell.id,
                  threadCount: group.length,
                  to: to.label,
                }),
              ),
              Effect.option,
              Effect.map(Option.isSome),
            ),
      });
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Could not check waiting turns", { cause })),
    );

    yield* forkParked(
      Effect.sleep(REBALANCE_INTERVAL).pipe(
        Effect.andThen(
          deciding
            .withPermits(1)(rebalance)
            .pipe(Effect.repeat(Schedule.spaced(REBALANCE_INTERVAL))),
        ),
      ),
    );
    yield* forkParked(
      deciding
        .withPermits(1)(moveWaiting)
        .pipe(Effect.repeat(Schedule.spaced(WAITING_TURNS_INTERVAL))),
    );
  }),
);
