import { RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { nothingWakesThread } from "./threadWakes.logic";

const idleShell: Parameters<typeof nothingWakesThread>[0] = {
  archivedAt: null,
  settledAt: null,
  settledOverride: null,
  snoozedUntil: null,
  pendingBackgroundTasks: [],
  hasActionableProposedPlan: false,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  interactionMode: "default",
  latestRun: null,
  runtime: null,
  remoteWorking: false,
  limitRecovery: null,
};

describe("nothingWakesThread", () => {
  it("is true for an open, idle thread with no wait and no automation", () => {
    expect(nothingWakesThread(idleShell, [])).toBe(true);
  });

  it("is false while a pull request watch is open", () => {
    const watching = {
      ...idleShell,
      pendingBackgroundTasks: [
        { taskId: "pr:git.example/a/b#323", kind: "monitor" as const, awaited: true as const },
      ],
    };
    expect(nothingWakesThread(watching, [])).toBe(false);
  });

  it("counts only enabled automations bound to the thread", () => {
    expect(nothingWakesThread(idleShell, [{ enabled: true }])).toBe(false);
    expect(nothingWakesThread(idleShell, [{ enabled: false }])).toBe(true);
  });

  it("is false while a usage-limit auto-resume is armed", () => {
    const resuming = {
      ...idleShell,
      limitRecovery: {
        runId: RunId.make("run:1"),
        resetAt: "2026-12-04T12:00:00.000Z",
        autoResume: true,
      },
    };
    expect(nothingWakesThread(resuming, [])).toBe(false);
  });

  it("is false once the thread is settled", () => {
    expect(nothingWakesThread({ ...idleShell, settledAt: "2026-12-04T10:00:00.000Z" }, [])).toBe(
      false,
    );
  });
});
