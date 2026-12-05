import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as ForgeRawFile from "./ForgeRawFile.ts";

const output = (stdout: string, stderr: string, code: number): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

/** A gt signed in to git.example.dev whose raw endpoint answers `raw`. */
const gtLayer = (raw: ProcessRunner.ProcessRunOutput, calls: Array<ReadonlyArray<string>>) =>
  ForgeRawFile.layer.pipe(
    Layer.provide(
      Layer.succeed(
        ProcessRunner.ProcessRunner,
        ProcessRunner.ProcessRunner.of({
          run: (input) => {
            calls.push([input.command, ...(input.args ?? [])]);
            if (input.command !== "gt") return Effect.die(`unexpected ${input.command}`);
            return Effect.succeed(
              input.args?.[0] === "auth"
                ? output('[{"host":"https://git.example.dev"}]', "", 0)
                : raw,
            );
          },
        }),
      ),
    ),
  );

describe("ForgeRawFile", () => {
  it.effect("reads a Gitea file through the gt login for its host", () => {
    const calls: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const forge = yield* ForgeRawFile.ForgeRawFile;
      const text = yield* forge.read({
        repo: "git.example.dev/owner/name",
        ref: "main",
        path: "docs/a b.md",
      });
      assert.strictEqual(text, "file body\n");
      assert.deepStrictEqual(calls.at(-1), [
        "gt",
        "api",
        "--include",
        "--host",
        "https://git.example.dev",
        "https://git.example.dev/api/v1/repos/owner/name/raw/docs/a%20b.md?ref=main",
      ]);
    }).pipe(Effect.provide(gtLayer(output("file body\n", "HTTP/2.0 200 OK\n", 0), calls)));
  });

  it.effect("reports the status gt printed for a failed read", () =>
    Effect.gen(function* () {
      const forge = yield* ForgeRawFile.ForgeRawFile;
      const error = yield* forge
        .read({ repo: "git.example.dev/owner/name", ref: "main", path: "missing.md" })
        .pipe(Effect.flip);
      assert.strictEqual(error.command, "gt");
      assert.strictEqual(error.httpStatus, 404);
    }).pipe(Effect.provide(gtLayer(output("", "HTTP/2.0 404 Not Found\n", 1), []))),
  );
});
