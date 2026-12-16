import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readAntigravityClientTextFile } from "./AntigravityClientFiles.ts";

it.layer(NodeServices.layer)("AntigravityClientFiles", (it) => {
  it.effect("refuses a file the agent swapped in after the workspace check", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-files-" });
      const workspace = path.join(root, "workspace");
      const notes = path.join(workspace, "notes");
      const outside = path.join(root, "outside");
      yield* fileSystem.makeDirectory(notes, { recursive: true });
      yield* fileSystem.makeDirectory(outside);
      yield* fileSystem.writeFileString(path.join(notes, "a.txt"), "inside");
      yield* fileSystem.writeFileString(path.join(outside, "a.txt"), "secret");
      const read = (racing: FileSystem.FileSystem) =>
        readAntigravityClientTextFile({
          fileSystem: racing,
          path,
          cwd: workspace,
          allowedRoots: [workspace],
          request: { sessionId: "session", path: path.join(notes, "a.txt") },
        }).pipe(Effect.match({ onFailure: (e) => e.message, onSuccess: (r) => r.content }));

      assert.equal(yield* read(fileSystem), "inside");
      // The agent puts a link in place of the folder while T3 opens the file, then restores it.
      const swapped = path.join(root, "swapped");
      const whileSwapped = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          yield* fileSystem.rename(notes, swapped);
          yield* fileSystem.symlink(outside, notes);
          return yield* effect;
        }).pipe(
          Effect.ensuring(
            fileSystem
              .remove(notes)
              .pipe(Effect.andThen(fileSystem.rename(swapped, notes)), Effect.orDie),
          ),
        );
      const racing: FileSystem.FileSystem = {
        ...fileSystem,
        open: (file, options) => whileSwapped(fileSystem.open(file, options)),
        readFile: (file) => whileSwapped(fileSystem.readFile(file)),
      };
      assert.equal(
        yield* read(racing),
        `Path '${path.join(notes, "a.txt")}' is outside the session workspace.`,
      );
    }),
  );
});
