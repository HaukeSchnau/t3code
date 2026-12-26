import type { JjStackRow } from "@t3tools/client-runtime/state/vcs";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useMemo, useState } from "react";
import { T, useGT, useMessages } from "gt-react-native";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../../components/ui/AppBar";
import { AppText as Text } from "../../../components/ui/AppText";
import { RefreshControl } from "../../../components/ui/RefreshControl";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { cn } from "../../../lib/cn";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";
import { useEnvironmentQuery } from "../../../state/query";
import { useSelectedThreadJjActions } from "../../../state/use-selected-thread-jj-actions";
import { useSelectedThreadWorktree } from "../../../state/use-selected-thread-worktree";
import { useThreadSelection } from "../../../state/use-thread-selection";
import { useVcsActionState } from "../../../state/use-vcs-action-state";
import { vcsEnvironment } from "../../../state/vcs";
import { DictationField } from "../../voice-input/DictationField";
import { useDictatedSubmit, useFieldDictation } from "../../voice-input/useFieldDictation";
import { SheetActionButton } from "./gitSheetComponents";
import { jjBreadcrumb, jjPushState, jjStackViewFromStatus } from "./jj-stack-presentation";

type JjStackSheetProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
}>;

export function JjStackSheet(props: JjStackSheetProps) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { selectedThread } = useThreadSelection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const jjActions = useSelectedThreadJjActions();
  const actionTarget = useMemo(
    () => ({ environmentId: selectedThread?.environmentId ?? null, cwd: selectedThreadCwd }),
    [selectedThread?.environmentId, selectedThreadCwd],
  );
  const busy = useVcsActionState(actionTarget).isRunning;

  const status = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  const view = useMemo(
    () => jjStackViewFromStatus(status.data, props.route.params.threadId),
    [props.route.params.threadId, status.data],
  );
  const title = view ? jjBreadcrumb(view) : gt({ context: "jj stack of changes" })`Stack`;
  const subtitle = view ? jjPushState(view, messages) : gt`Loading stack…`;
  const pushTarget = view?.pushTarget ?? null;
  const canCommit = !busy && view?.workingCopy != null && !view.workingCopy.empty;

  const [commitMessage, setCommitMessage] = useState("");
  // Actions report through the thread's progress banner, so the sheet closes first.
  const commit = () => {
    if (!canCommit) return;
    const message = commitMessage.trim();
    navigation.goBack();
    void jjActions.commit(message);
  };
  const { environmentId, threadId } = props.route.params;
  const dictation = useFieldDictation({
    ownerKey: `jj-commit:${environmentId}:${threadId}`,
    environmentId: EnvironmentId.make(environmentId),
    label: gt`Commit message`,
    lifetime: "screen",
    readText: () => commitMessage,
    writeText: setCommitMessage,
  });
  const submission = useDictatedSubmit([dictation.ownerKey], commit);
  const push = (createPr: boolean) => {
    if (pushTarget === null) return;
    navigation.goBack();
    void (createPr ? jjActions.createPr : jjActions.push)(pushTarget.changeId);
  };

  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const handlePullRefresh = async () => {
    setIsPullRefreshing(true);
    await jjActions.refresh();
    setIsPullRefreshing(false);
  };

  const content = (
    <NativeScrollView
      nestedScrollEnabled
      alwaysBounceVertical
      className="flex-1 android:bg-sheet-solid ios:bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      contentInset={{ bottom: Math.max(insets.bottom, 18) + 18 }}
      contentContainerStyle={{
        paddingHorizontal: Platform.OS === "android" ? 8 : 20,
        paddingTop: 8,
        gap: Platform.OS === "android" ? 8 : 14,
      }}
      refreshControl={
        <RefreshControl refreshing={isPullRefreshing} onRefresh={() => void handlePullRefresh()} />
      }
    >
      {view && view.rows.length > 0 ? (
        <View className="overflow-hidden bg-card android:rounded-[20px] ios:rounded-[22px] ios:border ios:border-border ios:px-4 ios:py-1">
          {view.rows.map((row, index) => (
            <View key={row.changeId}>
              {index > 0 && Platform.OS !== "android" ? (
                <View className="ml-7 h-px bg-border" />
              ) : null}
              <JjStackRowView row={row} />
            </View>
          ))}
        </View>
      ) : null}

      <View className="android:gap-3 android:rounded-[20px] android:bg-card android:p-4 ios:gap-2">
        <Text className="text-foreground android:text-base android:font-t3-medium ios:text-sm ios:font-t3-bold">
          <T>Commit message</T>
        </Text>
        <DictationField
          dictation={dictation}
          multiline
          accessibilityLabel={gt`Commit message`}
          value={commitMessage}
          onChangeText={setCommitMessage}
          placeholder={gt`Leave empty to auto-generate`}
          textAlignVertical="top"
          className="min-h-[96px] px-4 py-3.5 android:rounded-xl android:bg-sheet-solid ios:rounded-[20px]"
        />
        <View className="flex-row">
          <SheetActionButton
            icon="checkmark.circle"
            label={gt({ context: "verb, git action" })`Commit`}
            tone="primary"
            disabled={!canCommit || !submission.canSubmit(true)}
            onPress={() => submission.submit()}
          />
        </View>
      </View>

      <View className="android:gap-2 ios:flex-row ios:gap-3">
        <View className="ios:flex-1">
          <SheetActionButton
            icon="arrow.up.circle"
            label={gt({ context: "verb, git action" })`Push`}
            disabled={busy || pushTarget === null}
            onPress={() => push(false)}
          />
        </View>
        <View className="ios:flex-1">
          <SheetActionButton
            icon="arrow.up.right.circle"
            label={gt`Push & create PR`}
            disabled={busy || pushTarget === null}
            onPress={() => push(true)}
          />
        </View>
      </View>
    </NativeScrollView>
  );

  return (
    <View collapsable={false} className="flex-1 android:bg-header ios:bg-sheet">
      <AppBar
        title={title}
        subtitle={subtitle}
        hideBottomBorder
        onClose={() => navigation.goBack()}
        refresh={{
          accessibilityLabel: gt`Refresh stack`,
          disabled: busy || isPullRefreshing,
          onPress: () => void handlePullRefresh(),
        }}
      />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function JjStackRowView(props: { readonly row: JjStackRow }) {
  const gt = useGT();
  const { row } = props;
  return (
    <View className="flex-row items-start gap-3 py-3 android:px-4">
      <Text
        className={cn(
          "w-4 text-center font-mono text-sm",
          row.workingCopy ? "text-foreground" : "text-foreground-muted",
        )}
      >
        {row.workingCopy ? "@" : "○"}
      </Text>
      <View className="flex-1 gap-1">
        <Text
          numberOfLines={2}
          className={cn(
            "text-sm leading-snug",
            row.undescribed ? "text-foreground-muted" : "text-foreground font-t3-bold",
          )}
        >
          {row.title}
        </Text>
        <View className="flex-row flex-wrap items-center gap-2">
          <Text className="font-mono text-xs text-foreground-muted">{row.shortChangeId}</Text>
          {row.turnLabel ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-2xs font-t3-bold text-foreground-secondary">
                {row.turnLabel}
              </Text>
            </View>
          ) : null}
          {row.conflict ? (
            <Text className="text-2xs font-t3-bold text-warning-foreground">
              {gt({ context: "jj change has a conflict" })`Conflict`}
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}
