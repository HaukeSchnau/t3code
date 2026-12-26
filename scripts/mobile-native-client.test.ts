import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { developmentClientId } from "./lib/mobile-app-ids.ts";
import { loadRepoEnv } from "./lib/public-config.ts";
import {
  installedBinary,
  NativeClientError,
  nativeBuildMode,
  resolveArtifact,
  reusedDerivedData,
} from "./mobile-native-client.ts";

const fingerprint = "b".repeat(40);
// No PATH and no shared cache: a build or Blacksmith dispatch that slips through fails fast.
const isolatedHome = (environment: Record<string, string> = {}, marker = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "native-client-home-" });
    if (marker) {
      yield* fs.makeDirectory(path.join(home, ".config/t3-task-cache"), { recursive: true });
      yield* fs.writeFileString(path.join(home, ".config/t3-task-cache/remote-only"), "");
    }
    const env = { HOME: home, PATH: "", T3_NATIVE_CLIENT_CACHE: "off", ...environment };
    return { fs, path, home, env };
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer))(
  "remote-only builds",
  (it) => {
    it.effect("the marker wins over T3_NATIVE_CLIENT_BUILD=local", () =>
      Effect.gen(function* () {
        const mode = (environment: Record<string, string>, marker: boolean) =>
          isolatedHome(environment, marker).pipe(
            Effect.flatMap(({ home, env }) =>
              nativeBuildMode(home).pipe(Effect.provideService(HostProcess.Environment, env)),
            ),
            Effect.map((result) => result.mode),
          );
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "local" }, true), "remote");
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "remote" }, false), "remote");
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "local" }, false), "local");
        assert.strictEqual(yield* mode({}, false), "default");
      }),
    );

    it.effect("keeps local builds off if the marker cannot be checked", () =>
      Effect.gen(function* () {
        const { home, env, fs, path } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "local" });
        yield* fs.writeFileString(path.join(home, ".config"), "not a directory");
        const result = yield* nativeBuildMode(home).pipe(
          Effect.provideService(HostProcess.Environment, env),
        );
        assert.strictEqual(result.mode, "remote");
      }),
    );

    it.effect("fails with next steps instead of building after a miss", () =>
      Effect.gen(function* () {
        const { env, home } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "local" }, true);
        const error = yield* resolveArtifact(home, "android", "arm64-v8a", fingerprint).pipe(
          Effect.provideService(HostProcess.Environment, env),
          Effect.flip,
        );
        assert.instanceOf(error, NativeClientError);
        assert.include(error.message, "never builds one (~/.config/t3-task-cache/remote-only");
        assert.include(error.message, "bash infra/task-cache/install.sh");
        assert.include(error.message, "vp run mobile:install android --prepare --abi arm64-v8a");
      }),
    );

    it.effect("still uses a client that is already cached here", () =>
      Effect.gen(function* () {
        const { fs, path, env, home } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "remote" });
        const directory = path.join(
          home,
          ".cache/t3code/native-clients/artifacts/android/development-x86_64",
          fingerprint,
        );
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "app-debug.apk"), "apk");
        const artifact = yield* resolveArtifact(home, "android", "x86_64", fingerprint).pipe(
          Effect.provideService(HostProcess.Environment, env),
        );
        assert.strictEqual(artifact.source, "local");
      }),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("installedBinary", (it) => {
  it.effect("finds the iOS dev client under the fork's bundle id", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const app = yield* fs.makeTempDirectoryScoped({ prefix: "T3CodeDev.app-" });
      yield* fs.writeFileString(path.join(app, "Info.plist"), "plist");
      const run = (_command: string, args: ReadonlyArray<string>) =>
        Effect.succeed(
          args[1] === "listapps" ? `"${developmentClientId("ios", loadRepoEnv())}" = {};` : app,
        );

      const binary = yield* installedBinary("ios", "simulator", run);

      assert.match(binary ?? "", /^[a-f0-9]{64}$/);
    }),
  );
});

it.layer(NodeServices.layer)("reusedDerivedData", (it) => {
  it.effect("keeps one key's DerivedData in a cache and removes other keys'", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cache = yield* fs.makeTempDirectoryScoped({ prefix: "native-client-cache-" });
      const old = path.join(cache, "xcode-derived-data", "T3CodeDev-Debug-arm64-26A1-24A1");
      yield* fs.makeDirectory(path.join(old, "Build"), { recursive: true });
      const first = yield* reusedDerivedData(cache, "T3CodeDev-Debug-arm64-27A266a-24A434");
      yield* fs.makeDirectory(path.join(first, "Build"), { recursive: true });

      assert.strictEqual(
        yield* reusedDerivedData(cache, "T3CodeDev-Debug-arm64-27A266a-24A434"),
        first,
      );
      assert.isTrue(yield* fs.exists(path.join(first, "Build")));
      assert.deepStrictEqual(yield* fs.readDirectory(path.join(cache, "xcode-derived-data")), [
        "T3CodeDev-Debug-arm64-27A266a-24A434",
      ]);
    }).pipe(Effect.scoped),
  );
});
