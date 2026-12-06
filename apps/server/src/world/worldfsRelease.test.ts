import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { fakeWorldfsDaemon } from "./WorldfsClient.testkit.ts";
import { worldfsCannotMove } from "./worldfsRelease.ts";

const cannotMove = (response: Record<string, unknown>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* fakeWorldfsDaemon(response);
      return yield* worldfsCannotMove("tower").pipe(
        Effect.provideService(HostProcess.Environment, { WORLDFS_SOCKET: socket }),
      );
    }),
  );

it.effect("lets any worldfs that knows the capsule methods take part in a move", () =>
  Effect.gen(function* () {
    // An import of a thread the daemon doesn't have changes nothing and shows it can import.
    assert.isUndefined(
      yield* cannotMove({ ok: false, error: { code: "unknown-thread", message: "no thread" } }),
    );
    assert.equal(
      yield* cannotMove({
        ok: false,
        error: { code: "invalid", message: 'unknown method "import"' },
      }),
      "worldfs on tower runs a build from before capsules; it updates itself once none of its threads runs",
    );
    assert.equal(
      yield* worldfsCannotMove("tower").pipe(
        Effect.provideService(HostProcess.Environment, { WORLDFS_SOCKET: "/nonexistent/worldfs" }),
      ),
      "worldfs on tower does not answer",
    );
  }),
);
