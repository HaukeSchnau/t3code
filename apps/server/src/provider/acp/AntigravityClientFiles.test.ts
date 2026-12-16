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
      // Swap the folder after resolving the request and before the descriptor is opened.
      const racing: FileSystem.FileSystem = {
        ...fileSystem,
        realPath: (file) =>
          fileSystem
            .realPath(file)
            .pipe(
              Effect.tap(() =>
                file === workspace
                  ? fileSystem
                      .rename(notes, path.join(root, "swapped"))
                      .pipe(Effect.andThen(fileSystem.symlink(outside, notes)))
                  : Effect.void,
              ),
            ),
      };
      assert.equal(
        yield* read(racing),
        `Path '${path.join(notes, "a.txt")}' is outside the session workspace.`,
      );
    }),
  );
});
