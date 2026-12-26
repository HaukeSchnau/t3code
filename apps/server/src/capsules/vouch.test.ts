import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { idleWorldKeys } from "./vouch.ts";

it.effect("vouches for a shared world only when none of its threads runs anything", () =>
  Effect.gen(function* () {
    const [parent, fork, other, elsewhere] = ["parent", "fork", "other", "elsewhere"].map((id) =>
      ThreadId.make(id),
    );
    const keys: Record<string, string> = { "/w/a": "t3-a", "/w/b": "t3-b", "/w/c": "t3-c" };
    const idle = yield* idleWorldKeys(
      new Set(["t3-a", "t3-b"]),
      new Map([
        // The fork shares its parent's world and still has a live session.
        ["/w/a", [parent!, fork!]],
        ["/w/b", [other!]],
        // Not among the worlds the upgrade waits on.
        ["/w/c", [elsewhere!]],
      ]),
      (root) => Effect.succeed(keys[root]),
      (threadId) => Effect.succeed(threadId === fork),
    );
    assert.deepEqual(idle, ["t3-b"]);
  }),
);
