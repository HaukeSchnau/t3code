// @effect-diagnostics nodeBuiltinImport:off -- thread worlds are host directories.
import * as NodeFS from "node:fs";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { rootsWithPrivateState } from "../project/SeparateProjectRegistry.ts";
import { withWorkspaceRemovalReservation } from "../workspace/workspaceLease.ts";
import { rootsToForget, stateExpired, type WorldThreadUse } from "./worldTeardown.ts";

type Forgotten = "removed" | "absent" | "registered" | "failed";

/**
 * One sweep's removal of the private state of every torn-down root whose threads won't resume
 * soon. It keeps nothing between sweeps: a thread that resumes puts new state on disk, and the
 * next sweep finds it there.
 */
export const forgetStaleWorldState = Effect.fn("ThreadWorlds.forgetStale")(function* <
  ReadError extends { readonly message: string },
  ForgetError extends { readonly message: string },
  R,
>(input: {
  /** The roots deleted threads name and the roots this sweep tore down. */
  readonly roots: ReadonlyArray<string>;
  /** The threads that aren't deleted, archived ones included, by the root they name. */
  readonly threadsByRoot: Effect.Effect<
    ReadonlyMap<string, ReadonlyArray<WorldThreadUse>>,
    ReadError,
    R
  >;
  /** agent-exec's state directory, when not the default. */
  readonly stateDirectory: string | undefined;
  /** `agent-exec forget-state`. */
  readonly forget: (
    roots: ReadonlyArray<string>,
  ) => Effect.Effect<
    { readonly outcomes: { readonly [root: string]: Forgotten }; readonly errors: string },
    ForgetError,
    R
  >;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const usersByRoot = yield* input.threadsByRoot;
  const candidates = [...input.roots, ...usersByRoot.keys()];
  const withState = rootsWithPrivateState(candidates, input.stateDirectory);
  const due = rootsToForget({
    nowMs: DateTime.toEpochMillis(yield* DateTime.now),
    candidates,
    users: usersByRoot,
    hasState: (root) => withState.has(root),
    onDisk: (root) => NodeFS.existsSync(root),
  });
  for (const root of due) {
    // Turn startup in any workspace under the root waits for this, so no thread resumes
    // between the second look and forget-state.
    const outcome = yield* withWorkspaceRemovalReservation(
      fileSystem,
      path,
      root,
      Effect.gen(function* () {
        // Every thread again: a side chat started meanwhile names the root without a turn.
        const uses = (yield* input.threadsByRoot).get(root) ?? [];
        if (
          NodeFS.existsSync(root) ||
          !stateExpired(DateTime.toEpochMillis(yield* DateTime.now), uses)
        ) {
          return undefined;
        }
        const { outcomes, errors } = yield* input.forget([root]);
        if (errors !== "") {
          yield* Effect.logWarning("A torn-down thread world keeps its private state", {
            root,
            reason: errors,
          });
        }
        return outcomes[root];
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("A torn-down thread world keeps its private state", {
          root,
          reason: error.message,
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (outcome === "removed") {
      yield* Effect.logInfo("Removed the private state of a torn-down thread world", { root });
    }
  }
});
