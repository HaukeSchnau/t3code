import {
  countOpenDescendants,
  type FollowUpAgeBucket,
  type FollowUpGroup,
  type FollowUpMapLayout,
  followUpSectionRows,
  followUpsByIds,
  hasOpenParts,
  litFollowUpNodes,
  unmappedTouches,
} from "@t3tools/client-runtime/state/follow-up-board";
import {
  FOLLOW_UP_RECOMMENDATION_ANSWER,
  isFollowUpClosed,
} from "@t3tools/client-runtime/state/follow-ups";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  FollowUp,
  FollowUpFlowWeek,
  FollowUpMapNode,
  FollowUpPriority,
  FollowUpSaveInput,
  ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { cn } from "../../lib/cn";
import { useProject, useThreadShell } from "../../state/entities";
import { followUpEnvironment } from "../../state/follow-ups";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  FOLLOW_UP_PRIORITY_LABELS,
  followUpRowDescription,
  formatFollowUpDate,
} from "./followUpPresentation";
import { StartThreadButton } from "./FollowUpRouteScreen";
import { failureMessage, useStartFollowUpThread } from "./useStartFollowUpThread";

const SNOOZE_DAYS = 30;

const AGE_LABELS: Readonly<Record<FollowUpAgeBucket, string>> = {
  week: msg("This week", { $context: "follow-ups younger than a week" }),
  month: msg("This month", { $context: "follow-ups between a week and a month old" }),
  quarter: msg("1 to 3 months"),
  older: msg("Older", { $context: "follow-ups older than three months" }),
};

// Older waits read warmer.
const AGE_TONES = [
  "bg-adaptive-emerald-600-400",
  "bg-foreground-muted",
  "bg-warning-foreground",
  "bg-danger",
];

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export interface BoardContext {
  readonly homeEnvironmentId: EnvironmentId;
  readonly followUps: ReadonlyArray<FollowUp>;
  readonly layout: FollowUpMapLayout | null;
  readonly nowMs: number;
  readonly onOpen: (followUp: FollowUp) => void;
}

function Card(props: { readonly children: ReactNode }) {
  return (
    <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
      {props.children}
    </View>
  );
}

function priorityLine(priority: FollowUpPriority | null, resolve: (text: string) => string) {
  return priority === "urgent" || priority === "high"
    ? resolve(FOLLOW_UP_PRIORITY_LABELS[priority])
    : null;
}

