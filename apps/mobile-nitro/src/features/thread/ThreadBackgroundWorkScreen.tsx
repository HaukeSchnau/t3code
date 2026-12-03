import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BACKGROUND_WORK_STOP_RETRY_AFTER_MS,
  type PendingBackgroundWorkItem,
  type PendingBackgroundWorkPresentation,
  presentPendingBackgroundWork,
  splitPendingBackgroundWork,
} from "@t3tools/client-runtime/state/thread-execution";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SurfaceFrame } from "../../ui/SurfaceFrame.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

const KIND_LABELS = {
  subagent: msg("Subagent"),
  command: msg({ context: "noun, a running shell command" })`Command`,
  monitor: msg({ context: "noun, a background watcher task" })`Monitor`,
  background_task: msg("Background task"),
} as const;

const KIND_ICONS = {
  subagent: "person.2",
  command: "terminal",
  monitor: "clock",
  background_task: "terminal",
} as const;

function usePendingBackgroundWork(threadRef: ScopedThreadRef, resolve: MessageResolver) {
  const tasks = useAtomValue(
    environmentThreadShells.threadShellAtom(threadRef),
    (shell) => shell?.pendingBackgroundTasks,
  );
  return { tasks: tasks ?? [], presentation: presentPendingBackgroundWork(tasks ?? [], resolve) };
}

function BackgroundWorkRow(props: {
  readonly item: PendingBackgroundWorkItem;
  readonly onOpen: (item: PendingBackgroundWorkItem) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const row = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingTop: 14,
        paddingBottom: 14,
      }}
    >
      <Icon
        name={item.needsUserAction ? "user.exclamation" : KIND_ICONS[item.kind]}
        size={15}
        color={item.needsUserAction ? theme.foreground : theme.muted}
      />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {item.label}
        </Text>
        <Text fontSize={12} color={theme.muted}>
          {item.needsUserAction
            ? m(msg`Waiting on you · ${{ kind: m(KIND_LABELS[item.kind]) }}`)
            : m(KIND_LABELS[item.kind])}
        </Text>
      </View>
      {item.childThreadId === undefined ? null : (
        <Icon name="chevron.right" size={12} color={theme.iconSubtle} />
      )}
    </View>
  );
  return (
    <View>
      {item.childThreadId === undefined ? (
        row
      ) : (
        <Pressable onPress={() => props.onOpen(item)}>{row}</Pressable>
      )}
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
    </View>
  );
}

/** apps/mobile's ThreadBackgroundWorkSheet: what the thread still runs after its turn ended. */
export function ThreadBackgroundWorkScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadBackgroundWork"];
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const { presentation } = usePendingBackgroundWork(threadRef, m);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <ScrollPage paddingHorizontal={20} paddingBottom={24}>
        {presentation === null ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("Nothing running in the background."))}
          </Text>
        ) : (
          presentation.items.map((item) => (
            <BackgroundWorkRow
              key={item.taskId}
              item={item}
              onOpen={(opened) => {
                if (opened.childThreadId === undefined) return;
                navigation.replace("Thread", {
                  environmentId: threadRef.environmentId,
                  threadId: opened.childThreadId,
                  title: opened.label,
                  subtitle: "",
                });
              }}
            />
          ))
        )}
      </ScrollPage>
    </View>
  );
}

/**
 * apps/mobile's background status lines above the composer: work only the user can finish, then
 * (while `showBackground`) what still runs, each opening the list. One Stop interrupts the whole
 * run, so both lines share its state and only one offers it. An accepted Stop stays pending
 * while those tasks are listed, for a while.
 */
