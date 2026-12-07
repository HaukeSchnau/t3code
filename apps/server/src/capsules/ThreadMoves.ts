// @effect-diagnostics nodeBuiltinImport:off -- capsules are host directories and tar files.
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
  CommandId,
  type EnvironmentId,
  MessageId,
  type ProjectId,
  type ThreadId,
  type ThreadMove,
  ThreadMoveError,
  type ThreadMoveStep,
  type ThreadMoveTargetsResult,
  type WorldId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { freeAgentSlots } from "@t3tools/shared/placement";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient, HttpClientRequest } from "effect/http";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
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
import { runWorkspaceCommandOrFail } from "../workspace/WorkspaceCommand.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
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
  threadWorldRoot,
  worldProjectRoot,
  worldThreadKey,
} from "../world/threadWorldPaths.ts";
import { type CapsuleRecord, exportThreadRecord, importThreadRecord } from "./CapsuleRecord.ts";
import { moveBlocker, threadRunsWork } from "./moveGate.ts";
import {
  AFTER_MOVE_MS,
  CANDIDATES_PER_CHECK,
  FULL_CHECKS_BEFORE_MOVE,
  REBALANCE_INTERVAL,
  rebalanceCandidates,
  sharesWorld,
} from "./rebalance.ts";
import { shelvedDirFor } from "./shelvedDir.ts";
import { worldfsRequest, worldfsSocketPath } from "../world/WorldfsClient.ts";
import { worldfsCannotMove, worldfsStats } from "../world/worldfsRelease.ts";
import { moveNoteText } from "./moveNote.ts";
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
const RETRY_INTERVAL = "30 seconds";
// All agent-exec's retire prints when no thread world is registered at the root.
const UNREGISTERED_ROOT = "agent-exec: No separate environment registered here";
// Settled or archived threads whose world sat untouched this long get packed away.
const SHELVE_AFTER_MS = 3 * 24 * 60 * 60_000;
const SHELVE_SWEEP_INTERVAL = "30 minutes";
const MOVE_STATE_SHOWN_MS = 60 * 60_000;

type Role = "source" | "target";
type MoveRow = {
  readonly move_id: string;
  readonly role: Role;
  readonly thread_id: string;
  readonly peer_environment_id: string;
  readonly peer_label: string;
  readonly root: string;
  readonly world: string;
  readonly state: string;
  readonly detail_json: string;
  readonly error: string | null;
};

const Detail = Schema.Struct({
  reason: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.String),
  closedTerminals: Schema.optional(Schema.Number),
  residue: Schema.optional(Schema.Array(Schema.Unknown)),
  continuation: Schema.optional(Schema.String),
});
type Detail = typeof Detail.Type;
const DetailJson = Schema.fromJsonString(Detail);
const decodeDetail = Schema.decodeUnknownSync(DetailJson);
const encodeDetail = Schema.encodeSync(DetailJson);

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
      /** Starts the next turn on the target with this message, as an agent's move asks. */
      readonly continuation?: string;
    }) => Effect.Effect<{ readonly moveId: string }, ThreadMoveError>;
    /**
     * Moves the thread once its current turn has ended, as an agent's own move asks: the agent
     * calls it last in its turn.
     */
    readonly scheduleMove: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly reason: string;
      readonly continuation?: string;
    }) => Effect.Effect<{ readonly moveId: string }, ThreadMoveError>;
    /** Packs the thread's world into a capsule on this host and removes the world. */
    readonly shelve: (threadId: ThreadId) => Effect.Effect<void, ThreadMoveError>;
    /** The hosts the thread could move to now, or why it can't move. */
    readonly targets: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadMoveTargetsResult, ThreadMoveError>;
    /** Why the thread can't stop for a move now, or undefined. */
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
      readonly closedTerminals?: number | undefined;
      readonly attachments?: ReadonlyArray<CapsuleAttachment> | undefined;
    }) => Effect.Effect<CapsuleStepResult>;
    readonly discard: (moveId: string) => Effect.Effect<CapsuleStepResult>;
  }
