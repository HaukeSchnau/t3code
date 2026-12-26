import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type { CapsuleResidue } from "./ThreadWorldLauncher.ts";
import { fakeWorldfsDaemon } from "./WorldfsClient.testkit.ts";
import { stopWorldsForRelease, worldfsCannotMove } from "./worldfsRelease.ts";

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

const residue = {
  devServer: {
    kind: "process",
    unit: "agent-command-1.scope",
    command: "pnpm dev",
    ports: [5173],
    thread: "parent",
  },
  preview: { kind: "service", name: "preview", url: "https://preview.example.dev" },
} as const;

it.effect(
  "a forced release restart stops each world worldfs waits on once, vouches for it, and tells its threads what ran",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-06T12:00:00.000Z"));
        const [parent, fork, other, broken, elsewhere] = [
          "parent",
          "fork",
          "other",
          "broken",
          "elsewhere",
        ].map((id) => ThreadId.make(id));
        const requests: Array<Readonly<Record<string, unknown>>> = [];
        let vouches = 0;
        const socket = yield* fakeWorldfsDaemon((request) => {
          requests.push(request);
          // t3-x is a thread of no world this T3 knows, such as another server's.
          const waitingFor =
            request.idle === undefined ? ["t3-a", "t3-b", "t3-e", "t3-x"] : ["t3-x"];
          // A catalog poll holds the first vouch past the daemon's wait.
          const checked = request.idle === undefined || (vouches += 1) > 1;
          return {
            ok: true,
            checked,
            upgrade: { revision: "next", since: "2026-12-06T11:00:00Z", waitingFor },
          };
        });
        const keys: Record<string, string> = {
          "/w/a": "t3-a",
          "/w/b": "t3-b",
          "/w/c": "t3-c",
          "/w/e": "t3-e",
        };
        const stops: Array<string> = [];
        const stopped = new Map<ThreadId, ReadonlyArray<CapsuleResidue>>();
        yield* stopWorldsForRelease({
          usersByRoot: new Map([
            // The fork shares its parent's world; the dev server names the parent.
            ["/w/a", [parent!, fork!]],
            // Nothing ran here but agent-exec's own helpers.
            ["/w/b", [other!]],
            ["/w/e", [broken!]],
            // The upgrade doesn't wait on this one.
            ["/w/c", [elsewhere!]],
          ]),
          keyOf: (root) => Effect.succeed(keys[root]),
          stop: (root) =>
            Effect.sync(() => stops.push(root)).pipe(
              Effect.andThen(
                root === "/w/a"
                  ? Effect.succeed([residue.devServer, residue.preview])
                  : root === "/w/e"
                    ? Effect.fail("agent-exec: systemctl timed out")
                    : Effect.succeed([]),
              ),
            ),
          record: (threadId, entries) => Effect.sync(() => void stopped.set(threadId, entries)),
        }).pipe(Effect.provideService(HostProcess.Environment, { WORLDFS_SOCKET: socket }));

        assert.sameMembers(stops, ["/w/a", "/w/b", "/w/e"]);
        // The world that failed to stop still runs, so T3 vouches only for the others.
        const vouch = {
          method: "upgrade",
          idle: ["t3-a", "t3-b"],
          since: Date.parse("2026-12-06T12:00:00.000Z"),
          stopped: true,
        };
        // An unchecked answer is asked again until the daemon confirms it.
        assert.deepEqual(requests, [{ method: "upgrade" }, vouch, vouch]);
        assert.deepEqual(
          stopped,
          new Map([
            [parent!, [residue.devServer, residue.preview]],
            [fork!, [residue.preview]],
          ]),
        );
      }),
    ),
);

it.effect("leaves every world running when worldfs can't say what its upgrade waits on", () =>
  Effect.gen(function* () {
    const follow = (answer: Record<string, unknown> | undefined) =>
      Effect.scoped(
        Effect.gen(function* () {
          let stops = 0;
          let threads = 0;
          const socket =
            answer === undefined ? "/nonexistent/worldfs" : yield* fakeWorldfsDaemon(answer);
          yield* stopWorldsForRelease({
            usersByRoot: new Map([["/w/a", [ThreadId.make("a")]]]),
            keyOf: () => Effect.succeed("t3-a"),
            stop: () => Effect.sync(() => (stops += 1)).pipe(Effect.as([residue.preview])),
            record: () => Effect.sync(() => void (threads += 1)),
          }).pipe(Effect.provideService(HostProcess.Environment, { WORLDFS_SOCKET: socket }));
          return { stops, threads };
        }),
      );
    const untouched = { stops: 0, threads: 0 };
    // A daemon from before vouching, one that runs its release already, and none at all.
    assert.deepEqual(
      yield* follow({ ok: false, error: { code: "invalid", message: 'unknown method "upgrade"' } }),
      untouched,
    );
    assert.deepEqual(yield* follow({ ok: true, checked: true }), untouched);
    // One that answers with its last poll's list, as the build before forced upgrades does.
    assert.deepEqual(
      yield* follow({
        ok: true,
        upgrade: { revision: "next", since: "2026-12-06T11:00:00Z", waitingFor: ["t3-a"] },
      }),
      untouched,
    );
    assert.deepEqual(yield* follow(undefined), untouched);
  }),
);
