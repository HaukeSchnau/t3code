import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  buildFollowUpBoard,
  countFollowUpsByNode,
  followUpAges,
  followUpTouchesNode,
  layoutFollowUpMap,
} from "@t3tools/client-runtime/state/follow-up-board";
import {
  type FollowUpHome,
  groupFollowUps,
  isFollowUpClosed,
} from "@t3tools/client-runtime/state/follow-ups";
import type { EnvironmentId, FollowUp, ThreadId } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { Chip } from "../../components/ui/Chip";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { allFollowUpsAtom, followUpHomesAtom, openFollowUpsAtom } from "../../state/follow-ups";
import { useEnvironmentQuery } from "../../state/query";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useNowMinuteMs } from "../../lib/clock";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  type BoardContext,
  FoldedSection,
  FollowUpFlowCard,
  FollowUpMapCard,
  GroupCard,
  NeedsYouCard,
  RowsSection,
} from "./FollowUpBoard";
import { useOpenFollowUp } from "./useOpenFollowUp";

/** Opens a thread the way the thread list does, so it sits above the tab bar as a chat. */
function useOpenThread() {
  const selectDetail = useSelectWorkspaceDetail();
  return (ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) =>
    selectDetail({
      name: "Thread",
      params: { environmentId: String(ref.environmentId), threadId: String(ref.threadId) },
    });
}