>()("t3/capsules/ThreadMoves") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const terminals = yield* TerminalManager.TerminalManager;
  const links = yield* PeerLinks.PeerLinks;
  const local = yield* LocalPlacement.LocalPlacement;
  const projects = yield* ProjectService.ProjectService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const sql = yield* SqlClient.SqlClient;
  const httpClient = yield* HttpClient.HttpClient;
  const processContext = yield* Effect.context<ProcessRunner.ProcessRunner>();
  const layerScope = yield* Effect.scope;
  const sqlContext = yield* Effect.context<SqlClient.SqlClient>();

  // Moves this process is still running, so the reconcile loop leaves them alone.
  const running = new Set<string>();
  const capsulesDir = NodePath.join(config.baseDir, "capsules");
  const outgoingDir = (moveId: string) => NodePath.join(capsulesDir, "outgoing", moveId);
  const incomingDir = (moveId: string) => NodePath.join(capsulesDir, "incoming", moveId);
  const shelvedDir = (key: string) => shelvedDirFor(config.baseDir, key);

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const environmentId = yield* serverEnvironment.getEnvironmentId;
  const environmentLabel = (yield* serverEnvironment.getDescriptor).label;

  const readRow = (moveId: string, role: Role) =>
    sql<MoveRow>`SELECT * FROM capsule_moves WHERE move_id = ${moveId} AND role = ${role}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.orDie,
    );

  const insertRow = Effect.fn("ThreadMoves.insertRow")(function* (row: Omit<MoveRow, "error">) {
    const at = yield* now;
    yield* sql`
        INSERT INTO capsule_moves (move_id, role, thread_id, peer_environment_id, peer_label, root,
          world, state, detail_json, error, created_at, updated_at)
        VALUES (${row.move_id}, ${row.role}, ${row.thread_id}, ${row.peer_environment_id},
          ${row.peer_label}, ${row.root}, ${row.world}, ${row.state}, ${row.detail_json}, NULL,
          ${at}, ${at})
      `;
  }, Effect.orDie);

  const setRowState = Effect.fn("ThreadMoves.setRowState")(function* (
    moveId: string,
    role: Role,
    state: string,
    error?: string,
  ) {
    const at = yield* now;
    yield* sql`
        UPDATE capsule_moves SET state = ${state}, error = ${error ?? null}, updated_at = ${at}
        WHERE move_id = ${moveId} AND role = ${role}
      `;
  }, Effect.orDie);

  const setRowDetail = (moveId: string, role: Role, detail: Detail) =>
    sql`
      UPDATE capsule_moves SET detail_json = ${encodeDetail(detail)}
      WHERE move_id = ${moveId} AND role = ${role}
    `.pipe(Effect.asVoid, Effect.orDie);

  /** For the writes a move depends on: the flip, and the undo that frees the thread again. */
  const recordMove = Effect.fn("ThreadMoves.recordMove")(function* (
    threadId: ThreadId,
    move: ThreadMove | null,
  ) {
    yield* threads
      .dispatch({
        type: "thread.move.set",
        commandId: CommandId.make(yield* randomUuidV4),
        threadId,
        move,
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

  const resumeQueue = Effect.fn("ThreadMoves.resumeQueue")(
    function* (threadId: ThreadId) {
      yield* threads.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(yield* randomUuidV4),
        threadId,
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("A moved thread had no queue to resume", { threadId, cause }),
        ),
      ),
  );

  const records = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, [
        "runs",
        "runtimeRequests",
        "providerThreads",
        "providerSessions",
        "subagents",
      ])
      .pipe(Effect.mapError((cause) => fail(`Could not read the thread: ${String(cause)}`)));

  /** The thread's world on this host, or a refusal that says why it can't move. */
  const worldOf = Effect.fn("ThreadMoves.worldOf")(function* (worktreePath: string | null) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(() => fail("Could not read this host's settings.")),
    );
    const world =
      worktreePath === null
        ? undefined
        : threadWorldOf(config.baseDir, settings.worlds, worktreePath);
    if (world === undefined) {
      return yield* fail(
        "Only threads in a world move as capsules. A repository thread moves by handoff: t3_thread_handoff, or Continue on another machine in its menu.",
      );
    }
    return world;
  });

  const blocker = (threadId: ThreadId, ownMoveId?: string) =>
    records(threadId).pipe(
      Effect.map((current) => moveBlocker(current, ownMoveId)),
      Effect.orElseSucceed(() => "the thread could not be read"),
    );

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
      const packed = new Set(
        attachmentNames(row.thread_id, NodePath.join(outgoingDir(row.move_id), "attachments")),
      );
      return attachmentNames(row.thread_id, config.attachmentsDir)
        .filter((name) => !packed.has(name))
        .map((name) => ({
          name,
          data: NodeFS.readFileSync(NodePath.join(config.attachmentsDir, name)).toString("base64"),
        }));
    });

  const writeAttachments = (threadId: string, files: ReadonlyArray<CapsuleAttachment>) =>
    Effect.sync(() => {
      const segment = toSafeThreadAttachmentSegment(threadId);
      // The peer names them: only plain file names of this thread's attachments land here.
      const safe = files.filter(
        (file) =>
          segment !== null &&
          NodePath.basename(file.name) === file.name &&
          file.name.startsWith(`${segment}-`),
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
          reason: "manual_shutdown",
          detail: "The thread moves away.",
        })
        .pipe(Effect.mapError((error) => fail(error.message)));
      if (!released) return yield* fail("A turn started while the thread was stopping.");
    }
    const busyTerminal = yield* terminals
      .hasActiveSubprocess({ threadId })
      .pipe(Effect.orElseSucceed(() => false));
    yield* terminals.close({ threadId, deleteHistory: false }).pipe(Effect.ignore);
    return busyTerminal ? 1 : 0;
  });

  const step = Effect.fn("ThreadMoves.step")(function* (
    row: MoveRow,
    stepName: ThreadMoveStep,
    detail: Partial<ThreadMove> = {},
  ) {
    yield* setRowState(row.move_id, "source", stepName);
    yield* setMove(row.thread_id as ThreadId, {
      state: "moving",
      moveId: row.move_id,
      environmentId: row.peer_environment_id as EnvironmentId,
      label: row.peer_label,
      step: stepName,
      ...(decodeDetail(row.detail_json).reason === undefined
        ? {}
        : { reason: decodeDetail(row.detail_json).reason }),
      at: yield* now,
      ...detail,
    });
  });

  /**
   * Undoes a move that never flipped: the thread stays here and runs again. A restart replays it
   * from `aborting`; once the thread is free here, only the target's copy is left to discard.
   */
  const abortSource = Effect.fn("ThreadMoves.abortSource")(function* (row: MoveRow, error: string) {
    yield* Effect.logWarning("A thread move was undone", { moveId: row.move_id, error });
    yield* setRowState(row.move_id, "source", "aborting", error);
    // Clearing a hold that never came is a no-op, so a failure here is worth another try.
    yield* releaseThreadCapsule(row.root).pipe(
      Effect.provide(processContext),
      Effect.mapError((cause) => fail(`Could not let the thread run here again: ${cause.message}`)),
    );
    yield* removeDir(outgoingDir(row.move_id));
    yield* Effect.sync(() => NodeFS.rmSync(`${outgoingDir(row.move_id)}.tar`, { force: true }));
    yield* recordMove(row.thread_id as ThreadId, {
      state: "failed",
      moveId: row.move_id,
      environmentId: row.peer_environment_id as EnvironmentId,
      label: row.peer_label,
      error,
      at: yield* now,
    });
    yield* resumeQueue(row.thread_id as ThreadId);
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
    const world = yield* worldOf((yield* records(threadId)).thread.worktreePath);
    const offer = yield* post(
      row.peer_environment_id as EnvironmentId,
      CAPSULE_OFFER_PATH,
      {
        moveId: row.move_id,
        threadId,
        world: world.id,
        root: world.root,
        worldPath: world.settings.path,
        source: { environmentId, label: environmentLabel },
        ...(decodeDetail(row.detail_json).reason === undefined
          ? {}
          : { reason: decodeDetail(row.detail_json).reason }),
      } satisfies CapsuleOfferRequest,
      CapsuleOfferResult,
    );
    if (!offer.accepted)
      return yield* fail(offer.reason ?? `${row.peer_label} refused the thread.`);

    const continuation = decodeDetail(row.detail_json).continuation;
    if (continuation !== undefined) {
      // Queued while the thread moves, so it travels in the rows and starts the next turn there.
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(yield* randomUuidV4),
          threadId,
          continuation: { messageId: MessageId.make(yield* randomUuidV4), text: continuation },
        })
        .pipe(
          Effect.mapError((cause) => fail(`Could not queue the continuation: ${String(cause)}`)),
        );
    }
    yield* step(row, "stop");
    const blocked = yield* blocker(threadId, row.move_id);
    if (blocked !== undefined) return yield* fail(`The thread can't move now: ${blocked}.`);
    // A worldfs that can't hold refuses here, before the session and terminals stop.
    yield* holdThreadCapsule(world.root).pipe(
      Effect.provide(processContext),
      Effect.mapError((error) => fail(error.message)),
    );
    const closedTerminals = yield* stopThread(threadId);

    yield* step(row, "pack");
    const dir = outgoingDir(row.move_id);
    yield* removeDir(dir);
    yield* makeDir(dir);
    const exported = yield* exportThreadCapsule(world.root, dir).pipe(
      Effect.provide(processContext),
      Effect.mapError((error) => fail(error.message)),
    );
    const detail = { ...decodeDetail(row.detail_json), residue: exported.residue, closedTerminals };
    yield* setRowDetail(row.move_id, "source", detail);
    yield* copyAttachments(row.thread_id, config.attachmentsDir, NodePath.join(dir, "attachments"));
    const tar = `${dir}.tar`;
    yield* run("ThreadMoves.pack", "tar", ["-C", dir, "-cf", tar, "."]);
    const bytes = NodeFS.statSync(tar).size;
    const sha256 = yield* sha256File(tar);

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
    yield* flip(row);
  });

  /**
   * The one write that hands the thread over: `moved` closes the thread here. Only then does the
   * row say `flipped`, which makes a restart activate the target instead of undoing the move.
   */
  const flip = Effect.fn("ThreadMoves.flip")(function* (row: MoveRow) {
    yield* recordMove(row.thread_id as ThreadId, {
      state: "moved",
      moveId: row.move_id,
      environmentId: row.peer_environment_id as EnvironmentId,
      label: row.peer_label,
      ...(decodeDetail(row.detail_json).reason === undefined
        ? {}
        : { reason: decodeDetail(row.detail_json).reason }),
      at: yield* now,
    });
    yield* setRowState(row.move_id, "source", "flipped");
    yield* activateOnTarget(row);
  });

  /** The rows travel after the flip, when a moved thread takes no message and starts no run. */
  const activateOnTarget = Effect.fn("ThreadMoves.activateOnTarget")(function* (row: MoveRow) {
    const record = yield* exportThreadRecord(row.thread_id).pipe(
      Effect.provide(sqlContext),
      Effect.mapError((error) => fail(error.message)),
    );
    const result = yield* post(
      row.peer_environment_id as EnvironmentId,
      CAPSULE_ACTIVATE_PATH,
      {
        moveId: row.move_id,
        record,
        closedTerminals: (yield* readRow(row.move_id, "source"))?.detail_json
          ? (decodeDetail((yield* readRow(row.move_id, "source"))!.detail_json).closedTerminals ??
            0)
          : 0,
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
    yield* retireMovedThreadWorld(row.root).pipe(
      Effect.provide(processContext),
      Effect.catch((error) =>
        Effect.logWarning("The moved thread's world stays here for now", {
          root: row.root,
          reason: error.message,
        }),
      ),
    );
    yield* removeDir(outgoingDir(row.move_id));
    yield* Effect.sync(() => NodeFS.rmSync(`${outgoingDir(row.move_id)}.tar`, { force: true }));
    yield* setRowState(row.move_id, "source", "done");
    yield* Effect.logInfo("A thread moved away", {
      threadId: row.thread_id,
      to: row.peer_label,
    });
  });

  /** Checks a move and records it; `scheduled` waits for the thread's current turn to end. */
  const prepareMove = Effect.fn("ThreadMoves.prepareMove")(function* (
    input: Parameters<ThreadMoves["Service"]["move"]>[0],
    state: "offered" | "scheduled",
  ) {
    if (input.environmentId === environmentId) return yield* fail("The thread already runs here.");
    // Before the move is recorded: a daemon that can't hold or pack would leave it moving.
    const cannot = yield* worldfsCannotMove(environmentLabel);
    if (cannot !== undefined) return yield* fail(cannot);
    const current = yield* records(input.threadId);
    if (state === "offered") {
      const blocked = moveBlocker(current);
      if (blocked !== undefined) return yield* fail(`The thread can't move now: ${blocked}.`);
    }
    const world = yield* worldOf(current.thread.worktreePath);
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
        ...(input.continuation === undefined ? {} : { continuation: input.continuation }),
      }),
      error: null,
    };
    // The unique index admits one unfinished move per thread, so the later of two callers fails.
    const claimed = yield* insertRow(row).pipe(
      Effect.as(true),
      Effect.catchDefect(() => Effect.succeed(false)),
    );
    if (!claimed) {
      const [pending] = yield* sql<{ readonly move_id: string }>`
        SELECT move_id FROM capsule_moves
        WHERE thread_id = ${input.threadId} AND role = 'source'
          AND state NOT IN ('done', 'aborted', 'discarding')
      `.pipe(Effect.orDie);
      if (pending === undefined) return yield* Effect.die("Could not record the move.");
      return yield* fail("The thread is already moving.");
    }
    return row;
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
    // `moving` is what holds new messages here, so a move that can't record it doesn't start.
    yield* recordMove(row.thread_id as ThreadId, {
      state: "moving",
      moveId: row.move_id,
      environmentId: row.peer_environment_id as EnvironmentId,
      label: row.peer_label,
      step: "stop",
      ...(decodeDetail(row.detail_json).reason === undefined
        ? {}
        : { reason: decodeDetail(row.detail_json).reason }),
      at: yield* now,
    }).pipe(
      Effect.tapError((error) =>
        setRowState(
          row.move_id,
          "source",
          onRefusal,
          onRefusal === "aborted" ? error.message : undefined,
        ).pipe(Effect.andThen(Effect.sync(() => running.delete(row.move_id)))),
      ),
    );
    const settleFailure = (error: string) =>
      readRow(row.move_id, "source").pipe(
        Effect.flatMap((latest) =>
          latest === undefined || latest.state === "flipped" || latest.state === "activated"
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

  const targets: ThreadMoves["Service"]["targets"] = Effect.fn("ThreadMoves.targets")(
    function* (threadId) {
      const current = yield* records(threadId);
      const world = yield* worldOf(current.thread.worktreePath).pipe(Effect.result);
      const gate = moveBlocker(current);
      const blocked =
        world._tag === "Failure"
          ? world.failure.message
          : gate === undefined
            ? null
            : `The thread can't move now: ${gate}.`;
      const stored = yield* links.stored.pipe(Effect.orElseSucceed(() => []));
      const candidates = [];
      for (const link of stored) {
        if (link.access !== "full-access") continue;
        const report = yield* post(
          link.environmentId,
          "/mcp/placement/report",
          world._tag === "Success" ? { match: { kind: "world", world: world.success.id } } : {},
          Schema.Struct({
            label: Schema.String,
            capsules: Schema.optional(Schema.Boolean),
            updating: Schema.optional(Schema.Boolean),
            worlds: Schema.Array(Schema.String),
            platform: Schema.String,
          }),
        ).pipe(Effect.option);
        if (Option.isNone(report)) {
          candidates.push({
            environmentId: link.environmentId,
            label: link.label,
            admissible: false,
            note: "doesn't answer",
          });
          continue;
        }
        const value = report.value;
        const note =
          value.capsules !== true
            ? "runs a T3 that can't take moved threads"
            : world._tag === "Success" && !value.worlds.includes(world.success.id)
              ? `doesn't serve the ${world.success.id} world`
              : value.updating === true
                ? "is updating"
                : null;
        candidates.push({
          environmentId: link.environmentId,
          label: value.label,
          admissible: note === null,
          note,
        });
      }
      return { blocked, targets: candidates };
    },
  );

  const offer: ThreadMoves["Service"]["offer"] = Effect.fn("ThreadMoves.offer")(function* (input) {
    const refuse = (reason: string) => ({ accepted: false, reason });
    const settings = yield* settingsService.getSettings.pipe(Effect.option);
    if (Option.isNone(settings)) return refuse("this host's settings can't be read");
    const world = settings.value.worlds[input.world as WorldId];
    if (world === undefined) return refuse(`${environmentLabel} doesn't serve that world`);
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
    const report = yield* local.report();
    if (report.updating === true) return refuse(`${environmentLabel} is updating`);
    // Before the source stops anything: a daemon that can't import fails only after the copy.
    const cannot = yield* worldfsCannotMove(environmentLabel);
    if (cannot !== undefined) return refuse(cannot);
    const project = yield* projects
      .getByWorkspaceRoot(worldProjectRoot(config.baseDir, input.world as WorldId))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project))
      return refuse(`${environmentLabel} has no project for that world yet`);
    const existing = yield* readRow(input.moveId, "target");
    if (existing === undefined) {
      yield* insertRow({
        move_id: input.moveId,
        role: "target",
        thread_id: input.threadId,
        peer_environment_id: input.source.environmentId,
        peer_label: input.source.label,
        root: input.root,
        world: input.world,
        state: "offered",
        detail_json: encodeDetail({
          projectId: project.value.id,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        }),
      });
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
      const file = `${incomingDir(input.moveId)}.tar`;
      const sha256 = yield* sha256File(file).pipe(Effect.orElseSucceed(() => ""));
      if (sha256 !== input.sha256 || NodeFS.statSync(file).size !== input.bytes) {
        yield* setRowState(input.moveId, "target", "failed", "The capsule arrived damaged.");
        return { state: "failed", error: "The capsule arrived damaged." };
      }
      // Before the state reconcile reads, so it never takes this live unpack for a cut-off one.
      running.add(input.moveId);
      yield* setRowState(input.moveId, "target", "unpacking");
      yield* Effect.gen(function* () {
        const dir = incomingDir(input.moveId);
        yield* removeDir(dir);
        yield* makeDir(dir);
        yield* run("ThreadMoves.unpack", "tar", ["-C", dir, "-xf", file]);
        yield* importThreadCapsule(
          row.root,
          dir,
          decodeDetail(row.detail_json).projectId ?? "",
        ).pipe(
          Effect.provide(processContext),
          Effect.mapError((error) => fail(error.message)),
        );
        yield* setRowState(input.moveId, "target", "ready");
      }).pipe(
        Effect.catch((error) =>
          setRowState(input.moveId, "target", "failed", error.message).pipe(
            Effect.andThen(removeDir(incomingDir(input.moveId))),
          ),
        ),
        Effect.ensuring(Effect.sync(() => running.delete(input.moveId))),
        Effect.forkIn(layerScope),
      );
      return { state: "pending" };
    },
  );

  const activate: ThreadMoves["Service"]["activate"] = Effect.fn("ThreadMoves.activate")(
    function* (input) {
      const row = yield* readRow(input.moveId, "target");
      if (row === undefined) return { state: "failed", error: "No such move here." };
      if (row.state === "active") {
        // A restart may have cut off the end of the activation that got here.
        yield* resumeQueue(row.thread_id as ThreadId);
        yield* removeIncoming(row.move_id);
        return { state: "done" };
      }
      if (row.state !== "ready")
        return { state: "failed", error: `The move is ${row.state} here.` };
      if (input.record.threadId !== row.thread_id) {
        return { state: "failed", error: "The record names another thread." };
      }
      const detail = decodeDetail(row.detail_json);
      const residue = yield* readResidue(incomingDir(row.move_id));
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
      const [existing] = yield* sql<{ readonly move_state: string | null }>`
        SELECT json_extract(payload_json, '$.move.state') AS move_state
        FROM orchestration_v2_projection_threads WHERE thread_id = ${row.thread_id}
      `.pipe(Effect.orDie);
      // Only a redirect a move away left may stand here before the import, so a thread that runs
      // here came from an activation a restart cut off. A turn may have added to its rows since.
      if (existing === undefined || existing.move_state === "moved") {
        const imported = yield* importThreadRecord({
          record: input.record,
          projectId: detail.projectId as ProjectId,
          rewritePayload: (payload) => ({ ...payload, move: arrived }),
        }).pipe(Effect.provide(sqlContext), Effect.result);
        if (imported._tag === "Failure") {
          return { state: "failed", error: imported.failure.message };
        }
      }
      yield* copyAttachments(
        row.thread_id,
        NodePath.join(incomingDir(row.move_id), "attachments"),
        config.attachmentsDir,
      );
      yield* writeAttachments(row.thread_id, input.attachments ?? []);
      yield* setRowState(row.move_id, "target", "active");
      // The event that tells clients the thread is here; the rows above already hold it.
      yield* setMove(row.thread_id as ThreadId, arrived);
      yield* resumeQueue(row.thread_id as ThreadId);
      yield* removeIncoming(row.move_id);
      yield* Effect.logInfo("A thread moved here", {
        threadId: row.thread_id,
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
      if (row.state === "scheduled") {
        const blocked = yield* blocker(row.thread_id as ThreadId);
        if (blocked === undefined) {
          yield* startSource(row, "scheduled").pipe(
            Effect.catch((error) =>
              Effect.logWarning("A scheduled move couldn't start", {
                moveId: row.move_id,
                reason: error.message,
              }),
            ),
          );
        } else if (blocked !== "a turn is running") {
          yield* setRowState(row.move_id, "source", "aborted", blocked);
          yield* setMove(row.thread_id as ThreadId, {
            state: "failed",
            moveId: row.move_id,
            environmentId: row.peer_environment_id as EnvironmentId,
            label: row.peer_label,
            error: `The thread couldn't move: ${blocked}.`,
            at: yield* now,
          });
        }
        continue;
      }
      if (row.state === "flipped") {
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
    const shelved = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.move.state') = 'shelved'
    `.pipe(Effect.orDie);
    for (const { thread_id } of shelved) {
      if (!NodeFS.existsSync(shelvedDir(worldThreadKey(thread_id as ThreadId)))) {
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

  const shelve: ThreadMoves["Service"]["shelve"] = Effect.fn("ThreadMoves.shelve")(
    function* (threadId) {
      const { thread } = yield* records(threadId);
      const world = yield* worldOf(thread.worktreePath);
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

  /**
   * Packs settled and archived threads' worlds that sat untouched for days. `ThreadWorlds.ensure`
   * unpacks a shelved world before a turn.
   */
  const shelveSweep = Effect.gen(function* () {
    const snapshot = yield* threads.getShellSnapshot();
    const nowMs = yield* Clock.currentTimeMillis;
    for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
      if (
        shell.worktreePath === null ||
        (shell.move !== undefined && shell.move.state !== "arrived")
      ) {
        continue;
      }
      const settled = shell.archivedAt !== null || shell.settledAt != null;
      if (!settled || !NodeFS.existsSync(shell.worktreePath)) continue;
      const lastMs = Math.max(
        ...[shell.updatedAt, shell.settledAt, shell.archivedAt, shell.latestRunCompletedAt]
          .filter((value) => value != null)
          .map((value) => DateTime.toEpochMillis(value)),
      );
      if (nowMs - lastMs < SHELVE_AFTER_MS) continue;
      // A process the user left running in the thread's terminal keeps the world.
      const terminalBusy = yield* terminals
        .hasActiveSubprocess({ threadId: shell.id })
        .pipe(Effect.orElseSucceed(() => true));
      if (terminalBusy) continue;
      yield* shelve(shell.id).pipe(
        Effect.catch((error) =>
          Effect.logDebug("A thread world stays unshelved", {
            threadId: shell.id,
            reason: error.message,
          }),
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
    // Threads share a world, as a fork does its parent's; the daemon knows it by one key.
    const usersByRoot = new Map<string, Array<ThreadId>>();
    for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
      const root =
        shell.worktreePath === null
          ? undefined
          : threadWorldRoot(config.baseDir, shell.worktreePath);
      if (root !== undefined) usersByRoot.set(root, [...(usersByRoot.get(root) ?? []), shell.id]);
    }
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
      for (const session of current.value.providerSessions) {
        if (yield* sessions.isLive(session.id)) return true;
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
    blocker: (threadId) => blocker(threadId),
    offer,
    receive,
    unpack,
    activate,
    discard,
  } satisfies ThreadMoves["Service"];
});

export const layer = Layer.effect(ThreadMoves, make).pipe(Layer.provide(ProcessRunner.layer));

/**
 * Moves idle world threads off a host that stays full (patches/capsules.md), so their next turns run
 * where there is room. A message that arrives during such a move waits and goes along, as with any
 * move; the threads it picks have been quiet for an hour.
 */
export const layerRebalance = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const moves = yield* ThreadMoves;
    const local = yield* LocalPlacement.LocalPlacement;
    const placement = yield* Placement.Placement;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const terminals = yield* TerminalManager.TerminalManager;
    const self = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    const sql = yield* SqlClient.SqlClient;
    const fullChecks = yield* Ref.make(0);
    // Threads a check while this host stays full already asked about, so the next check asks others.
    const asked = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());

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
      const nowMs = yield* Clock.currentTimeMillis;
      const snapshot = yield* threads.getShellSnapshot({ unsettledOnly: true });
      const all = rebalanceCandidates(snapshot.threads, nowMs, (worktreePath) =>
        isInWorlds(config.baseDir, worktreePath),
      );
      const before = yield* Ref.get(asked);
      const unasked = all.filter((shell) => !before.has(shell.id));
      // Every thread had its turn: start over.
      if (unasked.length === 0) yield* Ref.set(asked, new Set());
      const candidates = unasked.length === 0 ? all : unasked;
      // The thread's own move record fades from it an hour after a later run starts; its rows don't.
      const movedRecently = (threadId: ThreadId) =>
        sql<{ readonly at: string | null }>`
          SELECT MAX(updated_at) AS at FROM capsule_moves WHERE thread_id = ${threadId}
        `.pipe(
          Effect.map(([row]) => row?.at != null && nowMs - Date.parse(row.at) < AFTER_MOVE_MS),
          Effect.orElseSucceed(() => true),
        );
      // A move resumes the thread's queue, which would start runs the user held with Stop.
      const queued = (threadId: ThreadId) =>
        threads
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.some((run) => run.status === "queued")));
      // The move stops what runs in the world: another thread's turns, such as a side chat's parent's,
      // or a program the user left running in the thread's terminal.
      const inUse = Effect.fn("ThreadMoves.rebalanceInUse")(
        function* (shell: (typeof candidates)[number]) {
          const root = shell.worktreePath;
          if (root === null || (yield* terminals.hasActiveSubprocess({ threadId: shell.id }))) {
            return true;
          }
          const sharing = yield* threads.getShellSnapshot({ worktreePath: root });
          return sharesWorld(shell, sharing.threads);
        },
        Effect.orElseSucceed(() => true),
      );
      let probed = 0;
      for (const shell of candidates) {
        if (probed >= CANDIDATES_PER_CHECK) return;
        if ((yield* queued(shell.id)) || (yield* movedRecently(shell.id))) continue;
        if (yield* inUse(shell)) continue;
        probed++;
        yield* Ref.update(asked, (ids) => new Set(ids).add(shell.id));
        // Hosts that take moved threads of its world over a full-access link.
        const targets = yield* moves.targets(shell.id);
        if (targets.blocked !== null || !targets.targets.some((target) => target.admissible)) {
          continue;
        }
        const preview = yield* placement
          .preview({
            projectId: shell.projectId,
            instanceId: shell.providerInstanceId,
            workspaceStrategy: { type: "root" },
            hasContext: false,
            mayClone: false,
            runtimeMode: "full-access",
            // This host is full by its own measure, though this thread's project may fit here.
            refused: new Map([[self, full]]),
            excluded: new Map(
              targets.targets.flatMap((target) =>
                target.admissible ? [] : [[target.environmentId, target.note ?? "takes no moves"]],
              ),
            ),
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (preview === null || preview.wait || preview.environmentId === self) continue;
        if (!targets.targets.some((target) => target.environmentId === preview.environmentId)) {
          continue;
        }
        // The user may have queued and held a message while the hosts were asked.
        if (yield* queued(shell.id)) continue;
        const moved = yield* moves
          .move({ threadId: shell.id, environmentId: preview.environmentId, reason: full })
          .pipe(Effect.option);
        if (Option.isSome(moved)) {
          yield* Effect.logInfo("Moving an idle thread off a full host", {
            threadId: shell.id,
            to: preview.label,
          });
          yield* Ref.set(asked, new Set());
          return yield* Ref.set(fullChecks, 0);
        }
      }
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("Rebalance check failed", { cause })));

    yield* forkParked(
      Effect.sleep(REBALANCE_INTERVAL).pipe(
        Effect.andThen(rebalance.pipe(Effect.repeat(Schedule.spaced(REBALANCE_INTERVAL)))),
      ),
    );
  }),
);
