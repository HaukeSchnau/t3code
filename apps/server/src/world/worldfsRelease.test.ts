import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { fakeWorldfsDaemon } from "./WorldfsClient.testkit.ts";
import { worldfsBehind } from "./worldfsRelease.ts";

const behind = (stats: Record<string, unknown>, environment: Record<string, string> = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* fakeWorldfsDaemon({ ok: true, ...stats });
      return yield* worldfsBehind("dev-hauke").pipe(
        Effect.provideService(HostProcess.Environment, { ...environment, WORLDFS_SOCKET: socket }),
      );
    }),
  );

it.effect("names a worldfs daemon from another release before a capsule step meets it", () =>
  Effect.gen(function* () {
    // dev-hauke on 4 Dec: the daemon waited 12 hours on busy threads to take the capsule build.
    const waiting = {
      revision: "hqa472a1rdf5",
      upgrade: { revision: "ka1gwki1d72a", since: "2026-12-03T22:30:55Z", waitingFor: ["t3-a"] },
    };
    assert.equal(
      yield* behind(waiting, { T3CODE_WORLDFS_REVISION: "ka1gwki1d72a" }),
      "worldfs on dev-hauke runs build hqa472a1rdf5, not the one this T3 release ships (ka1gwki1d72a). It updates itself once 1 thread that still runs is idle.",
    );
    assert.isUndefined(
      yield* behind(
        { revision: "ka1gwki1d72a", upgrade: null },
        { T3CODE_WORLDFS_REVISION: "ka1gwki1d72a" },
      ),
    );
    // Without the release's revision, as in a dev server, a pending upgrade is the sign.
    assert.include(yield* behind(waiting), "runs build hqa472a1rdf5");
    assert.isUndefined(yield* behind({ revision: "dev", upgrade: null }));
    assert.equal(
      yield* worldfsBehind("dev-hauke").pipe(
        Effect.provideService(HostProcess.Environment, { WORLDFS_SOCKET: "/nonexistent/worldfs" }),
      ),
      "worldfs on dev-hauke does not answer.",
    );
  }),
);
