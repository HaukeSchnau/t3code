import { worldRepositoryNamespace } from "@t3tools/contracts/world";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { worldfsRequest, worldfsSocketPath } from "./WorldfsClient.ts";

/** Where infra keeps every world's repositories (patches/worldfs.md), when the daemon can't say. */
const WORLDS_CACHE = "/var/lib/worlds";

// A daemon that is upgrading answers once its new process starts; the fallback serves meanwhile.
const CACHE_ROOT_TIMEOUT_MS = 1000;

const decodeDaemonCache = Schema.decodeUnknownOption(Schema.Struct({ cache: Schema.String }));

/** The cache the worldfs daemon serves, or `WORLDS_CACHE` when it doesn't answer or name one. */
export const worldsCacheRoot = Effect.gen(function* () {
  const socket = worldfsSocketPath(yield* HostProcess.Environment);
  return yield* worldfsRequest(socket, { method: "stats" }, CACHE_ROOT_TIMEOUT_MS).pipe(
    Effect.map((stats) =>
      Option.match(decodeDaemonCache(stats), {
        onNone: () => WORLDS_CACHE,
        // The daemon runs on Linux only.
        onSome: ({ cache }) => (cache.startsWith("/") ? cache : WORLDS_CACHE),
      }),
    ),
    Effect.orElseSucceed(() => WORLDS_CACHE),
  );
}).pipe(Effect.withSpan("WorldCatalog.cacheRoot"));

/** A world's `catalog.json`: every repository in the world and its local mirror. */
export const decodeWorldCatalog = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      repos: Schema.Array(Schema.Struct({ name: Schema.String, mirror: Schema.String })),
    }),
  ),
);

/** The repository namespaces each world's catalog holds. A world without a catalog is left out. */
export const readWorldNamespaces = Effect.fn("WorldCatalog.readNamespaces")(function* (
  worlds: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const namespaces: Record<string, ReadonlyArray<string>> = {};
  if (worlds.length === 0) return namespaces;
  const cache = yield* worldsCacheRoot;
  for (const world of worlds) {
    const catalog = Option.getOrUndefined(
      decodeWorldCatalog(
        yield* fs
          .readFileString(path.join(cache, world, "catalog.json"))
          .pipe(Effect.orElseSucceed(() => "")),
      ),
    );
    if (catalog === undefined) continue;
    namespaces[world] = [
      ...new Set(catalog.repos.map((repo) => worldRepositoryNamespace(repo.name))),
    ].sort();
  }
  return namespaces;
});