/** The Follow-ups workspace tab: each home's follow-ups by where they stand. */
export function FollowUpsScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const openFollowUp = useOpenFollowUp();
  const homes = useAtomValue(followUpHomesAtom);
  const environments = useWorkspaceEnvironments();
  const [showClosed, setShowClosed] = useState(false);
  const [view, setView] = useState<"board" | "ideas">("board");
  const label = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)
      ?.environmentLabel ?? environmentId;
  const connectedHomes = homes.filter((home) => home.connected);

  return (
    <SettingsScreen
      title={gt("Follow-ups")}
      workspaceRoot
      actions={[
        {
          accessibilityLabel: gt("New follow-up"),
          icon: "plus",
          disabled: connectedHomes.length === 0,
          onPress: () => navigation.navigate("FollowUpCapture"),
        },
      ]}
      menus={[
        {
          title: gt("Show follow-ups"),
          icon:
            showClosed || view === "ideas"
              ? "line.3.horizontal.decrease.circle.fill"
              : "line.3.horizontal.decrease",
          items: [
            {
              id: "open",
              title: gt("Still to do"),
              selected: view === "board" && !showClosed,
              onPress: () => {
                setView("board");
                setShowClosed(false);
              },
            },
            {
              id: "closed",
              title: gt("Include closed"),
              selected: view === "board" && showClosed,
              onPress: () => {
                setView("board");
                setShowClosed(true);
              },
            },
            {
              id: "ideas",
              title: gt("Ideas"),
              selected: view === "ideas",
              onPress: () => setView("ideas"),
            },
          ],
        },
      ]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {/* The Android workspace bar shows no actions, and a fifth tab turns on tab customization. */}
        <SettingsSection>
          <ListRow
            label={gt("Pages")}
            description={gt("Pages agents showed in your threads")}
            onPress={() => navigation.navigate("Pages")}
          />
        </SettingsSection>
        {homes.length === 0 ? (
          <EmptyState
            variant="plain"
            title={gt("No follow-ups here")}
            detail={gt("None of the connected environments keeps follow-ups.")}
          />
        ) : null}
        {homes.map((home) =>
          home.connected ? (
            <HomeFollowUps
              key={home.environmentId}
              home={home}
              title={connectedHomes.length > 1 ? label(home.environmentId) : null}
              showClosed={showClosed}
              view={view}
              onOpen={(followUp) =>
                openFollowUp({ homeEnvironmentId: home.environmentId, followUp })
              }
            />
          ) : (
            <Text key={home.environmentId} className="px-2 text-sm text-foreground-muted">
              <T>
                <Var>{label(home.environmentId)}</Var> keeps more follow-ups but isn't connected.
              </T>
            </Text>
          ),
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function HomeFollowUps(props: {
  readonly home: FollowUpHome;
  /** Set when several homes are listed. */
  readonly title: string | null;
  readonly showClosed: boolean;
  readonly view: "board" | "ideas";
  readonly onOpen: (followUp: FollowUp) => void;
}) {
  const gt = useGT();
  const openThread = useOpenThread();
  const nowMs = useNowMinuteMs();
  const [node, setNode] = useState<string | null>(null);
  const query = useEnvironmentQuery(
    props.showClosed
      ? allFollowUpsAtom(props.home.environmentId)
      : openFollowUpsAtom(props.home.environmentId),
  );
  const snapshot = query.data;
  const layout = snapshot?.map ? layoutFollowUpMap(snapshot.map) : null;
  const followUps = snapshot?.followUps ?? [];
  const shownNode = node !== null && layout?.byId.has(node) ? node : null;
  // The map and its filter show on the board only, so Ideas lists every idea.
  const matches =
    props.view === "ideas" || layout === null || shownNode === null
      ? undefined
      : (followUp: FollowUp) => followUpTouchesNode(layout, followUp, shownNode);
  const board = buildFollowUpBoard(followUps, nowMs, matches);
  const owed = followUps.filter(
    (followUp) => !isFollowUpClosed(followUp) && followUp.lane !== "idea",
  );
  const context: BoardContext = {
    homeEnvironmentId: props.home.environmentId,
    followUps,
    layout,
    nowMs,
    onOpen: props.onOpen,
  };
  const closed = props.showClosed
    ? groupFollowUps(followUps).closed.filter((followUp) => matches?.(followUp) ?? true)
    : [];
  const readyCount = board.readyGroups.length + board.ready.length;
  const counted = (title: string, count: number) => `${title} ${count}`;
  const nothing =
    board.backNow.length +
      board.needsYou.length +
      readyCount +
      board.unsorted.length +
      board.pickedUp.length +
      board.later.length +
      board.checks.length +
      closed.length ===
    0;

  return (
    <View className="gap-5">
      {props.title !== null ? (
        <Text textRole="headline" className="px-2 font-t3-bold text-foreground">
          {props.title}
        </Text>
      ) : null}
      {snapshot === null ? (
        <Text className="px-2 text-base text-foreground-muted">
          {query.error ?? gt("Loading follow-ups…")}
        </Text>
      ) : props.view === "ideas" ? (
        board.ideas.length === 0 ? (
          <EmptyState
            variant="plain"
            title={gt("No ideas yet")}
            detail={gt("Agents keep options nobody owes here.")}
          />
        ) : (
          <RowsSection context={context} title={gt("Ideas")} followUps={board.ideas} />
        )
      ) : (
        <>
          <FollowUpFlowCard
            flow={snapshot.flow}
            ages={followUpAges(followUps, nowMs)}
            open={owed.length}
          />
          {layout !== null ? (
            <FollowUpMapCard
              layout={layout}
              counts={countFollowUpsByNode(layout, owed)}
              selected={shownNode}
              onSelect={setNode}
            />
          ) : null}
          {shownNode !== null && layout !== null ? (
            <Chip
              selected
              trailingIcon="xmark"
              label={gt("Follow-ups that touch {node}", {
                node: layout.byId.get(shownNode)!.label,
              })}
              onPress={() => setNode(null)}
            />
          ) : null}
          {nothing ? (
            <EmptyState
              variant="plain"
              title={gt("Nothing to follow up")}
              detail={gt("Agents add follow-ups when a thread leaves work for later.")}
            />
          ) : null}
          {board.backNow.length > 0 ? (
            <RowsSection
              context={context}
              title={counted(gt("Back now"), board.backNow.length)}
              followUps={board.backNow}
            />
          ) : null}
          {board.needsYou.length > 0 ? (
            <View className="gap-2">
              <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
                {counted(gt("Needs you"), board.needsYou.length)}
              </Text>
              {board.needsYou.map((followUp) => (
                <NeedsYouCard
                  key={followUp.id}
                  context={context}
                  followUp={followUp}
                  onOpenThread={openThread}
                />
              ))}
            </View>
          ) : null}
          {readyCount > 0 ? (
            <View className="gap-2">
              <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
                {counted(gt("Ready to start"), readyCount)}
              </Text>
              {board.readyGroups.map((group) => (
                <GroupCard
                  key={group.parent.id}
                  context={context}
                  group={group}
                  onOpenThread={openThread}
                />
              ))}
              {board.ready.length > 0 ? (
                <RowsSection context={context} title="" followUps={board.ready} />
              ) : null}
            </View>
          ) : null}
          {board.unsorted.length > 0 ? (
            <RowsSection
              context={context}
              title={counted(
                gt("Unsorted", { $context: "follow-ups the nightly pass hasn't sorted yet" }),
                board.unsorted.length,
              )}
              followUps={board.unsorted}
            />
          ) : null}
          {board.pickedUp.length > 0 ? (
            <RowsSection
              context={context}
              title={counted(gt("Picked up"), board.pickedUp.length)}
              followUps={board.pickedUp}
            />
          ) : null}
          {board.later.length > 0 ? (
            <FoldedSection
              context={context}
              title={gt("Later", { $context: "follow-ups moved to a later date" })}
              followUps={board.later}
            />
          ) : null}
          {board.checks.length > 0 ? (
            <FoldedSection context={context} title={gt("Checks")} followUps={board.checks} />
          ) : null}
          {closed.length > 0 ? (
            <RowsSection
              context={context}
              title={counted(
                gt("Closed", { $context: "follow-ups that are done or dropped" }),
                closed.length,
              )}
              followUps={closed}
            />
          ) : null}
        </>
      )}
    </View>
  );
}
