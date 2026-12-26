import { projectWorkspaceGroups } from "@t3tools/client-runtime/state/workspaces";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import { useGT, plural, part } from "gt-react-native";
import { useMemo, useState } from "react";
import { ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { updateComposerDraftSettings } from "../../state/use-composer-drafts";
import { vcsEnvironment } from "../../state/vcs";
import { useArchivedThreadSnapshots } from "../archive/useArchivedThreadSnapshots";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { PickerSurface, ToggleRow } from "./NewTaskContextPickerScreens";
import { useNewTaskFlow } from "./new-task-flow-provider";

const EMPTY_ENVIRONMENT_IDS: ReadonlyArray<EnvironmentId> = [];

/**
 * Choose a new workspace, the project checkout, or a workspace other
 * threads already use (patches/workspaces.md). Settled workspaces are found
 * through search or Show settled, which load archived threads on demand.
 */
export function NewTaskWorkspacePickerRouteScreen() {
  const gt = useGT();
  const flow = useNewTaskFlow();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const project = flow.selectedProject;
  const projectWorld = flow.isTaskWorldProject ? (project?.world ?? null) : null;
  const [query, setQuery] = useState("");
  const [showSettled, setShowSettled] = useState(false);
  const threads = useThreadShells();
  const taskWorldsQuery = useEnvironmentQuery(
    project !== null && projectWorld !== null
      ? vcsEnvironment.listTaskWorlds({
          environmentId: project.environmentId,
          input: { area: projectWorld },
        })
      : null,
  );
  const filteredTaskWorlds = useMemo(() => {
    const worlds = taskWorldsQuery.data?.worlds ?? [];
    const normalized = query.trim().toLowerCase();
    if (normalized.length === 0) return worlds;
    return worlds.filter(
      (world) =>
        world.slug.toLowerCase().includes(normalized) ||
        world.path.toLowerCase().includes(normalized),
    );
  }, [taskWorldsQuery.data?.worlds, query]);
  const archiveEnvironmentIds = useMemo(
    () =>
      project && projectWorld === null && (showSettled || query.trim().length > 0)
        ? [project.environmentId]
        : EMPTY_ENVIRONMENT_IDS,
    [project, projectWorld, showSettled, query],
  );
  const archive = useArchivedThreadSnapshots(archiveEnvironmentIds);
  const workspaces = useMemo(
    () =>
      project === null || projectWorld !== null
        ? []
        : projectWorkspaceGroups({
            projectId: project.id,
            threads: threads.filter((thread) => thread.environmentId === project.environmentId),
            archived: archive.snapshots,
            query,
            showSettled,
          }),
    [project, projectWorld, threads, archive.snapshots, query, showSettled],
  );

  const selectWorkspace = (path: string | null, branch: string | null) => {
    if (flow.draftKey !== null) {
      updateComposerDraftSettings(flow.draftKey, {
        workspaceSelection: {
          mode: "local",
          branch,
          worktreePath: path,
          ...(flow.startFromOrigin ? { startFromOrigin: true } : {}),
        },
      });
    }
    navigation.goBack();
  };
  const isNew = flow.workspaceMode === "worktree";

  if (projectWorld !== null) {
    return (
      <View className="flex-1 bg-sheet" collapsable={false}>
        <AppBar title={gt`Task World`} hideBottomBorder onBack={() => navigation.goBack()} />
        <ScreenContent>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{
              padding: 16,
              paddingBottom: Math.max(insets.bottom, 16) + 16,
              gap: 16,
            }}
          >
            <PickerSurface>
              <SelectionRow
                title={gt`New Task World`}
                subtitle={gt`Fresh directory for this thread`}
                selected={flow.selectedWorktreePath === null}
                onPress={() => selectWorkspace(null, null)}
                isLast
              />
            </PickerSurface>
            <TextInput
              accessibilityLabel={gt`Find task world`}
              placeholder={gt`Find task world…`}
              value={query}
              onChangeText={setQuery}
              autoCorrect={false}
              autoCapitalize="none"
              className="rounded-xl bg-grouped-card px-4 py-3 text-base text-foreground"
            />
            <PickerSurface>
              {filteredTaskWorlds.map((world, index) => {
                const detailParts = [
                  world.repos.length > 0
                    ? gt`${plural({ count: world.repos.length }, { one: part`${{ count: world.repos.length }} repo`, other: part`${{ count: world.repos.length }} repos` })}`
                    : gt`Empty`,
                  world.threadCount > 0
                    ? gt`${plural({ count: world.threadCount }, { one: part`${{ count: world.threadCount }} thread`, other: part`${{ count: world.threadCount }} threads` })}`
                    : null,
                ].filter((item): item is string => item !== null);
                return (
                  <SelectionRow
                    key={world.path}
                    title={world.slug}
                    subtitle={detailParts.join(" · ")}
                    selected={flow.selectedWorktreePath === world.path}
                    onPress={() => selectWorkspace(world.path, null)}
                    isLast={index === filteredTaskWorlds.length - 1}
                  />
                );
              })}
              {filteredTaskWorlds.length === 0 ? (
                <Text className="p-4 text-sm text-foreground-muted">
                  {taskWorldsQuery.isPending
                    ? gt`Loading task worlds…`
                    : (taskWorldsQuery.error ?? gt`No existing task worlds.`)}
                </Text>
              ) : null}
            </PickerSurface>
          </ScrollView>
        </ScreenContent>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-sheet" collapsable={false}>
      <AppBar title={gt`Workspace`} hideBottomBorder onBack={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            padding: 16,
            paddingBottom: Math.max(insets.bottom, 16) + 16,
            gap: 16,
          }}
        >
          <PickerSurface>
            <SelectionRow
              title={gt`New workspace`}
              subtitle={gt`A separate copy for this task`}
              selected={isNew}
              onPress={() => {
                flow.setWorkspaceMode("worktree");
                navigation.goBack();
              }}
            />
            <SelectionRow
              title={gt`Project checkout`}
              selected={!isNew && flow.selectedWorktreePath === null}
              onPress={() => {
                if (flow.draftKey !== null) {
                  updateComposerDraftSettings(flow.draftKey, {
                    workspaceSelection: {
                      mode: "local",
                      branch: null,
                      worktreePath: null,
                      ...(flow.startFromOrigin ? { startFromOrigin: true } : {}),
                    },
                  });
                }
                navigation.goBack();
              }}
              isLast
            />
          </PickerSurface>
          <TextInput
            accessibilityLabel={gt`Find workspace`}
            placeholder={gt`Find workspace…`}
            value={query}
            onChangeText={setQuery}
            autoCorrect={false}
            autoCapitalize="none"
            className="rounded-xl bg-grouped-card px-4 py-3 text-base text-foreground"
          />
          <PickerSurface>
            {workspaces.map((workspace, index) => (
              <SelectionRow
                key={workspace.key}
                title={workspace.label}
                subtitle={
                  workspace.runningCount > 0
                    ? gt`${plural({ threadCount: workspace.threadCount }, { one: part`${{ threadCount: workspace.threadCount }} thread`, other: part`${{ threadCount: workspace.threadCount }} threads` })} · ${{ runningCount: workspace.runningCount }} running`
                    : workspace.settled
                      ? gt`${plural({ threadCount: workspace.threadCount }, { one: part`${{ threadCount: workspace.threadCount }} thread`, other: part`${{ threadCount: workspace.threadCount }} threads` })} · Settled`
                      : gt`${plural({ threadCount: workspace.threadCount }, { one: part`${{ threadCount: workspace.threadCount }} thread`, other: part`${{ threadCount: workspace.threadCount }} threads` })}`
                }
                selected={!isNew && flow.selectedWorktreePath === workspace.path}
                onPress={() => selectWorkspace(workspace.path, workspace.branch)}
                isLast={index === workspaces.length - 1}
              />
            ))}
            {workspaces.length === 0 ? (
              <Text className="p-4 text-sm text-foreground-muted">
                {archive.isLoading
                  ? gt`Loading settled workspaces…`
                  : (archive.error ?? gt`No matching workspaces.`)}
              </Text>
            ) : null}
          </PickerSurface>
          <PickerSurface>
            <ToggleRow
              title={gt`Show settled`}
              value={showSettled}
              onValueChange={setShowSettled}
            />
          </PickerSurface>
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
