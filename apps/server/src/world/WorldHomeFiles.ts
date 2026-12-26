import {
  WorldHomeFileError,
  type WorldKeepHomeFileInput,
  type WorldListInput,
  type WorldListResult,
} from "@t3tools/contracts/world";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import { WorldThreadHooks } from "./WorldThreadHooks.ts";

/** Moves files a thread world wrote over the host's home into the host's own home, and lists Task Worlds. */
export class WorldHomeFiles extends Context.Service<
  WorldHomeFiles,
  {
    /** Copies the thread's version of `~/<path>` into the host's home. */
    readonly keep: (input: WorldKeepHomeFileInput) => Effect.Effect<void, WorldHomeFileError>;
    /** Lists existing Collaborative Task Worlds on this host for an area. */
    readonly list: (input: WorldListInput) => Effect.Effect<WorldListResult, WorldHomeFileError>;
  }
>()("t3/world/WorldHomeFiles") {}

const make = Effect.gen(function* () {
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const worlds = yield* WorldThreadHooks;
  const vcsStatus = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

  const keep = Effect.fn("WorldHomeFiles.keep")(function* (input: WorldKeepHomeFileInput) {
    const thread = yield* threads.findThread(input.threadId).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning(`Could not read thread ${input.threadId}.`, { cause }),
      ),
      Effect.mapError(
        () => new WorldHomeFileError({ message: `Could not read thread ${input.threadId}.` }),
      ),
    );
    if (thread === null || thread.deletedAt !== null) {
      return yield* new WorldHomeFileError({ message: `Thread ${input.threadId} was not found.` });
    }
    const cwd = thread.worktreePath;
    if (cwd === null) {
      return yield* new WorldHomeFileError({ message: "This thread has no thread world." });
    }
    yield* worlds
      .keepHomeFile({ cwd, path: input.path })
      .pipe(Effect.mapError((message) => new WorldHomeFileError({ message })));
    // The thread's status lists its home changes, so every client drops the kept one.
    yield* vcsStatus.refreshLocalStatus(cwd).pipe(
      Effect.asVoid,
      Effect.catch((cause) =>
        Effect.logWarning("Kept a home file, but could not refresh the thread's status", {
          threadId: input.threadId,
          cause,
        }),
      ),
    );
  });

  const list = Effect.fn("WorldHomeFiles.list")(function* (input: WorldListInput) {
    const listed = yield* worlds.listTaskWorlds(input.area);
    return { worlds: listed };
  });

  return WorldHomeFiles.of({ keep, list });
});

export const layer = Layer.effect(WorldHomeFiles, make);
