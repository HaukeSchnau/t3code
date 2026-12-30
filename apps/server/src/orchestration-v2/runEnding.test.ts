import { assert, it } from "@effect/vitest";
import { NodeId, RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { runEnding, type RunEndingFacts } from "./runEnding.ts";

const now = DateTime.makeUnsafe("2026-12-14T12:00:00.000Z");
const rootNodeId = NodeId.make("node:root");

const run = (id: string, extra: Partial<OrchestrationV2Run> = {}) =>
  ({
    id: RunId.make(id),
    ordinal: 1,
    status: "failed",
    rootNodeId,
    activeAttemptId: RunAttemptId.make(`attempt:${id}`),
    startedAt: now,
    requestedAt: now,
    completedAt: now,
    ...extra,
  }) as OrchestrationV2Run;

const failure = (
  failureClass: OrchestrationV2ProviderFailure["class"],
  extra: Partial<OrchestrationV2ProviderFailure> = {},
): OrchestrationV2ProviderFailure => ({
  class: failureClass,
  message: "Failed.",
  code: null,
  retryable: null,
  ...extra,
});

const errorItem = (source: OrchestrationV2Run, failed: OrchestrationV2ProviderFailure) =>
  ({
    id: `error:${source.id}`,
    type: "error" as const,
    status: "failed" as const,
    runId: source.id,
    nodeId: rootNodeId,
    ordinal: 1,
    updatedAt: now,
    failure: failed,
  }) as unknown as RunEndingFacts["turnItems"][number];

/** A run whose provider took the prompt, unless `delivered` is false. */
const facts = (
  source: OrchestrationV2Run,
  failed: OrchestrationV2ProviderFailure | null,
  extra: Partial<RunEndingFacts> & { readonly delivered?: boolean } = {},
): RunEndingFacts => ({
  run: source,
  runs: [source],
  providerTurns:
    extra.delivered === false
      ? []
      : [
          {
            runAttemptId: source.activeAttemptId,
            providerThreadId: null,
            status: "failed",
            promptDropped: false,
          } as unknown as RunEndingFacts["providerTurns"][number],
        ],
  turnItems: failed === null ? [] : [errorItem(source, failed)],
  stopRequested: false,
  delegated: false,
  ...extra,
});

it("resumes failures that are not the turn's own", () => {
  const failed = run("run:failed");
  for (const cause of [
    failure("transport_error", { code: "oom_kill", message: "Killed: out of memory." }),
    failure("transport_error", { code: "process_killed_by_signal" }),
    failure("unknown"),
    failure("provider_error", { code: "api_error", retryable: true }),
  ])
    assert.deepEqual(runEnding(facts(failed, cause)), {
      type: "resumable",
      failure: cause,
      startRetryMs: null,
    });
  const sessionOpen = failure("provider_error", {
    message: "Claude Code exited before it started.",
    retryable: true,
  });
  assert.equal(
    runEnding(facts(failed, sessionOpen, { delivered: false }))?.type,
    "resumable",
    "a session that failed to open",
  );
});

it("puts failures the turn caused, and a second failure, in Needs you", () => {
  const failed = run("run:failed");
  for (const cause of [
    failure("provider_error", { code: "cyberPolicy" }),
    failure("permission_error"),
    failure("validation_error", { code: "workspace_preparation_failed" }),
    // Git called this one temporary, but a resume would run in the project checkout.
    failure("validation_error", { code: "workspace_preparation_failed", retryable: true }),
    // Their producers say another start fails the same way.
    failure("unknown", { message: "This thread's request is too large", retryable: false }),
    failure("transport_error", { code: "claude_request_unanswered", retryable: false }),
  ])
    assert.deepEqual(runEnding(facts(failed, cause)), {
      type: "needs_you",
      failure: cause,
      resumed: false,
    });
  // Starting again fails the same way until someone restores the folder.
  const workspaceMissing = failure("provider_error", { code: "t3_workspace_missing" });
  assert.deepEqual(runEnding(facts(failed, workspaceMissing, { delivered: false })), {
    type: "needs_you",
    failure: workspaceMissing,
    resumed: false,
  });
  assert.deepEqual(runEnding(facts(failed, null)), {
    type: "needs_you",
    failure: null,
    resumed: false,
  });
  const resume = run("run:resume", { ordinal: 2, restartContinuationOfRunId: failed.id });
  const oom = failure("transport_error", { code: "oom_kill" });
  assert.deepEqual(runEnding({ ...facts(resume, oom), runs: [resume, failed] }), {
    type: "needs_you",
    failure: oom,
    resumed: true,
  });
});

it("leaves stops, usage limits and Codex overloads to their own paths", () => {
  const oom = failure("transport_error", { code: "oom_kill" });
  assert.deepEqual(runEnding(facts(run("run:stopped"), oom, { stopRequested: true })), {
    type: "stopped",
  });
  assert.deepEqual(runEnding(facts(run("run:limited"), failure("usage_limit"))), {
    type: "recovering",
  });
  assert.deepEqual(
    runEnding(
      facts(run("run:overloaded"), failure("provider_error", { code: "serverOverloaded" })),
    ),
    { type: "recovering" },
  );
});

it("tells a Stop from an interruption nobody asked for", () => {
  const interrupted = run("run:interrupted", { status: "interrupted" });
  assert.deepEqual(runEnding(facts(interrupted, null, { stopRequested: true })), {
    type: "stopped",
  });
  assert.deepEqual(runEnding(facts(interrupted, null)), {
    type: "needs_you",
    failure: null,
    resumed: false,
  });
  assert.isNull(runEnding(facts(run("run:running", { status: "running" }), null)));
  assert.deepEqual(runEnding(facts(run("run:done", { status: "completed" }), null)), {
    type: "completed",
  });
});

it("starts a restart's continuation the provider never took again, but not a failure's resume", () => {
  const delivered = (source: OrchestrationV2Run) =>
    ({
      runAttemptId: source.activeAttemptId,
      providerThreadId: null,
      status: "failed",
      promptDropped: false,
    }) as unknown as RunEndingFacts["providerTurns"][number];
  const startFailure = failure("provider_error", { message: "Timed out." });
  const resumeOf = (source: OrchestrationV2Run) =>
    run("run:resume", { ordinal: 2, restartContinuationOfRunId: source.id });
  const restarted = run("run:restarted", { status: "cancelled" });
  const restartResume = resumeOf(restarted);
  assert.deepEqual(
    runEnding({
      run: restartResume,
      runs: [restartResume, restarted],
      providerTurns: [],
      turnItems: [errorItem(restartResume, startFailure)],
      stopRequested: false,
      delegated: false,
    }),
    { type: "resumable", failure: startFailure, startRetryMs: 60_000 },
  );
  const tooLarge = failure("unknown", { retryable: false });
  assert.deepEqual(
    runEnding({
      run: restartResume,
      runs: [restartResume, restarted],
      providerTurns: [],
      turnItems: [errorItem(restartResume, tooLarge)],
      stopRequested: false,
      delegated: false,
    }),
    { type: "needs_you", failure: tooLarge, resumed: false },
  );
  const failed = run("run:failed");
  const failureResume = resumeOf(failed);
  const oom = failure("transport_error", { code: "oom_kill" });
  assert.deepEqual(
    runEnding({
      run: failureResume,
      runs: [failureResume, failed],
      providerTurns: [delivered(failed)],
      turnItems: [errorItem(failed, oom), errorItem(failureResume, startFailure)],
      stopRequested: false,
      delegated: false,
    }),
    { type: "needs_you", failure: startFailure, resumed: true },
  );
});

it("leaves a delegated task's failure to its parent, but starts a restart's continuation again", () => {
  const oom = failure("transport_error", { code: "oom_kill" });
  assert.deepEqual(runEnding(facts(run("run:child"), oom, { delegated: true })), {
    type: "needs_you",
    failure: oom,
    resumed: false,
  });
  const restarted = run("run:restarted", { status: "cancelled" });
  const resume = run("run:resume", { ordinal: 2, restartContinuationOfRunId: restarted.id });
  const timedOut = failure("provider_error", { message: "Timed out." });
  assert.deepEqual(
    runEnding({
      ...facts(resume, timedOut, { delivered: false, delegated: true }),
      runs: [resume, restarted],
    }),
    { type: "resumable", failure: timedOut, startRetryMs: 60_000 },
  );
});
