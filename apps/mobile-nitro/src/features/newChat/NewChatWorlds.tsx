import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type NewThreadWorld, newThreadWorlds } from "@t3tools/client-runtime/state/worlds";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { moveNewChatToProject } from "../../state/newChat.ts";
import { readNewThreadProject } from "../../state/newThreadProject.ts";
import { connectedEnvironmentIdsAtom } from "../../state/threadList.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { projectChipColors, useTheme } from "../../ui/theme.ts";

export function useNewThreadWorlds(preferredEnvironmentId: EnvironmentId | null) {
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const connectedEnvironmentIds = useAtomValue(connectedEnvironmentIdsAtom);
  return newThreadWorlds({
    projects,
    preferredEnvironmentId,
    connectedEnvironmentIds: new Set(connectedEnvironmentIds),
  });
}

type PlaceSize = "heading" | "compact";

function NewChatPlace(props: {
  readonly size: PlaceSize;
  readonly label: string;
  readonly selected: boolean;
  readonly worldTitle?: string;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const { selected, worldTitle } = props;
  const color =
    worldTitle === undefined ? theme.foreground : projectChipColors(worldTitle).foreground;
  return (
    <Pressable
      onPress={() => {
        if (!selected) props.onPress?.();
      }}
      layout={{ minHeight: 44, justifyContent: "center", flexShrink: 1 }}
    >
      <Text
        fontSize={props.size === "heading" ? 24 : 14}
        fontWeight="bold"
        color={selected ? color : theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        ellipsizeMode="tail"
      >
        {props.label}
      </Text>
      <View
        layout={{ height: 2 }}
        style={{ background: color, cornerRadius: 1, opacity: selected ? 1 : 0 }}
      />
    </Pressable>
  );
}

export function NewChatPlaces(props: {
  readonly size: PlaceSize;
  readonly worlds: ReadonlyArray<NewThreadWorld<EnvironmentProject>>;
  readonly project: EnvironmentProject;
  readonly outsideLabel: string;
  readonly disabled: boolean;
}) {
  const { disabled, project, size, worlds } = props;
  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "center",
        columnGap: 20,
      }}
    >
      {worlds.map((world) => (
        <NewChatPlace
          key={world.id}
          size={size}
          label={world.label}
          worldTitle={world.title}
          selected={world.id === project.world}
          onPress={() => {
            if (!disabled) moveNewChatToProject(readNewThreadProject(world.project));
          }}
        />
      ))}
      {worlds.some((world) => world.id === project.world) ? null : (
        <NewChatPlace key="outside" size={size} label={props.outsideLabel} selected />
      )}
    </View>
  );
}

export function NewChatMenu(props: {
  readonly onNoProject: (() => void) | undefined;
  readonly onAllProjects: () => void;
  readonly onMachine: () => void;
  readonly onTaskWorld: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { onAllProjects, onMachine, onNoProject, onTaskWorld } = props;
  const items = [
    ...(onNoProject
      ? [
          {
            id: "no-project",
            title: m(msg("No project")),
            systemImage: "text.bubble",
            run: onNoProject,
          },
        ]
      : []),
    {
      id: "all-projects",
      title: m(msg("All projects…")),
      systemImage: "folder",
      run: onAllProjects,
    },
    { id: "machine", title: m(msg("Run on")), systemImage: "desktopcomputer", run: onMachine },
    ...(onTaskWorld
      ? [
          {
            id: "task-world",
            title: m(msg("Join a Task World")),
            systemImage: "globe",
            run: onTaskWorld,
          },
        ]
      : []),
  ];
  return (
    <View layout={{ width: 40, height: 44, alignItems: "center", justifyContent: "center" }}>
      <Icon name="ellipsis" size={16} color={theme.iconMuted} />
      <MenuOverlay
        accessibilityTitle={m(msg("More places to start this thread"))}
        items={items.map(({ id, systemImage, title }) => ({
          id,
          title,
          systemImage,
          group: "",
          on: false,
        }))}
        onSelect={(id) => items.find((item) => item.id === id)?.run()}
      />
    </View>
  );
}
