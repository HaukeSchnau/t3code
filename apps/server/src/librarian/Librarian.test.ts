import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerSettings from "../serverSettings.ts";
import * as ForgeRawFile from "./ForgeRawFile.ts";
import * as Librarian from "./Librarian.ts";

const REPO = "git.example.com/acme/app";
const COMMIT = "0123456789abcdef";

/** A zoekt webserver holding one repository whose files map to their indexed content. */
const zoekt = (files: Record<string, string>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const body = JSON.parse(
        new TextDecoder().decode(
          request.body._tag === "Uint8Array" ? request.body.body : undefined,
        ),
      ) as { Q: string };
      const json = (value: unknown) => HttpClientResponse.fromWeb(request, Response.json(value));
      if (request.url.startsWith("http://down"))
        return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));
      // Headers arrive, the body never does.
      if (request.url.startsWith("http://stall"))
        return HttpClientResponse.fromWeb(request, new Response(new ReadableStream()));
      if (request.url.endsWith("/api/list"))
        return json({ List: { Repos: [{ Repository: { Name: REPO } }] } });
      // The `file:` argument as zoekt unquotes it, an RE2 anchored on the path.
      const fileRegex = /file:"((?:[^"\\]|\\.)*)"/.exec(body.Q)?.[1]?.replace(/\\(.)/g, "$1");
      const path = Object.keys(files).find((name) => new RegExp(fileRegex ?? "$^").test(name));
      return json({
        Result: {
          FileCount: path ? 1 : 0,
          MatchCount: path ? 1 : 0,
          FilesSkipped: 0,
          ShardsSkipped: 0,
          Files: path
            ? [
                {
                  FileName: path,
                  Repository: REPO,
                  Version: COMMIT,
                  Content: Buffer.from(files[path]!).toString("base64"),
                },
              ]
            : null,
        },
      });
    }),
  );

/** The `worlds` setting with each world's Librarian at `url`. */
const worldSettings = (worlds: ReadonlyArray<{ world: string; url: string }>) =>
  Object.fromEntries(
    worlds.map(({ world, url }) => [
      world,
      { title: world, path: `/worlds/${world}`, mounts: [], librarianUrl: url },
    ]),
  );

const run = <A, E>(
  files: Record<string, string>,
  use: (
    librarian: Librarian.Librarian["Service"],
  ) => Effect.Effect<A, E, ServerSettings.ServerSettingsService>,
  worlds = [{ world: "acme", url: "http://index:6070/" }],
) => {
  const forgeReads: Array<{ repo: string; ref: string; path: string }> = [];
  const layer = Layer.mergeAll(
    ServerSettings.layerTest({ worlds: worldSettings(worlds) }),
    Layer.succeed(HttpClient.HttpClient, zoekt(files)),
    Layer.succeed(
      ForgeRawFile.ForgeRawFile,
      ForgeRawFile.ForgeRawFile.of({
        read: (input) => {
          forgeReads.push(input);
          return Effect.succeed("from the forge\nline 2\n");
        },
      }),
    ),
  );
  return Librarian.make.pipe(
    Effect.flatMap(use),
    Effect.provide(layer),
    Effect.map((value) => ({ value, forgeReads })),
  );
};

describe("Librarian.readFile", () => {
  it.effect(
    "reads indexed files from zoekt and the rest from the forge at the indexed commit",
    () =>
      Effect.gen(function* () {
        const files = {
          "src/small.ts": "one\ntwo\nthree\n",
          "vendor/huge.c": "NOT-INDEXED: exceeds the maximum size limit",
          "logo.png": "NOT-INDEXED: contains binary content",
          "notes.md": "NOT-INDEXED: contains binary content, says this note\n",
        };

        const indexed = yield* run(files, (librarian) =>
          librarian.readFile({ file: `${REPO}/src/small.ts`, offset: 2, limit: 1 }),
        );
        expect(indexed.value).toMatchObject({
          source: "index",
          world: "acme",
          commit: COMMIT,
          content: "two",
          startLine: 2,
          endLine: 2,
          totalLines: 3,
        });
        expect(indexed.forgeReads).toEqual([]);

        const skipped = yield* run(files, (librarian) =>
          librarian.readFile({ file: `${REPO}/vendor/huge.c` }),
        );
        expect(skipped.value).toMatchObject({ source: "forge", content: "from the forge\nline 2" });
        expect(skipped.forgeReads).toEqual([{ repo: REPO, ref: COMMIT, path: "vendor/huge.c" }]);

        const binary = yield* run(files, (librarian) =>
          librarian.readFile({ file: `${REPO}/logo.png` }).pipe(Effect.flip),
        );
        expect(binary.value).toMatchObject({
          _tag: "LibrarianFileNotFoundError",
          reason: "binary",
        });
        expect(binary.forgeReads).toEqual([]);

        // Only zoekt's exact placeholder marks a skipped file.
        const note = yield* run(files, (librarian) =>
          librarian.readFile({ file: `${REPO}/notes.md` }),
        );
        expect(note.value).toMatchObject({ source: "index", totalLines: 1 });

        // A world that does not answer must not hide a file another world holds.
        const oneWorldDown = yield* run(
          files,
          (librarian) => librarian.readFile({ file: `${REPO}/src/small.ts` }),
          [
            { world: "down", url: "http://down:6070" },
            { world: "acme", url: "http://index:6070" },
          ],
        );
        expect(oneWorldDown.value).toMatchObject({ world: "acme", content: "one\ntwo\nthree" });
        const listedWithOneDown = yield* run(files, (librarian) => librarian.listRepos({}), [
          { world: "down", url: "http://down:6070" },
          { world: "acme", url: "http://index:6070" },
        ]);
        expect(listedWithOneDown.value).toEqual({
          worlds: [{ world: "acme", repos: [REPO] }],
          unreachableWorlds: ["down"],
        });

        const unknownRepo = yield* run(files, (librarian) =>
          librarian.readFile({ file: "git.example.com/acme/other/x.ts" }).pipe(Effect.flip),
        );
        expect(unknownRepo.value).toMatchObject({ reason: "no-repo" });
      }),
  );
});

describe("Librarian requests", () => {
  it.effect("reach the index the settings name at the time of the call", () =>
    Effect.gen(function* () {
      const listed = yield* run(
        {},
        (librarian) =>
          Effect.gen(function* () {
            const settings = yield* ServerSettings.ServerSettingsService;
            const before = yield* librarian.listRepos({}).pipe(Effect.flip);
            yield* settings.updateSettings({
              worlds: worldSettings([{ world: "acme", url: "http://index:6070" }]),
            });
            return { before, after: yield* librarian.listRepos({}) };
          }),
        [{ world: "acme", url: "http://down:6070" }],
      );
      expect(listed.value.before).toMatchObject({ _tag: "LibrarianUnavailableError" });
      expect(listed.value.after).toEqual({ worlds: [{ world: "acme", repos: [REPO] }] });
    }),
  );

  it.effect("give up on a world that stalls after its headers", () =>
    Effect.gen(function* () {
      const fiber = yield* run({}, (librarian) => librarian.listRepos({}).pipe(Effect.flip), [
        { world: "stall", url: "http://stall:6070" },
      ]).pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      const { value } = yield* Fiber.join(fiber);
      expect(value).toMatchObject({ _tag: "LibrarianUnavailableError", world: "stall" });
    }),
  );
});
