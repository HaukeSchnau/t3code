import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  ThreadAskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { makeSubagentChildThread } from "./subagentProjection.ts";

describe("makeSubagentChildThread", () => {
  it("leaves out the parent's placement and move, which nothing decided for the child", () => {
    const now = DateTime.makeUnsafe("2026-12-04T12:00:00.000Z");
    const instanceId = ProviderInstanceId.make("claude");
    const parent: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: ThreadId.make("parent"),
      projectId: ProjectId.make("project"),
      title: "Parent",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "claude-haiku-5-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("parent"),
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      deletedAt: null,
      placement: {
        decidedBy: { environmentId: EnvironmentId.make("srv-2"), label: "srv-2" },
        environmentId: EnvironmentId.make("tower"),
        label: "tower",
        reason: "srv-1 at 77% memory pressure",
        candidates: [],
        decidedAt: "2026-11-26T08:15:12.818Z",
        waitingSince: null,
      },
      move: { state: "arrived", moveId: "move-1", at: "2026-12-04T11:55:00.000Z" },
    };

    const child = makeSubagentChildThread({
      parentThread: parent,
      childThreadId: ThreadId.make("child"),
      parentNodeId: NodeId.make("node"),
      activeProviderThreadId: null,
      providerInstanceId: instanceId,
      modelSelection: parent.modelSelection,
      title: "Child",
      now,
      createdBy: "agent",
      creationSource: "provider",
    });

    expect(child.placement).toBeUndefined();
    expect(child.move).toBeUndefined();
  });

  it("starts without the parent's asks, which wait on the parent", () => {
    const now = DateTime.makeUnsafe("2026-12-04T12:00:00.000Z");
    const instanceId = ProviderInstanceId.make("claude");
    const parent: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: ThreadId.make("parent"),
      projectId: ProjectId.make("project"),
      title: "Parent",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "claude-haiku-5-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("parent"),
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      asks: [
        {
          id: ThreadAskId.make("turn_end:run"),
          source: { type: "turn_end", runId: RunId.make("run") },
          text: "Run the iOS and Android device passes?",
          raisedAt: "2026-12-04T11:59:00.000Z",
          status: "open",
        },
      ],
    };

    const child = makeSubagentChildThread({
      parentThread: parent,
      childThreadId: ThreadId.make("child"),
      parentNodeId: NodeId.make("node"),
      activeProviderThreadId: null,
      providerInstanceId: instanceId,
      modelSelection: parent.modelSelection,
      title: "Sol review",
      now,
      createdBy: "agent",
      creationSource: "provider",
    });

    expect(child.asks).toBeUndefined();
    expect(parent.asks).toHaveLength(1);
  });
});
