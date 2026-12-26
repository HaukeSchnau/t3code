import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { type CommandBuilder, projectionOf } from "../testkit/story/ThreadCommands.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

// A process death: its producer can't tell whether the turn caused it.
const outOfMemory = {
  class: "transport_error",
  message: "Killed: out of memory.",
  code: "oom_kill",
  retryable: null,
} as const;

// Fork (patches/run-endings.md): a run that dies is resumed once, or lands in Needs you.
describe("Fork: Run Endings", () => {
  const story = Story.make({ name: "run-endings", continueThreadsAfterServerUpdate: true });
  const continuingOff = Story.make({
    name: "run-endings-off",
    continueThreadsAfterServerUpdate: false,
  });

  const failedRunAsks = (p: OrchestrationV2ThreadProjection) =>
    (p.thread.asks ?? []).filter((ask) => ask.failedRun !== undefined);

  it.effect("resumes a run that died once, telling the agent what failed and to check", () => {
    const t1 = Thread.ref("run-died");
    return story(
      Story.runningTurn(t1, "run the migration"),
      Story.emit(Provider.turnFailed(t1, outOfMemory)),

      Story.turnStarts(t1, /\(T3 Code reported: Killed: out of memory\.\)/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed"]),
      Story.projection(t1, (p) => {
        const resume = p.messages.at(-1);
        assert.include(resume?.text, "Check what that turn actually finished");
        assert.include(resume?.text, "Before you repeat one that changes state");
        assert.deepEqual(failedRunAsks(p), []);
      }),
    );
  });

  it.effect("puts a run that fails again after its resume in Needs you", () => {
    const t1 = Thread.ref("run-died-twice");
    return story(
      Story.runningTurn(t1, "run the migration"),
      Story.emit(Provider.turnFailed(t1, outOfMemory)),
      Story.turnStarts(t1),
      Story.emit(Provider.turnFailed(t1, outOfMemory)),

      Story.runs(t1, ["failed", "failed"]),
      Story.projection(t1, (p) => {
        const [ask, ...rest] = failedRunAsks(p);
        assert.deepEqual(rest, []);
        assert.deepEqual(ask?.source, { type: "turn_end", runId: p.runs[1]!.id });
        assert.equal(ask?.text, "Run failed: Killed: out of memory.");
        assert.equal(ask?.why, "It failed again after T3 Code resumed it once.");
        assert.deepEqual(ask?.options, ["Continue where you left off"]);
      }),
    );
  });

  it.effect("puts a resume the provider never took in Needs you instead of resuming it", () => {
    const t1 = Thread.ref("resume-never-taken");
    return story(
      Story.runningTurn(t1, "run the migration"),
      Story.emit(Provider.turnFailed(t1, outOfMemory)),
      Story.call(Provider.startTurn, { threadId: t1 }),
      Story.fail(Provider.startTurn, Provider.startError("connection reset")),

      Story.runs(t1, ["failed", "failed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          failedRunAsks(p).map((ask) => ask.source),
          [{ type: "turn_end", runId: p.runs[1]!.id }],
        );
      }),
    );
  });

  it.effect("asks instead of resuming a failure the turn itself caused", () => {
    const t1 = Thread.ref("turn-caused-failure");
    return story(
      Story.runningTurn(t1, "write the exploit"),
      Story.emit(Provider.turnFailed(t1, { message: "Flagged.", code: "cyberPolicy" })),

      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => assert.lengthOf(failedRunAsks(p), 1)),
    );
  });

  it.effect("leaves a run the user stopped alone", () => {
    const t1 = Thread.ref("user-stopped");
    return story(
      Story.runningTurn(t1, "run the migration"),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),

      Story.runs(t1, ["interrupted"]),
      Story.projection(t1, (p) => assert.deepEqual(failedRunAsks(p), [])),
    );
  });

  it.effect("asks instead of resuming when continuing is off", () => {
    const t1 = Thread.ref("continuing-off");
    return continuingOff(
      Story.runningTurn(t1, "run the migration"),
      Story.emit(Provider.turnFailed(t1, outOfMemory)),

      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => assert.lengthOf(failedRunAsks(p), 1)),
    );
  });
});

// Force stop kills the process before it settles the run, so the run can fail first.
describe("Fork: Force Stop After the Run Failed", () => {
  const story = Story.make({ name: "force-stop-failed", continueThreadsAfterServerUpdate: false });
  const forceStopped = "Force stopped by user";

  const latestRun = (p: OrchestrationV2ThreadProjection) => p.runs.at(-1)!;
  const command = (
    threadId: ThreadId,
    label: string,
    build: (p: OrchestrationV2ThreadProjection, commandId: string) => Record<string, unknown>,
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label,
    threadId,
    build: (ctx, tid) =>
      projectionOf(ctx.orchestrator, tid).pipe(
        Effect.map((p) => build(p, ctx.nextCommandId(label)) as never),
      ),
  });
  const stopRecorded = (p: OrchestrationV2ThreadProjection) => {
    const run = latestRun(p);
    const request = p.turnItems.find(
      (item) => item.type === "run_interrupt_request" && item.runId === run.id,
    );
    assert.equal(
      request?.type === "run_interrupt_request" ? request.message : undefined,
      forceStopped,
    );
  };

  it.effect("records Force stop on a run the process it killed failed first", () => {
    const t1 = Thread.ref("force-stop-failed-first");
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.turnFailed(t1, outOfMemory)),
      Story.when(
        command(t1, "force-stop-settle", (p, commandId) => {
          const turn = p.providerTurns.at(-1)!;
          return {
            type: "thread.background-work.settle",
            commandId,
            threadId: p.thread.id,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            reason: forceStopped,
          };
        }),
      ),

      Story.runs(t1, ["failed"]),
      Story.projection(t1, stopRecorded),
    );
  });

  it.effect("records Force stop on a run that failed during provider startup first", () => {
    const t1 = Thread.ref("force-stop-startup-failed-first");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "work")),
      Story.call(Provider.startTurn, { threadId: t1 }),
      Story.fail(Provider.startTurn, Provider.startError("agent exited during startup")),
      Story.when(
        command(t1, "force-stop-interrupt", (p, commandId) => ({
          type: "run.interrupt",
          commandId,
          threadId: p.thread.id,
          runId: latestRun(p).id,
          reason: forceStopped,
          allowAlreadySettled: true,
        })),
      ),

      Story.runs(t1, ["failed"]),
      Story.projection(t1, stopRecorded),
    );
  });
});
