import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { WorldId } from "@t3tools/contracts/world";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { type NewChatDraft, newChatDraftAtom, updateNewChat } from "../../state/newChat.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useNewChatContext } from "./newChatContext.ts";

function TaskWorldPicker(props: {
  readonly draft: NewChatDraft;
  readonly project: EnvironmentProject;
  readonly area: WorldId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const worldsAtom = vcsEnvironment.listTaskWorlds({
    environmentId: props.project.environmentId,
    input: { area: props.area },
  });
  const result = useAtomValue(worldsAtom);
  const retry = useAtomRefresh(worldsAtom);
  const worlds = AsyncResult.getOrElse(result, () => null)?.worlds ?? [];
  const selectedPath = props.draft.taskWorldPath ?? null;
  const choose = (path: string | null) => {
    updateNewChat({ taskWorldPath: path });
    navigation.goBack();
  };
  const check = <Icon name="checkmark" size={16} color={theme.foreground} />;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Task World")) }} />
      <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        <GroupedSection key="new">
          <GroupedRow
            icon="plus"
            title={m(msg("New Task World"))}
            subtitle={m(msg("Fresh directory for this thread"))}
            {...(selectedPath === null ? { accessory: check } : {})}
            onPress={() => choose(null)}
          />
        </GroupedSection>
        {result._tag === "Failure" ? (
          <GroupedSection key="failed">
            <GroupedRow
              icon="arrow.clockwise"
              title={m(msg("Try again"))}
              subtitle={
                errorDisplayMessage(Cause.squash(result.cause), m) ??
                m(msg("Could not load the running Task Worlds."))
              }
              onPress={retry}
            />
          </GroupedSection>
        ) : null}
        {worlds.length === 0 ? null : (
          <GroupedSection key="running">
            {worlds.map((world) => (
              <GroupedRow
                key={world.path}
                icon="globe"
                title={world.slug}
                subtitle={
                  world.repos.length > 0
                    ? m(
                        msg`${plural({ count: world.repos.length }, { one: part`${{ count: world.repos.length }} repo`, other: part`${{ count: world.repos.length }} repos` })}`,
                      )
                    : m(msg("Empty"))
                }
                {...(selectedPath === world.path ? { accessory: check } : {})}
                onPress={() => choose(world.path)}
              />
            ))}
          </GroupedSection>
        )}
      </ScrollPage>
    </View>
  );
}

export function NewChatTaskWorldScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <TaskWorldScreenContent draft={draft} />;
}

function TaskWorldScreenContent(props: { readonly draft: NewChatDraft }) {
  const { project } = useNewChatContext(props.draft);
  return project?.world == null ? null : (
    <TaskWorldPicker draft={props.draft} project={project} area={project.world} />
  );
}
