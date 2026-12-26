import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState, ShellSyncError } from "./shell.ts";
import {
  projectEnvironmentConnectionFreshness,
  projectEnvironmentConnectionProgress,
  projectEnvironmentSnapshotFreshness,
  retryRemainingMs,
} from "./connectionFreshness.ts";

const SNAPSHOT: OrchestrationV2ShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 42,
  projects: [],
  threads: [],
  archivedThreads: [],
};

function connectionState(
  overrides: Partial<SupervisorConnectionState> = {},
): SupervisorConnectionState {
  return {
    desired: true,
    network: "online",
    phase: "connecting",
    stage: "preparing",
    attempt: 1,
    generation: 0,
    lastFailure: null,
    retryAt: null,
    refusedRouteIds: [],
    ...overrides,
  };
}

function shellState(
  status: EnvironmentShellState["status"],
  snapshot: Option.Option<OrchestrationV2ShellSnapshot>,
  error = Option.none<ShellSyncError>(),
): EnvironmentShellState {
  return { ...EMPTY_SHELL_STATE, status, snapshot, error };
}

describe("connection freshness projection", () => {
  it("projects every connection phase without changing attempt ownership", () => {
    const transient = new ConnectionTransientError({
      reason: "transport",
      detail: "Socket closed.",
      traceId: "trace-retry",
    });
    const blocked = new ConnectionBlockedError({
      reason: "authentication",
      detail: "Sign in again.",
    });

    expect(
      projectEnvironmentConnectionProgress(
        connectionState({
          desired: false,
          phase: "available",
          stage: null,
          attempt: 0,
        }),
      ),
    ).toEqual({
      phase: "available",
      stage: "idle",
      attempt: 0,
      generation: 0,
      failure: null,
    });
    expect(
      projectEnvironmentConnectionProgress(
        connectionState({ network: "offline", phase: "offline", stage: null, attempt: 2 }),
      ),
    ).toMatchObject({
      phase: "offline",
      stage: "waiting-for-network",
      attempt: 2,
    });
    expect(
      projectEnvironmentConnectionProgress(
        connectionState({ stage: "opening", attempt: 2, lastFailure: transient }),
      ),
    ).toEqual({
      phase: "reconnecting",
      stage: "opening",
      attempt: 2,
      generation: 0,
      failure: {
        reason: "transport",
        message: "Socket closed.",
        traceId: "trace-retry",
      },
    });
    expect(
      projectEnvironmentConnectionProgress(
        connectionState({
          phase: "connected",
          stage: null,
          attempt: 2,
          generation: 2,
        }),
      ),
    ).toEqual({
      phase: "connected",
      stage: "ready",
      attempt: 2,
      generation: 2,
      failure: null,
    });
    expect(
      projectEnvironmentConnectionProgress(
        connectionState({ phase: "blocked", stage: null, lastFailure: blocked }),
      ),
    ).toMatchObject({
      phase: "error",
      stage: "blocked",
      failure: { reason: "authentication", message: "Sign in again.", traceId: null },
    });
  });

  it("exposes retryAt unchanged and derives only observation-time remaining duration", () => {
    const projected = projectEnvironmentConnectionProgress(
      connectionState({
        phase: "backoff",
        stage: null,
        attempt: 3,
        generation: 2,
        lastFailure: new ConnectionTransientError({
          reason: "timeout",
          detail: "Timed out.",
        }),
        retryAt: 10_000,
      }),
    );

    expect(projected).toMatchObject({
      phase: "reconnecting",
      stage: "waiting-to-retry",
      retryAt: 10_000,
    });
    expect(retryRemainingMs(projected, 7_500)).toBe(2_500);
    expect(retryRemainingMs(projected, 10_500)).toBe(0);
    expect(retryRemainingMs(projectEnvironmentConnectionProgress(connectionState()), 0)).toBeNull();
  });

  it("keeps the snapshot sequence across freshness states", () => {
    const identity = { contentSequence: SNAPSHOT.snapshotSequence };

    expect(projectEnvironmentSnapshotFreshness(shellState("empty", Option.none()))).toEqual({
      status: "empty",
      snapshot: null,
      error: null,
    });
    expect(
      projectEnvironmentSnapshotFreshness(shellState("cached", Option.some(SNAPSHOT))),
    ).toEqual({ status: "cached", snapshot: identity, error: null });
    expect(
      projectEnvironmentSnapshotFreshness(shellState("synchronizing", Option.some(SNAPSHOT))),
    ).toEqual({ status: "synchronizing", snapshot: identity, error: null });
    expect(projectEnvironmentSnapshotFreshness(shellState("synchronizing", Option.none()))).toEqual(
      { status: "synchronizing", snapshot: null, error: null },
    );
    expect(projectEnvironmentSnapshotFreshness(shellState("live", Option.some(SNAPSHOT)))).toEqual({
      status: "live",
      snapshot: identity,
      error: null,
    });
  });

  it("keeps connection and snapshot freshness independent", () => {
    const projected = projectEnvironmentConnectionFreshness(
      connectionState({ phase: "connected", stage: null, generation: 1 }),
      shellState(
        "cached",
        Option.some(SNAPSHOT),
        Option.some(new ShellSyncError({ cause: new Error("stream failed") })),
      ),
    );

    expect(projected.connection.phase).toBe("connected");
    expect(projected.snapshot).toEqual({
      status: "cached",
      snapshot: { contentSequence: 42 },
      error: "Could not synchronize environment data.",
    });
  });

  it("downgrades an asynchronously retained live shell when the connection is not ready", () => {
    const transient = new ConnectionTransientError({
      reason: "transport",
      detail: "Socket closed.",
    });
    const blocked = new ConnectionBlockedError({
      reason: "authentication",
      detail: "Sign in again.",
    });
    const disconnectedStates: ReadonlyArray<SupervisorConnectionState> = [
      connectionState(),
      connectionState({
        desired: false,
        phase: "available",
        stage: null,
        attempt: 0,
      }),
      connectionState({
        network: "offline",
        phase: "offline",
        stage: null,
      }),
      connectionState({
        phase: "backoff",
        stage: null,
        lastFailure: transient,
        retryAt: 10_000,
      }),
      connectionState({ phase: "blocked", stage: null, lastFailure: blocked }),
    ];

    for (const state of disconnectedStates) {
      const projected = projectEnvironmentConnectionFreshness(
        state,
        shellState("live", Option.some(SNAPSHOT)),
      );
      expect(projected.snapshot).toEqual({
        status: "cached",
        snapshot: { contentSequence: 42 },
        error: null,
      });
    }

    expect(() =>
      projectEnvironmentConnectionFreshness(
        connectionState({
          desired: false,
          phase: "available",
          stage: null,
          attempt: 0,
        }),
        shellState("live", Option.none()),
      ),
    ).toThrow("live shell lacks a snapshot");
  });

  it("describes the embedded content sequence without claiming the private replay cursor", () => {
    // A cursor-only shell frame can advance makeEnvironmentShellState's private
    // lastSequence to 43 while leaving its published content snapshot at 42.
    const projected = projectEnvironmentSnapshotFreshness(
      shellState("live", Option.some(SNAPSHOT)),
    );

    expect(projected.snapshot).toMatchObject({ contentSequence: 42 });
    expect(projected.snapshot).not.toHaveProperty("sequence");
  });

  it("projects the retry wait after a live session dropped without a failure", () => {
    // The supervisor does not count a lost live session as a failed connection.
    expect(
      projectEnvironmentConnectionProgress(
        connectionState({ phase: "backoff", stage: null, attempt: 1, retryAt: 10_000 }),
      ),
    ).toEqual({
      phase: "reconnecting",
      stage: "waiting-to-retry",
      attempt: 1,
      generation: 0,
      retryAt: 10_000,
      failure: null,
    });
  });

  it("projects a reconnect that runs while the device reports offline", () => {
    // A wanted connection treats the offline report as a hint, so it replaces a
    // session that stopped answering without waiting for the network to return.
    for (const state of [
      connectionState({ network: "offline" }),
      connectionState({ network: "offline", phase: "backoff", stage: null, retryAt: 10_000 }),
    ]) {
      expect(projectEnvironmentConnectionProgress(state)).toEqual(
        projectEnvironmentConnectionProgress({ ...state, network: "unknown" }),
      );
    }
  });

  it("rejects impossible nullable source combinations instead of publishing invalid unions", () => {
    expect(() =>
      projectEnvironmentConnectionProgress(
        connectionState({ phase: "backoff", stage: null, retryAt: null }),
      ),
    ).toThrow("backoff connection lacks an exclusive retry time");
    expect(() =>
      projectEnvironmentConnectionProgress(
        connectionState({ phase: "blocked", stage: null, lastFailure: null }),
      ),
    ).toThrow("blocked connection has no failure");
    expect(() => projectEnvironmentSnapshotFreshness(shellState("cached", Option.none()))).toThrow(
      "cached shell has no snapshot",
    );
    expect(() =>
      projectEnvironmentSnapshotFreshness(
        shellState(
          "live",
          Option.some(SNAPSHOT),
          Option.some(new ShellSyncError({ cause: new Error("stale") })),
        ),
      ),
    ).toThrow("live shell lacks a snapshot or carries a stale error");
  });

  it("rejects invalid failure tags, desired/network relationships, and attempts", () => {
    const transient = new ConnectionTransientError({
      reason: "transport",
      detail: "Socket closed.",
    });
    const blocked = new ConnectionBlockedError({
      reason: "authentication",
      detail: "Sign in again.",
    });

    expect(() =>
      projectEnvironmentConnectionProgress(
        connectionState({
          phase: "backoff",
          stage: null,
          lastFailure: blocked,
          retryAt: 10_000,
        }),
      ),
    ).toThrow("backoff connection carries a blocked failure");
    expect(() =>
      projectEnvironmentConnectionProgress(
        connectionState({ phase: "blocked", stage: null, lastFailure: transient }),
      ),
    ).toThrow("blocked connection carries a transient failure");

    const invalidRelationships: ReadonlyArray<SupervisorConnectionState> = [
      connectionState({ desired: true, phase: "available", stage: null, attempt: 0 }),
      connectionState({ network: "online", phase: "offline", stage: null }),
      connectionState({ desired: false }),
    ];
    for (const state of invalidRelationships) {
      expect(() => projectEnvironmentConnectionProgress(state)).toThrow(
        "Invalid connection freshness projection source",
      );
    }

    for (const phase of ["connecting", "backoff", "connected", "blocked"] as const) {
      const state = connectionState({
        phase,
        stage: phase === "connecting" ? "preparing" : null,
        attempt: 0,
        lastFailure: phase === "backoff" ? transient : phase === "blocked" ? blocked : null,
        retryAt: phase === "backoff" ? 10_000 : null,
      });
      expect(() => projectEnvironmentConnectionProgress(state)).toThrow(
        `${phase} connection has a non-positive attempt`,
      );
    }

    const activeStates: ReadonlyArray<SupervisorConnectionState> = [
      connectionState(),
      connectionState({
        phase: "backoff",
        stage: null,
        lastFailure: transient,
        retryAt: 10_000,
      }),
      connectionState({ phase: "connected", stage: null }),
      connectionState({ phase: "blocked", stage: null, lastFailure: blocked }),
    ];
    for (const state of activeStates) {
      expect(() => projectEnvironmentConnectionProgress({ ...state, desired: false })).toThrow(
        `${state.phase} connection is not desired`,
      );
    }
  });
});