/** Written against closed per week, and how long the open ones have waited. */
export function FollowUpFlowCard(props: {
  readonly flow: ReadonlyArray<FollowUpFlowWeek>;
  readonly ages: ReadonlyArray<{ readonly bucket: FollowUpAgeBucket; readonly count: number }>;
  readonly open: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const current = props.flow.at(-1);
  const peak = Math.max(
    1,
    ...props.flow.map((week) => Math.max(week.written, week.done + week.dropped)),
  );
  const share = (count: number) => `${(count / peak) * 100}%` as const;
  const waited = props.ages.reduce((sum, age) => sum + age.count, 0);
  return (
    <Card>
      <View className="flex-row items-baseline justify-between gap-2">
        <Text textRole="headline" className="font-t3-bold text-foreground">
          {gt("{count} open", { count: props.open })}
        </Text>
        {current !== undefined ? (
          <Text textRole="caption" className="text-foreground-muted">
            {gt("This week {written} written, {closed} closed", {
              written: current.written,
              closed: current.done + current.dropped,
            })}
          </Text>
        ) : null}
      </View>
      {props.flow.length > 0 ? (
        <View
          accessible
          accessibilityLabel={gt("Written and closed per week over the last {weeks} weeks", {
            weeks: props.flow.length,
          })}
          className="h-12 flex-row items-end gap-1"
        >
          {props.flow.map((week) => (
            <View
              key={week.start}
              className="h-full flex-1 flex-row items-end justify-center gap-px"
            >
              <View
                className="w-1/2 rounded-t-sm bg-foreground-muted"
                style={{ height: share(week.written) }}
              />
              <View className="h-full w-1/2 justify-end">
                <View
                  className="w-full rounded-t-sm bg-border"
                  style={{ height: share(week.dropped) }}
                />
                <View
                  className="w-full bg-adaptive-emerald-600-400"
                  style={{ height: share(week.done) }}
                />
              </View>
            </View>
          ))}
        </View>
      ) : null}
      <View className="flex-row flex-wrap gap-x-3 gap-y-1">
        <Legend className="bg-foreground-muted" label={gt("Written")} />
        <Legend
          className="bg-adaptive-emerald-600-400"
          label={gt("Done", { $context: "follow-up status" })}
        />
        <Legend className="bg-border" label={gt("Dropped", { $context: "follow-up status" })} />
      </View>
      {waited > 0 ? (
        <View className="gap-1.5">
          <Text textRole="caption" className="text-foreground-muted">
            {gt("How long the open ones have waited")}
          </Text>
          <View className="h-1.5 flex-row gap-px overflow-hidden rounded-full">
            {props.ages.map((age, index) =>
              age.count === 0 ? null : (
                <View
                  key={age.bucket}
                  className={AGE_TONES[index]}
                  style={{ flexGrow: age.count }}
                />
              ),
            )}
          </View>
          <View className="flex-row flex-wrap gap-x-3 gap-y-1">
            {props.ages.map((age, index) => (
              <Legend
                key={age.bucket}
                className={AGE_TONES[index]!}
                label={`${messages(AGE_LABELS[age.bucket])} ${age.count}`}
              />
            ))}
          </View>
        </View>
      ) : null}
    </Card>
  );
}

function Legend(props: { readonly className: string; readonly label: string }) {
  return (
    <View className="flex-row items-center gap-1.5">
      <View className={cn("size-2 rounded-full", props.className)} />
      <Text textRole="caption" className="text-foreground-muted">
        {props.label}
      </Text>
    </View>
  );
}

/** Hosts as columns with what runs on them, outside services last; tapping a node filters. */
export function FollowUpMapCard(props: {
  readonly layout: FollowUpMapLayout;
  readonly counts: ReadonlyMap<string, number>;
  readonly selected: string | null;
  readonly onSelect: (id: string | null) => void;
}) {
  const gt = useGT();
  const { layout } = props;
  const chip = (node: FollowUpMapNode) => {
    const count = props.counts.get(node.id) ?? 0;
    const selected = props.selected === node.id;
    return (
      <Chip
        key={node.id}
        size="small"
        selected={selected}
        label={count > 0 ? `${node.label} ${count}` : node.label}
        accessibilityLabel={gt(
          "{count, plural, one {{node}, {count} follow-up} other {{node}, {count} follow-ups}}",
          { node: node.label, count },
        )}
        onPress={() => props.onSelect(selected ? null : node.id)}
      />
    );
  };
  const columns = [
    ...layout.columns.map((column) => ({
      key: column.host === null ? "column:elsewhere" : `host:${column.host.id}`,
      head: column.host,
      title: column.host === null ? gt("Elsewhere") : null,
      nodes: column.nodes,
    })),
    ...(layout.externals.length > 0
      ? [
          {
            key: "column:outside",
            head: null,
            title: gt("Outside services"),
            nodes: layout.externals,
          },
        ]
      : []),
  ];
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="gap-4 px-1"
    >
      {columns.map((column) => (
        <View key={column.key} className="items-start gap-1.5">
          {column.head !== null ? chip(column.head) : null}
          {column.title !== null ? (
            <Text textRole="caption" className="px-1 py-1 text-foreground-muted">
              {column.title}
            </Text>
          ) : null}
          <View className="items-start gap-1.5 pl-2">{column.nodes.map(chip)}</View>
        </View>
      ))}
    </ScrollView>
  );
}

/** A follow-up's nodes lit on a small copy of the map, with their names beside it. */
function MapStrip(props: {
  readonly layout: FollowUpMapLayout;
  readonly touches: ReadonlyArray<string>;
}) {
  const { layout } = props;
  const lit = litFollowUpNodes(layout, props.touches);
  if (lit.size === 0) return null;
  const columns = [
    ...layout.columns.map((column) => [...(column.host ? [column.host] : []), ...column.nodes]),
    layout.externals,
  ].filter((nodes) => nodes.length > 0);
  const names = [...lit].flatMap((id) => {
    const node = layout.byId.get(id);
    if (node === undefined) return [];
    if (node.kind === "host" && [...lit].some((other) => layout.ancestors.get(other)?.[0] === id)) {
      return [];
    }
    const host = layout.ancestors
      .get(id)
      ?.find((ancestor) => layout.byId.get(ancestor)?.kind === "host");
    return [host === undefined ? node.label : `${node.label} · ${layout.byId.get(host)!.label}`];
  });
  return (
    <View className="flex-row items-start gap-3">
      <View
        importantForAccessibility="no-hide-descendants"
        className="flex-row items-start gap-1 pt-1"
      >
        {columns.map((nodes) => (
          <View key={nodes[0]!.id} className="gap-0.5">
            {nodes.map((node) => (
              <View
                key={node.id}
                className={cn(
                  "size-1.5 rounded-full",
                  lit.has(node.id) ? "bg-primary" : "bg-border",
                )}
              />
            ))}
          </View>
        ))}
      </View>
      <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
        {names.join(", ")}
      </Text>
    </View>
  );
}

