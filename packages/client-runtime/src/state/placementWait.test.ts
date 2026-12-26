import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import { type ThreadPlacement, type ThreadRoomWait } from "@t3tools/contracts/placement";
import { placementWaitOf } from "./placementWait.ts";

const placement: ThreadPlacement = {
  decidedBy: { environmentId: EnvironmentId.make("tower"), label: "tower" },
  environmentId: EnvironmentId.make("dev-hauke"),
  label: "dev-hauke",
  reason: "no machine has room",
  candidates: [],
  decidedAt: "2026-11-24T12:00:00.000Z",
  waitingSince: "2026-11-24T12:00:00.000Z",
};

const roomWait: ThreadRoomWait = {
  runId: RunId.make("run-1"),
  since: "2026-12-14T12:00:00.000Z",
  label: "srv-2",
  reason: "has 0.9 GiB free for agents, 1.4 per thread",
};

const runtime = (status: string, activeRunId: string | null = "run-1") =>
  ({ status, activeRunId: activeRunId === null ? null : RunId.make(activeRunId) }) as never;

describe("placementWaitOf", () => {
  it("shows the wait while its run prepares, and cancels that run", () => {
    // The shell's runtime is its active run, and a queued follow-up never is one.
    expect(placementWaitOf({ placement, roomWait: null, runtime: runtime("preparing") })).toEqual({
      label: "dev-hauke",
      reason: "no machine has room",
      cancelRunId: "run-1",
    });
    expect(placementWaitOf({ placement, roomWait: null, runtime: runtime("running") })).toBeNull();
    expect(
      placementWaitOf({
        placement: { ...placement, waitingSince: null },
        roomWait: null,
        runtime: runtime("preparing"),
      }),
    ).toBeNull();
  });

  it("shows a run's wait for memory only while that run waits to start", () => {
    expect(placementWaitOf({ placement: null, roomWait, runtime: runtime("starting") })).toEqual({
      label: "srv-2",
      reason: "has 0.9 GiB free for agents, 1.4 per thread",
      cancelRunId: "run-1",
    });
    // Admitted, or a later run is active: the record is stale until the server clears it.
    expect(placementWaitOf({ placement: null, roomWait, runtime: runtime("running") })).toBeNull();
    expect(
      placementWaitOf({ placement: null, roomWait, runtime: runtime("starting", "run-2") }),
    ).toBeNull();
  });
});
