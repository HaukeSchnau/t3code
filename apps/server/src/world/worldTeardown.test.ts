// @effect-diagnostics nodeBuiltinImport:off -- agent-exec state directory fixtures.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { WorldThreadRepo, WorldThreadStatus } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { rootsWithPrivateState } from "../project/SeparateProjectRegistry.ts";
import {
  rootsToForget,
  SETTLED_STATE_KEPT_MS,
  teardownDecision,
  WORLD_QUIET_MS,
} from "./worldTeardown.ts";

const NOW = 1_800_000_000_000;
const LONG_AGO = NOW - WORLD_QUIET_MS - 1;

const repo = (overrides: Partial<WorldThreadRepo> = {}): WorldThreadRepo => ({
  repo: "git.buildlinx.io/cloud/frontend",
  dir: "Repos/cloud/frontend",
  checkedOut: true,
  dirty: 0,
  commits: 0,
  branches: [],
  lostOnTeardown: false,
  ...overrides,
});

const status = (repos: ReadonlyArray<WorldThreadRepo>): WorldThreadStatus => ({
  world: "buildlinx",
  path: "/home/haukeschnau/Buildlinx",
  available: true,
  repos,
  refusals: [],
});

const decide = (overrides: Partial<Parameters<typeof teardownDecision>[0]> = {}) =>
  teardownDecision({
    nowMs: NOW,
    createdMs: LONG_AGO,
    threads: [{ active: false, lastActivityMs: LONG_AGO }],
    status: status([repo()]),
    looseFiles: [],
    ...overrides,
  });

describe("teardownDecision", () => {
  it("tears down a quiet settled thread world whose work every remote has", () => {
    expect(decide()).toEqual({ teardown: true });
  });

  it("tears down the world of a deleted thread once it is quiet", () => {
    expect(decide({ threads: [] })).toEqual({ teardown: true });
  });

  it("keeps a world any thread still uses", () => {
    expect(
      decide({
        threads: [
          { active: false, lastActivityMs: LONG_AGO },
          { active: true, lastActivityMs: LONG_AGO },
        ],
      }),
    ).toMatchObject({ teardown: false });
  });

  it("keeps a world whose thread settled less than 6 hours ago, so its session can still resume", () => {
    expect(
      decide({ threads: [{ active: false, lastActivityMs: NOW - WORLD_QUIET_MS + 1 }] }),
    ).toMatchObject({ teardown: false });
  });

  it("keeps a just-created world no thread names yet", () => {
    expect(decide({ threads: [], createdMs: NOW - 60_000 })).toMatchObject({ teardown: false });
  });

  it.each([
    ["dirty files", repo({ dirty: 2, lostOnTeardown: true })],
    ["commits only the thread has", repo({ commits: 1, lostOnTeardown: true })],
    ["an unreadable repo", repo({ error: "git status failed", lostOnTeardown: true })],
  ])("keeps a world with %s", (_, held) => {
    expect(decide({ status: status([repo({ repo: "a" }), held]) })).toEqual({
      teardown: false,
      reason: `work no remote has in ${held.repo}`,
    });
  });

  it("tears down when only shared mirror branches are unpushed, since they outlive the world", () => {
    expect(
      decide({ status: status([repo({ branches: [{ name: "fix/x", commits: 3 }] })]) }),
    ).toEqual({ teardown: true });
  });

  it("keeps a world while the daemon can't be asked", () => {
    expect(decide({ status: undefined })).toMatchObject({ teardown: false });
    expect(
      decide({ status: { ...status([]), available: false, message: "not running" } }),
    ).toMatchObject({ teardown: false });
  });

  it("keeps a world with files outside its repos", () => {
    expect(decide({ looseFiles: ["notes.md"] })).toEqual({
      teardown: false,
      reason: "files outside the world's repos: notes.md",
    });
  });
});

describe("rootsToForget", () => {
  const forget = (overrides: Partial<Parameters<typeof rootsToForget>[0]> = {}) =>
    rootsToForget({
      nowMs: NOW,
      candidates: ["/worlds/w/deleted"],
      users: new Map(),
      hasState: () => true,
      onDisk: () => false,
      ...overrides,
    });
  const namedBy = (...threads: ReadonlyArray<{ active: boolean; lastActivityMs: number }>) =>
    new Map([["/worlds/w/deleted", threads]]);

  it("forgets the state of a deleted thread's world once it is torn down", () => {
    expect(forget()).toEqual(["/worlds/w/deleted"]);
  });

  it("forgets the state of a torn-down world whose threads settled three days ago", () => {
    const settledLongAgo = { active: false, lastActivityMs: NOW - SETTLED_STATE_KEPT_MS - 1 };
    expect(forget({ users: namedBy(settledLongAgo) })).toEqual(["/worlds/w/deleted"]);
  });

  it("keeps the state while a thread that names the world can still resume in it", () => {
    expect(forget({ users: namedBy({ active: true, lastActivityMs: 0 }) })).toEqual([]);
    // Torn down after six quiet hours, but a resume within three days keeps its session.
    expect(forget({ users: namedBy({ active: false, lastActivityMs: LONG_AGO }) })).toEqual([]);
  });

  it("waits while the world is still on disk", () => {
    expect(forget({ onDisk: () => true })).toEqual([]);
  });

  it("asks agent-exec once per root that still has state, however many threads name it", () => {
    expect(forget({ candidates: ["/worlds/w/deleted", "/worlds/w/deleted"] })).toEqual([
      "/worlds/w/deleted",
    ]);
    expect(forget({ hasState: () => false })).toEqual([]);
  });

  it("forgets a resumed thread's new state once it settles, though the old state went before", () => {
    const base = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-forget-")),
    );
    try {
      const root = NodePath.join(base, "worlds", "w", "resumed");
      NodeFS.mkdirSync(NodePath.dirname(root), { recursive: true });
      const id = NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 20);
      const state = NodePath.join(base, "state");
      const environment = NodePath.join(state, "environments", id);
      // Each sweep reads agent-exec's state afresh, as ThreadWorlds' forgetStale does.
      const sweep = (lastActivityMs: number) =>
        forget({
          nowMs: lastActivityMs + SETTLED_STATE_KEPT_MS,
          candidates: [root],
          users: new Map([[root, [{ active: false, lastActivityMs }]]]),
          hasState: (candidate) => rootsWithPrivateState([candidate], state).has(candidate),
        });

      NodeFS.mkdirSync(environment, { recursive: true });
      expect(sweep(NOW)).toEqual([root]);
      NodeFS.rmSync(environment, { recursive: true });
      expect(sweep(NOW)).toEqual([]);
      // The thread resumed, settled and removed its clean world between two sweeps.
      NodeFS.mkdirSync(environment, { recursive: true });
      expect(sweep(NOW + SETTLED_STATE_KEPT_MS)).toEqual([root]);
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
    }
  });
});