function Touches(props: {
  readonly context: BoardContext;
  readonly touches: ReadonlyArray<string>;
}) {
  const tags = unmappedTouches(props.context.layout, props.touches);
  return (
    <>
      {props.context.layout !== null ? (
        <MapStrip layout={props.context.layout} touches={props.touches} />
      ) : null}
      {tags.length > 0 ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {tags.map((tag) => `#${tag}`).join(" ")}
        </Text>
      ) : null}
    </>
  );
}

/** Where it came from and what it connects to, in one muted block. */
function Context(props: { readonly context: BoardContext; readonly followUp: FollowUp }) {
  const { followUp, context } = props;
  const gt = useGT();
  const parent =
    followUp.parentId === null ? [] : followUpsByIds(context.followUps, [followUp.parentId]);
  const waitsOn = followUpsByIds(context.followUps, followUp.dependsOn).filter(
    (dependency) => !isFollowUpClosed(dependency),
  );
  const unblocks = followUpsByIds(context.followUps, followUp.blocks).filter(
    (dependent) => !isFollowUpClosed(dependent),
  );
  const lines = [
    followUp.origin !== null
      ? gt("From {thread}, {date}", {
          thread: followUp.origin.threadTitle ?? gt("a thread"),
          date: formatFollowUpDate(followUp.createdAt),
        })
      : null,
    followUp.sightings.length > 0
      ? gt("Seen again {count} times, last {date}", {
          count: followUp.sightings.length,
          date: formatFollowUpDate(followUp.sightings.at(-1)!.at),
        })
      : null,
    parent.length > 0 ? gt("Part of {title}", { title: parent[0]!.title }) : null,
    waitsOn.length > 0
      ? gt("Waits on {titles}", { titles: waitsOn.map((item) => item.title).join(", ") })
      : null,
    unblocks.length > 0
      ? gt("Unblocks {titles}", { titles: unblocks.map((item) => item.title).join(", ") })
      : null,
  ].filter((line): line is string => line !== null);
  return (
    <View className="gap-1">
      {lines.map((line) => (
        <Text key={line} textRole="footnote" className="text-foreground-muted">
          {line}
        </Text>
      ))}
      {followUp.origin?.quote ? (
        <View className="border-l-2 border-border pl-3">
          <Text textRole="footnote" numberOfLines={2} className="text-foreground-muted">
            {followUp.origin.quote}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function useOriginProject(followUp: FollowUp) {
  const origin = followUp.origin;
  const originShell = useThreadShell(
    origin === null ? null : { environmentId: origin.environmentId, threadId: origin.threadId },
  );
  return useProject(
    originShell === null
      ? null
      : { environmentId: originShell.environmentId, projectId: originShell.projectId },
  );
}

/** A follow-up only the user can move: what it's about, the question, and Answer. */
export function NeedsYouCard(props: {
  readonly context: BoardContext;
  readonly followUp: FollowUp;
  readonly onOpenThread: (thread: ThreadRef) => void;
}) {
  const { followUp, context } = props;
  const gt = useGT();
  const messages = useMessages();
  const home = context.homeEnvironmentId;
  const canSave = useAtomValue(followUpEnvironment.save.permissionAtom(home));
  const saveCommand = useAtomCommand(followUpEnvironment.save, {
    label: "follow-up save",
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const save = async (failureTitle: string, patch: Omit<FollowUpSaveInput, "id">) => {
    setSaving(true);
    const result = await saveCommand({ environmentId: home, input: { id: followUp.id, ...patch } });
    setSaving(false);
    const message = failureMessage(result);
    if (message !== null) Dialog.alert(failureTitle, message);
  };
  const { start, starting } = useStartFollowUpThread({
    homeEnvironmentId: home,
    followUp,
    onSaved: () => {},
    onStarted: props.onOpenThread,
  });
  const originProject = useOriginProject(followUp);
  const answer = (project: EnvironmentProject) =>
    Dialog.prompt({
      title: gt("Your answer"),
      message: followUp.next ?? followUp.title,
      placeholder: gt("Your answer"),
      initialValue: "",
      confirmText: gt("Start a thread"),
      onConfirm: (text) => {
        if (text.trim() !== "") start(project, { answer: text });
      },
    });
  const openParts = countOpenDescendants(context.followUps, followUp);
  const priority = priorityLine(followUp.priority, messages);
  return (
    <Card>
      <View className="gap-1">
        {priority !== null ? (
          <Text textRole="caption" className="font-t3-bold text-warning-foreground">
            {priority}
          </Text>
        ) : null}
        <Text
          textRole="headline"
          accessibilityRole="link"
          onPress={() => context.onOpen(followUp)}
          className="font-t3-bold text-foreground"
        >
          {followUp.title}
        </Text>
        {followUp.summary !== null ? (
          <Text textRole="body" className="text-foreground">
            {followUp.summary}
          </Text>
        ) : null}
      </View>
      {followUp.next !== null ? (
        <View className="gap-0.5 rounded-2xl bg-subtle px-3 py-2">
          <Text textRole="caption" className="text-foreground-muted">
            {gt("Your call")}
          </Text>
          <Text textRole="body" className="text-foreground">
            {followUp.next}
          </Text>
        </View>
      ) : null}
      <Context context={context} followUp={followUp} />
      <Touches context={context} touches={followUp.touches} />
      <View className="flex-row flex-wrap gap-2">
        {followUp.next !== null ? (
          <StartThreadButton
            originProject={originProject}
            preferredEnvironmentId={followUp.origin?.environmentId ?? null}
            disabled={!canSave || saving}
            starting={starting}
            label={gt("Do what you recommend")}
            icon="checkmark"
            onStart={(project) => start(project, { answer: FOLLOW_UP_RECOMMENDATION_ANSWER })}
          />
        ) : null}
        <StartThreadButton
          originProject={originProject}
          preferredEnvironmentId={followUp.origin?.environmentId ?? null}
          disabled={!canSave || saving}
          starting={starting}
          label={gt("Answer", { $context: "button that answers a follow-up's question" })}
          icon="bubble.left"
          tone={followUp.next !== null ? "secondary" : "primary"}
          onStart={answer}
        />
        <Button
          label={gt("Snooze 30 days")}
          icon="clock"
          size="compact"
          disabled={!canSave || saving || starting}
          onPress={() =>
            void save(gt("Could not snooze it"), {
              dueAt: new Date(Date.now() + SNOOZE_DAYS * 86_400_000).toISOString(),
            })
          }
        />
        <Button
          label={
            openParts > 0
              ? gt(
                  "{count, plural, one {Drop with {count} open part} other {Drop with {count} open parts}}",
                  { count: openParts },
                )
              : gt("Drop", { $context: "button that drops a follow-up" })
          }
          icon="xmark"
          tone="danger"
          size="compact"
          disabled={!canSave || saving || starting}
          onPress={() =>
            Dialog.confirm({
              title: gt("Drop this follow-up?"),
              message: followUp.title,
              confirmText: gt("Drop", { $context: "button that drops a follow-up" }),
              destructive: true,
              onConfirm: () =>
                void save(gt("Could not drop it"), {
                  status: "dropped",
                  ...(openParts > 0 ? { cascade: true } : {}),
                }),
            })
          }
        />
      </View>
    </Card>
  );
}

/** A parent one thread can do together: progress, open parts, and Start. */
export function GroupCard(props: {
  readonly context: BoardContext;
  readonly group: FollowUpGroup;
  readonly onOpenThread: (thread: ThreadRef) => void;
}) {
  const { group, context } = props;
  const gt = useGT();
  const messages = useMessages();
  const canSave = useAtomValue(followUpEnvironment.save.permissionAtom(context.homeEnvironmentId));
  const { start, starting } = useStartFollowUpThread({
    homeEnvironmentId: context.homeEnvironmentId,
    followUp: group.parent,
    onSaved: () => {},
    onStarted: props.onOpenThread,
  });
  const originProject = useOriginProject(group.parent);
  const priority = priorityLine(group.parent.priority, messages);
  return (
    <Card>
      <View className="gap-1">
        {priority !== null ? (
          <Text textRole="caption" className="font-t3-bold text-warning-foreground">
            {priority}
          </Text>
        ) : null}
        <Text
          textRole="headline"
          accessibilityRole="link"
          onPress={() => context.onOpen(group.parent)}
          className="font-t3-bold text-foreground"
        >
          {group.parent.title}
        </Text>
        {group.parent.summary !== null ? (
          <Text textRole="body" className="text-foreground">
            {group.parent.summary}
          </Text>
        ) : null}
      </View>
      <View className="gap-1">
        <Text textRole="footnote" className="text-foreground-muted">
          {group.unblocks > 0
            ? gt(
                "{total, plural, one {{done} of {total} part done, unblocks {count} more} other {{done} of {total} parts done, unblocks {count} more}}",
                {
                  done: group.done,
                  total: group.total,
                  count: group.unblocks,
                },
              )
            : gt(
                "{total, plural, one {{done} of {total} part done} other {{done} of {total} parts done}}",
                { done: group.done, total: group.total },
              )}
        </Text>
        <View className="h-1.5 overflow-hidden rounded-full bg-border">
          <View
            className="h-full rounded-full bg-adaptive-emerald-600-400"
            style={{ width: `${(group.done / Math.max(1, group.total)) * 100}%` }}
          />
        </View>
      </View>
      {group.members.length > 0 ? (
        <View className="overflow-hidden rounded-2xl">
          {group.members.map((member, index) => (
            <View
              key={member.followUp.id}
              className={index === 0 ? undefined : "border-t border-border-subtle"}
              style={{ paddingLeft: (member.depth - 1) * 16 }}
            >
              <FollowUpRow context={context} followUp={member.followUp} />
            </View>
          ))}
        </View>
      ) : null}
      <Touches context={context} touches={group.touches} />
      <View className="flex-row flex-wrap gap-2">
        <StartThreadButton
          originProject={originProject}
          preferredEnvironmentId={group.parent.origin?.environmentId ?? null}
          disabled={!canSave}
          starting={starting}
          onStart={(project) => start(project, { parts: group.members })}
        />
      </View>
    </Card>
  );
}

export function FollowUpRow(props: {
  readonly context: BoardContext;
  readonly followUp: FollowUp;
}) {
  const { followUp, context } = props;
  const gt = useGT();
  const messages = useMessages();
  const waitsOn = followUpsByIds(context.followUps, followUp.dependsOn).filter(
    (dependency) => !isFollowUpClosed(dependency),
  );
  const line = followUp.next ?? followUp.summary ?? undefined;
  const priority = priorityLine(followUp.priority, messages);
  return (
    <ListRow
      label={followUp.title}
      description={line}
      detail={[
        priority,
        hasOpenParts(followUp)
          ? gt(
              "{total, plural, one {{done} of {total} part done} other {{done} of {total} parts done}}",
              {
                done: followUp.childCounts.total - followUp.childCounts.open,
                total: followUp.childCounts.total,
              },
            )
          : null,
        waitsOn.length > 0
          ? gt("Waits on {titles}", { titles: waitsOn.map((item) => item.title).join(", ") })
          : null,
        followUpRowDescription(followUp, messages),
      ]
        .filter((part): part is string => part !== null && part !== "")
        .join(" · ")}
      onPress={() => context.onOpen(followUp)}
    />
  );
}

/** A titled list of rows, with the open parts of any parent nested under it. */
export function RowsSection(props: {
  readonly context: BoardContext;
  readonly title: string;
  readonly followUps: ReadonlyArray<FollowUp>;
}) {
  const rows = followUpSectionRows(props.context.followUps, props.followUps, props.context.nowMs);
  return (
    <SettingsSection title={props.title}>
      {rows.map((row, index) => (
        <View
          key={row.followUp.id}
          className={index === 0 ? undefined : "border-t border-border-subtle"}
          style={row.depth > 0 ? { paddingLeft: row.depth * 16 } : undefined}
        >
          <FollowUpRow context={props.context} followUp={row.followUp} />
        </View>
      ))}
    </SettingsSection>
  );
}

/** A section that stays folded until tapped, for checks and snoozed follow-ups. */
export function FoldedSection(props: {
  readonly context: BoardContext;
  readonly title: string;
  readonly followUps: ReadonlyArray<FollowUp>;
}) {
  const [open, setOpen] = useState(false);
  return open ? (
    <View className="gap-2">
      <Button
        label={props.title}
        icon="chevron.down"
        tone="text"
        size="compact"
        onPress={() => setOpen(false)}
      />
      <RowsSection context={props.context} title="" followUps={props.followUps} />
    </View>
  ) : (
    <Button
      label={`${props.title} ${props.followUps.length}`}
      icon="chevron.right"
      tone="text"
      size="compact"
      onPress={() => setOpen(true)}
    />
  );
}