export function BackgroundWorkLines(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canOperate: boolean;
  readonly showBackground: boolean;
  readonly onClose: (() => void) | null;
}) {
  const m = useMessages();
  const { tasks } = usePendingBackgroundWork(props.threadRef, m);
  const { userAction, background } = splitPendingBackgroundWork(tasks, m);
  const [stop, setStop] = useState<{
    readonly taskIds: ReadonlyArray<string>;
    readonly accepted: boolean;
  } | null>(null);
  const accepted = stop?.accepted === true;
  // An accepted Stop gives up waiting after a while, so a task that keeps running can be stopped again.
  useEffect(() => {
    if (!accepted) return;
    const timer = setTimeout(() => setStop(null), BACKGROUND_WORK_STOP_RETRY_AFTER_MS);
    return () => clearTimeout(timer);
  }, [accepted]);
  const pending =
    stop !== null && (!stop.accepted || tasks.some((task) => stop.taskIds.includes(task.taskId)));

  const runStop = async () => {
    if (pending || !props.canOperate) return;
    setStop({ taskIds: tasks.map((task) => task.taskId), accepted: false });
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.interruptTurn,
      {
        environmentId: props.threadRef.environmentId,
        input: { threadId: props.threadRef.threadId },
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      setStop((current) => (current === null ? null : { ...current, accepted: true }));
      return;
    }
    setStop(null);
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      void showAlert(
        mNow(msg("Could not update thread")),
        errorDisplayMessage(error, mNow) ?? mNow(msg("Try again.")),
      );
    }
  };
  const showBackground = props.showBackground && background !== null;
  const stopControl = { pending, canOperate: props.canOperate, onStop: () => void runStop() };

  return (
    <>
      {userAction === null ? null : (
        <BackgroundWorkLine
          threadRef={props.threadRef}
          icon="user.exclamation"
          title={userAction.title}
          detail={undefined}
          stop={showBackground ? null : stopControl}
          onClose={null}
        />
      )}
      {showBackground ? (
        <BackgroundWorkLine
          threadRef={props.threadRef}
          icon={background.waiting ? "person.2" : "terminal"}
          {...backgroundStatus(background, m)}
          stop={stopControl}
          onClose={props.onClose}
        />
      ) : null}
    </>
  );
}

/** A lone named task reads as its status, then its name, so a long name truncates first. */
function backgroundStatus(presentation: PendingBackgroundWorkPresentation, m: MessageResolver) {
  const singleItem = presentation.items.length === 1 ? presentation.items[0] : undefined;
  const hasNamedSingleItem =
    singleItem !== undefined &&
    presentation.title.includes(" · ") &&
    presentation.title.endsWith(singleItem.label);
  if (!hasNamedSingleItem) return { title: presentation.title, detail: undefined };
  return {
    title: presentation.waiting
      ? m(msg({ context: "thread status" })`Waiting`)
      : m(msg({ context: "thread status" })`Running`),
    detail: singleItem.label,
  };
}

function BackgroundWorkLine(props: {
  readonly threadRef: ScopedThreadRef;
  readonly icon: string;
  readonly title: string;
  readonly detail: string | undefined;
  readonly stop: {
    readonly pending: boolean;
    readonly canOperate: boolean;
    readonly onStop: () => void;
  } | null;
  readonly onClose: (() => void) | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { stop, detail } = props;
  return (
    <SurfaceFrame
      tokens={theme.surfaceTokens.card}
      cornerRadius={16}
      contentLayout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 40,
        paddingLeft: 12,
        paddingRight: 6,
      }}
    >
      {props.onClose ? (
        <Pressable
          onPress={props.onClose}
          layout={{ width: 28, height: 28, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={11} color={theme.iconMuted} />
        </Pressable>
      ) : null}
      <Pressable
        onPress={() => {
          props.onClose?.();
          navigation.push("ThreadBackgroundWork", props.threadRef);
        }}
        layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40 }}
      >
        <Icon name={props.icon} size={13} color={theme.iconMuted} />
        <View
          layout={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
          }}
        >
          <Text
            fontSize={12}
            fontWeight="medium"
            color={detail === undefined ? theme.muted : theme.secondary}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: detail === undefined ? 1 : 0 }}
          >
            {props.title}
          </Text>
          {detail === undefined ? null : (
            <Text
              fontSize={12}
              color={theme.muted}
              numberOfLines={1}
              iosRenderer="label"
              ellipsizeMode="tail"
              layout={{ flex: 1, minWidth: 0 }}
            >
              {detail}
            </Text>
          )}
        </View>
      </Pressable>
      {stop === null ? null : (
        <Pressable
          onPress={stop.onStop}
          layout={{ height: 28, justifyContent: "center", paddingLeft: 10, paddingRight: 10 }}
          style={{
            background: theme.subtle,
            cornerRadius: 14,
            opacity: !stop.canOperate || stop.pending ? 0.4 : 1,
          }}
        >
          <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
            {stop.pending ? m(msg("Stopping...")) : m(msg({ context: "verb, button" })`Stop`)}
          </Text>
        </Pressable>
      )}
    </SurfaceFrame>
  );
}
