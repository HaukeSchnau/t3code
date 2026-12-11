// @effect-diagnostics nodeBuiltinImport:off -- agent-exec state directory fixtures.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { forgetStaleWorldState } from "./worldStateForget.ts";
import { SETTLED_STATE_KEPT_MS, type WorldThreadUse } from "./worldTeardown.ts";

it.effect("forgets a resumed thread's new private state, though its old state went before", () =>
  Effect.gen(function* () {
    const base = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-forget-")),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(base, { recursive: true, force: true })),
    );
    const root = NodePath.join(base, "worlds", "w", "t3-resumed");
    NodeFS.mkdirSync(NodePath.dirname(root), { recursive: true });
    const stateDirectory = NodePath.join(base, "state");
    const id = NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 20);
    const environment = NodePath.join(stateDirectory, "environments", id);
    const kept = Duration.millis(SETTLED_STATE_KEPT_MS);

    let thread: WorldThreadUse = { active: false, lastActivityMs: 0 };
    const asked: Array<string> = [];
    const sweep = forgetStaleWorldState({
      roots: [],
      threadsByRoot: Effect.sync(() => new Map([[root, [thread]]])),
      stateDirectory,
      forget: (roots) =>
        Effect.sync(() => {
          asked.push(...roots);
          NodeFS.rmSync(environment, { recursive: true, force: true });
          return {
            outcomes: Object.fromEntries(roots.map((each) => [each, "removed" as const])),
            errors: "",
          };
        }),
    });

    NodeFS.mkdirSync(environment, { recursive: true });
    yield* TestClock.adjust(kept);
    yield* sweep;
    yield* sweep;
    expect(asked).toEqual([root]);

    // Between two sweeps the thread resumed, settled and removed its clean world.
    NodeFS.mkdirSync(environment, { recursive: true });
    thread = { active: false, lastActivityMs: SETTLED_STATE_KEPT_MS };
    yield* sweep;
    expect(asked).toEqual([root]);
    yield* TestClock.adjust(kept);
    yield* sweep;
    expect(asked).toEqual([root, root]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
