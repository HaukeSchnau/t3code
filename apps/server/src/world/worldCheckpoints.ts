/**
 * Checkpoints of a thread world's checkouts (patches/worlds.md). They are Git refs in the world's
 * mirrors, which outlive both a checkout that worldfs closes and the thread world itself.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import {
  checkpointRefForScopeOrdinal,
  checkpointRefPrefixForScope,
  repositoryScopeName,
} from "../orchestration-v2/CheckpointService.ts";
import type { WorldCheckout } from "./worldStatus.ts";

const scopeIdOf = (threadId: ThreadId, worldPath: string) =>
  Effect.flatMap(IdAllocator.IdAllocatorV2, (ids) =>
    ids.allocate.checkpointScope({ threadId, name: repositoryScopeName(worldPath) }),
  );

/**
 * A repo checked out during run `ordinal` had no folder when the run began, so it has no baseline:
 * its first turn would show nothing. The commit worldfs checked out is how the run found it.
 */
export const writeCheckoutBaselines = Effect.fn("WorldCheckpoints.writeBaselines")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly checkouts: ReadonlyArray<WorldCheckout>;
    readonly ordinal: number;
    readonly requestedAt: DateTime.Utc;
  }) {
    const store = yield* CheckpointStore.CheckpointStore;
    const since = DateTime.toEpochMillis(input.requestedAt);
    yield* Effect.forEach(
      input.checkouts.filter(
        (checkout) => checkout.checkedOutAt !== null && checkout.checkedOutAt >= since,
      ),
      (checkout) =>
        Effect.gen(function* () {
          const checkpointRef = yield* checkpointRefForScopeOrdinal({
            scopeId: yield* scopeIdOf(input.threadId, checkout.worldPath),
            ordinalWithinScope: input.ordinal - 1,
          });
          if (yield* store.hasCheckpointRef({ cwd: checkout.path, checkpointRef })) return;
          yield* store.captureHeadCheckpoint({
            cwd: checkout.path,
            checkpointRef,
            head: checkout.version,
            seenAt: Math.floor(checkout.checkedOutAt! / 1000),
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("A world checkout starts its turn without a baseline", {
              path: checkout.path,
              cause,
            }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  },
);

/** The ref prefixes the repository scopes of these threads write for these world paths. */
export const checkpointRefPrefixes = Effect.fn("WorldCheckpoints.refPrefixes")(function* (input: {
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly worldPath: string;
}) {
  return yield* Effect.forEach(input.threadIds, (threadId) =>
    Effect.flatMap(scopeIdOf(threadId, input.worldPath), checkpointRefPrefixForScope),
  );
});

/**
 * A folder whose `.git` names a world's mirror, so Git reads a closed checkout's checkpoints from
 * it. It lies in the worlds folder, where checkpoints use the Git driver, beside the world projects.
 */
export const mirrorAnchor = Effect.fn("WorldCheckpoints.mirrorAnchor")(function* (input: {
  readonly baseDir: string;
  readonly world: string;
  readonly repo: string;
  readonly mirror: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const anchor = path.join(input.baseDir, "worlds", ".mirrors", input.world, input.repo);
  const gitFile = `gitdir: ${input.mirror}\n`;
  const current = yield* fileSystem
    .readFileString(path.join(anchor, ".git"))
    .pipe(Effect.orElseSucceed(() => ""));
  if (current !== gitFile) {
    yield* fileSystem.makeDirectory(anchor, { recursive: true });
    yield* fileSystem.writeFileString(path.join(anchor, ".git"), gitFile);
  }
  return anchor;
});
