import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { readWorldNamespaces } from "./worldCatalog.ts";
import { fakeWorldfsDaemon } from "./WorldfsClient.testkit.ts";

const catalog = (...names: ReadonlyArray<string>) =>
  JSON.stringify({ repos: names.map((name) => ({ name, mirror: `/mirrors/${name}.git` })) });

const catalogs = (files: Record<string, string>) =>
  Layer.mergeAll(
    FileSystem.layerNoop({ readFileString: (path) => Effect.succeed(files[path] ?? "") }),
    Path.layer,
  );

it.effect("reads each world's repository namespaces from its catalog", () =>
  Effect.gen(function* () {
    // A world this machine has no catalog for yet is left out.
    assert.deepEqual(yield* readWorldNamespaces(["schnau", "buildlinx"]), {
      schnau: ["git.schnau.dev/schnau", "github.com/haukeschnau"],
    });
  }).pipe(
    Effect.provide(
      catalogs({
        "/var/lib/worlds/schnau/catalog.json": catalog(
          "git.schnau.dev/schnau/t3code",
          "git.schnau.dev/schnau/calder",
          "github.com/HaukeSchnau/hopwatch",
        ),
      }),
    ),
    // No daemon answers, so the catalogs come from infra's usual cache.
    Effect.provideService(HostProcess.Environment, {
      WORLDFS_SOCKET: "/nonexistent/worldfs/ctl.sock",
    }),
  ),
);

it.effect("reads the catalogs in the cache the worldfs daemon serves", () =>
  Effect.gen(function* () {
    const socket = yield* fakeWorldfsDaemon({ ok: true, revision: "dev", cache: "/srv/worlds" });
    assert.deepEqual(
      yield* readWorldNamespaces(["schnau"]).pipe(
        Effect.provide(
          catalogs({
            "/srv/worlds/schnau/catalog.json": catalog("git.schnau.dev/schnau/t3code"),
            "/var/lib/worlds/schnau/catalog.json": catalog("github.com/elsewhere/repo"),
          }),
        ),
        Effect.provideService(HostProcess.Environment, { WORLDFS_SOCKET: socket }),
      ),
      { schnau: ["git.schnau.dev/schnau"] },
    );
  }).pipe(Effect.scoped),
);
