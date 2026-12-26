import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import {
  applyTerminalMetadataStreamEvent,
  selectRunningSubprocessTerminalIds,
} from "@t3tools/client-runtime/state/terminal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  attachedTerminalSessionAtom,
  runningTerminalIdsForThreadAtom,
  selectKnownTerminalSessions,
} from "./terminalSessions";

const attachCalls = vi.hoisted(() => [] as unknown[]);
const metadataAtom = await vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return Atom.make<AsyncResult.AsyncResult<ReadonlyArray<TerminalSummary>>>(
    AsyncResult.initial(true),
  );
});
vi.mock("./terminal", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    terminalEnvironment: {
      attach: (request: unknown) => {
        attachCalls.push(request);
        return Atom.make(AsyncResult.initial(true));
      },
      metadata: () => metadataAtom,
    },
  };
});
vi.mock("./session", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const granted = Atom.make(AsyncResult.success({}));
  return {
    environmentSession: { sessionStateAtom: () => granted },
    sessionHasScope: () => true,
    useEnvironmentScope: () => true,
  };
});

const environmentA = EnvironmentId.make("environment-a");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

function summary(
  threadId: string,
  terminalId: string,
  changes: Partial<TerminalSummary> = {},
): TerminalSummary {
  return {
    threadId,
    terminalId,
    cwd: "/repo",
    worktreePath: null,
    status: "running",
    pid: 123,
    exitCode: null,
    exitSignal: null,
    hasRunningSubprocess: true,
    label: "Terminal",
    updatedAt: "2026-09-04T00:00:00.000Z",
    ...changes,
  };
}

describe("selectKnownTerminalSessions", () => {
  it("changes only the affected group and preserves earlier snapshots", () => {
    const first = summary(threadA, "terminal-1");
    const second = summary(threadA, "terminal-2");
    const other = summary(threadB, "terminal-1");
    const metadata = [first, second, other];
    const beforeA = selectKnownTerminalSessions(metadata, environmentA, threadA);
    const beforeB = selectKnownTerminalSessions(metadata, environmentA, threadB);
    Object.freeze(beforeA);
    Object.freeze(beforeB);
    const exited = {
      ...second,
      status: "exited" as const,
      pid: null,
      exitCode: 0,
      hasRunningSubprocess: false,
      label: "Finished",
      updatedAt: "2026-09-04T00:00:01.000Z",
    };
    const next = [first, other, exited];
    const afterA = selectKnownTerminalSessions(next, environmentA, threadA);
    expect(selectKnownTerminalSessions(next, environmentA, threadB)).toBe(beforeB);
    expect(afterA).not.toBe(beforeA);
    expect(afterA[0]).toBe(beforeA[0]);
    expect(afterA[1]?.state).toMatchObject({
      status: "exited",
      hasRunningSubprocess: false,
      summary: { label: "Finished", pid: null, exitCode: 0 },
    });
    expect(selectRunningSubprocessTerminalIds(afterA)).toEqual(["terminal-1"]);
    expect(beforeA[1]?.state).toMatchObject({
      status: "running",
      hasRunningSubprocess: true,
      summary: { label: "Terminal", pid: 123 },
    });
    expect(selectKnownTerminalSessions(metadata, environmentA, threadA)).toBe(beforeA);

    const renamed = [first, exited, { ...other, label: "Renamed" }];
    expect(selectKnownTerminalSessions(renamed, environmentA, threadA)).toBe(afterA);
    expect(
      selectKnownTerminalSessions(renamed, environmentA, threadB)[0]?.state.summary?.label,
    ).toBe("Renamed");
    expect(selectKnownTerminalSessions([other], environmentA, threadA)).toEqual([]);
    expect(selectKnownTerminalSessions([other], environmentA, threadB)).toBe(beforeB);
  });
});

describe("attachedTerminalSessionAtom", () => {
  it("notifies only the terminal whose metadata changed", () => {
    const registry = AtomRegistry.make();
    try {
      const terminals = [threadA, threadB].flatMap((threadId) => [
        summary(threadId, "terminal-1", { hasRunningSubprocess: false }),
        summary(threadId, "terminal-2", { hasRunningSubprocess: false }),
      ]);
      let metadata: ReadonlyArray<TerminalSummary> = terminals;
      registry.set(metadataAtom, AsyncResult.success(metadata));
      const atomFor = (terminal: TerminalSummary) =>
        attachedTerminalSessionAtom(environmentA, {
          threadId: ThreadId.make(terminal.threadId),
          terminalId: terminal.terminalId,
          cwd: "/repo",
          cols: 80,
          rows: 24,
        });
      const notifications = terminals.map(() => 0);
      terminals.forEach((terminal, index) => {
        registry.subscribe(atomFor(terminal), () => notifications[index]!++, { immediate: true });
      });
      notifications.fill(0);

      const target = terminals[0]!;
      for (let step = 1; step <= 4; step += 1) {
        metadata = applyTerminalMetadataStreamEvent(metadata, {
          type: "upsert",
          terminal: {
            ...target,
            hasRunningSubprocess: step % 2 === 1,
            updatedAt: `2026-09-04T00:00:0${step}.000Z`,
          },
        });
        registry.set(metadataAtom, AsyncResult.success(metadata));
      }

      expect(notifications).toEqual([4, 0, 0, 0]);
      expect(registry.get(atomFor(target)).hasRunningSubprocess).toBe(false);
    } finally {
      registry.dispose();
    }
  });
});

describe("runningTerminalIdsForThreadAtom", () => {
  it("preserves array identity when another thread's terminals change", () => {
    const registry = AtomRegistry.make();
    const atomA = runningTerminalIdsForThreadAtom(environmentA, threadA);
    const atomB = runningTerminalIdsForThreadAtom(environmentA, threadB);
    const first = summary(threadA, "terminal-1", { hasRunningSubprocess: true });
    const other = summary(threadB, "terminal-2", { hasRunningSubprocess: false });

    registry.set(metadataAtom, AsyncResult.success([first, other]));
    const beforeA = registry.get(atomA);
    expect(beforeA).toEqual(["terminal-1"]);
    expect(registry.get(atomB)).toEqual([]);

    const notifiedA: unknown[] = [];
    const unsubscribe = registry.subscribe(atomA, (value) => notifiedA.push(value));

    registry.set(
      metadataAtom,
      AsyncResult.success([first, { ...other, hasRunningSubprocess: true }]),
    );
    expect(registry.get(atomB)).toEqual(["terminal-2"]);
    expect(registry.get(atomA)).toBe(beforeA);
    expect(notifiedA).toEqual([]);

    registry.set(
      metadataAtom,
      AsyncResult.success([
        { ...first, hasRunningSubprocess: false },
        { ...other, hasRunningSubprocess: true },
      ]),
    );
    expect(registry.get(atomA)).toEqual([]);
    expect(notifiedA).toHaveLength(1);
    unsubscribe();
  });
});
