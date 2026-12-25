import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { NewThreadWorld } from "@t3tools/client-runtime/state/worlds";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { projectAutoMonogram, projectIconColorClassNames } from "../../lib/projectIcon";

type PlaceSize = "heading" | "compact";

function NewTaskPlace(props: {
  readonly size: PlaceSize;
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly worldTitle?: string;
  readonly onPress?: () => void;
}) {
  const glyph = props.worldTitle === undefined ? null : projectAutoMonogram(props.worldTitle);
  const color = glyph?.kind === "monogram" ? projectIconColorClassNames(glyph.color) : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.selected ? undefined : props.onPress}
      className="min-h-11 max-w-full justify-center active:opacity-65"
    >
      <Text
        className={cn(
          props.size === "heading"
            ? "text-2xl font-t3-bold tracking-tight"
            : "text-sm font-t3-bold",
          props.selected ? (color?.text ?? "text-foreground") : "text-foreground-muted",
        )}
        numberOfLines={1}
      >
        {props.label}
      </Text>
      <View
        className={cn(
          "h-0.5 rounded-full",
          props.selected ? (color?.solid ?? "bg-foreground") : "bg-transparent",
        )}
      />
    </Pressable>
  );
}

export function NewTaskPlaces(props: {
  readonly size: PlaceSize;
  readonly worlds: ReadonlyArray<NewThreadWorld<EnvironmentProject>>;
  readonly project: EnvironmentProject;
  readonly outsideLabel: string;
  readonly disabled: boolean;
  readonly onSelect: (project: EnvironmentProject) => void;
}) {
  const { disabled, onSelect, project, size, worlds } = props;
  return (
    <View className="max-w-full flex-row flex-wrap items-center justify-center gap-x-5">
      {worlds.map((world) => (
        <NewTaskPlace
          key={world.id}
          size={size}
          label={world.label}
          worldTitle={world.title}
          selected={world.id === project.world}
          disabled={disabled}
          onPress={() => onSelect(world.project)}
        />
      ))}
      {worlds.some((world) => world.id === project.world) ? null : (
        <NewTaskPlace size={size} label={props.outsideLabel} selected disabled={disabled} />
      )}
    </View>
  );
}

export function NewTaskMenu(props: {
  readonly disabled: boolean;
  readonly onNoProject: (() => void) | undefined;
  readonly onAllProjects: () => void;
  readonly onMachine: () => void;
  readonly onTaskWorld: (() => void) | undefined;
}) {
  const gt = useGT();
  const { onAllProjects, onMachine, onNoProject, onTaskWorld } = props;
  const items = [
    ...(onNoProject
      ? [{ id: "no-project", title: gt`No project`, image: "text.bubble", run: onNoProject }]
      : []),
    { id: "all-projects", title: gt`All projects…`, image: "folder", run: onAllProjects },
    { id: "machine", title: gt`Run on`, image: "desktopcomputer", run: onMachine },
    ...(onTaskWorld
      ? [{ id: "task-world", title: gt`Join a Task World`, image: "globe", run: onTaskWorld }]
      : []),
  ];
  const trigger = (
    <ComposerInlineControl
      accessibilityLabel={gt`More places to start this thread`}
      disabled={props.disabled}
      icon="ellipsis"
      iconOnly
      label={gt`More places to start this thread`}
      showChevron={false}
    />
  );
  if (props.disabled) return trigger;
  return (
    <Menu
      actions={items.map(({ id, image, title }) => ({ id, image, title }))}
      onPressAction={({ nativeEvent }) => items.find(({ id }) => id === nativeEvent.event)?.run()}
    >
      {trigger}
    </Menu>
  );
}
