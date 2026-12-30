import { useAtomValue } from "@effect/atom-react";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import * as DateTime from "effect/DateTime";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { Pressable } from "react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AppText as Text } from "../../components/ui/AppText";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { environmentThreadDetails } from "../../state/threads";
import { subagentCardElapsed } from "./subagent-card-presentation";
import { useVisibleElapsedClock } from "./use-visible-second-clock";
import { subagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { WorkLogBlock, WorkLogPressable, WorkLogRows } from "./work-log-layout";
import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { SubagentTimelineRow } from "./SubagentRow";

type AgentTiming = Pick<OrchestrationV2Subagent, "status" | "startedAt" | "completedAt">;

function SubagentElapsed({
  environmentId,
  agent,
}: {
  readonly environmentId: EnvironmentId;
  readonly agent: AgentTiming;
}) {
  const nowMs = useVisibleElapsedClock(
    environmentId,
    isActiveSubagentStatus(agent.status) && agent.startedAt
      ? DateTime.toEpochMillis(agent.startedAt)
      : null,
  );
  const elapsed = subagentCardElapsed([agent], nowMs, useMessages(), useFormattingLocale());
  return elapsed ? (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  ) : null;
}

export function ThreadSubagentGroup(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "activity-group" }>;
  readonly onToggle: (groupId: string, anchorKey: string) => void;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const openLinkedRead = useOpenLinkedThreadRead();
  const { agentToggle: toggle, activities } = props.entry;
  const members = activities.flatMap(({ projectedItem }) =>
    projectedItem.item.type === "subagent" ? [projectedItem.item] : [],
  );
  const liveAgents = useAtomValue(
    environmentThreadDetails.threadOutlineAtom(
      scopeThreadRef(props.environmentId, members[0]!.threadId),
    ),
    (thread) => thread?.projection.subagents,
  );
  const agents = members.map((item) => {
    const live = liveAgents?.find((agent) => agent.id === item.subagentId);
    return {
      ...item,
      item,
      status: live?.status ?? item.status,
      startedAt: live?.startedAt ?? item.startedAt,
      completedAt: live?.completedAt ?? item.completedAt,
      result: live?.result ?? item.result,
      progress: live?.progress ?? item.progress,
      model: live?.model ?? null,
      modelSelection: live?.modelSelection,
    };
  });
  const reach = useLinkedThreadReach(props.environmentId, agents);
  return (
    <WorkLogBlock continues={props.entry.continuesWorkLog}>
      <WorkLogRows>
        {agents.map((agent) => {
          // A task in a linked environment opens there, if this app is connected to it.
          const target = subagentThreadTarget(
            agent,
            props.environmentId,
            reach.ownConnection,
            reach.isLinked,
          );
          return (
            <WorkLogPressable
              key={agent.item.id}
              accessible
              accessibilityRole={target === null ? undefined : "link"}
              accessibilityHint={
                target === null
                  ? gt`Provider-managed agent`
                  : target.linked === undefined
                    ? gt`Opens this agent's thread`
                    : gt`Opens a read-only view of this agent's thread on ${{ label: target.linked.label }}`
              }
              disabled={target === null}
              onPress={() => {
                if (target === null) return;
                if (target.linked !== undefined) {
                  openLinkedRead(target, target.linked, agent.title, {
                    source: {
                      environmentId: props.environmentId,
                      threadId: members[0]!.threadId,
                    },
                  });
                  return;
                }
                if (
                  openInspector(
                    { environmentId: props.environmentId, threadId: members[0]!.threadId },
                    {
                      type: "thread",
                      environmentId: target.environmentId,
                      threadId: target.threadId,
                    },
                  )
                )
                  return;
                navigation.dispatch(
                  StackActions.push("Thread", {
                    environmentId: String(target.environmentId),
                    threadId: String(target.threadId),
                  }),
                );
              }}
            >
              <SubagentTimelineRow
                environmentId={props.environmentId}
                subagent={agent}
                canOpenRemote={target !== null}
                elapsed={<SubagentElapsed environmentId={props.environmentId} agent={agent} />}
              />
            </WorkLogPressable>
          );
        })}
      </WorkLogRows>
      {toggle ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: toggle.expanded }}
          accessibilityValue={{ text: toggle.summary }}
          onPress={() => props.onToggle(toggle.groupId, props.entry.id)}
          className="min-h-[44px] justify-center pl-8 active:opacity-70"
        >
          <Text className="text-sm text-foreground-muted">
            {toggle.expanded
              ? gt`Show less`
              : gt`${plural({ count: toggle.count }, { one: part`Show ${{ count: toggle.count }} more`, other: part`Show ${{ count: toggle.count }} more` })}`}
          </Text>
        </Pressable>
      ) : null}
    </WorkLogBlock>
  );
}
