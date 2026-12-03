import { useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { threadMoves } from "../../state/threadMoves";
import { useAtomCommand } from "../../state/use-atom-command";

const TITLE = msg("Move to another host");

type MoveState =
  | { readonly status: "idle" }
  | { readonly status: "moving" }
  | { readonly status: "failed"; readonly message: string };

type ThreadMoveTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** Picks a linked host for a world thread and starts the move; the thread shows its steps. */
export function ThreadMoveSheet({ route }: StaticScreenProps<ThreadMoveTarget>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environmentId, threadId } = route.params;
  const title = useQuietThreadShell(scopeThreadRef(environmentId, threadId))?.title ?? null;
  const query = useEnvironmentQuery(threadMoves.targets({ environmentId, input: { threadId } }));
  const canMove = useAtomValue(threadMoves.move.permissionAtom(environmentId));
  const move = useAtomCommand(threadMoves.move, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [state, setState] = useState<MoveState>({ status: "idle" });
  const moving = state.status === "moving";
  const close = () => navigation.goBack();
  usePreventRemove(moving, () => {});

  const blocked = query.data?.blocked ?? null;
  const targets = query.data?.targets ?? [];
  const admissible = targets.filter((target) => target.admissible);
  const only = admissible.length === 1 ? admissible[0]!.environmentId : null;
  const selected = admissible.find((target) => target.environmentId === (picked ?? only)) ?? null;

  const start = async () => {
    if (selected === null) return;
    setState({ status: "moving" });
    const result = await move({
      environmentId,
      input: { threadId, environmentId: selected.environmentId },
    });
    if (result._tag === "Success") {
      setState({ status: "idle" });
      close();
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setState({ status: "idle" });
      return;
    }
    setState({
      status: "failed",
      message:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("Could not move the thread."),
    });
  };

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <View className="flex-row gap-3">
        <View className="size-10 items-center justify-center rounded-full border border-border bg-card">
          <SymbolView
            name="arrow.left.arrow.right"
            size={18}
            tintColorClassName="accent-foreground"
          />
        </View>
        <View className="min-w-0 flex-1 gap-1">
          {title === null ? null : (
            <Text className="text-sm font-t3-medium text-foreground" numberOfLines={2}>
              {title}
            </Text>
          )}
          <Text className="text-sm leading-normal text-foreground-secondary">
            <T>
              Its files, commits, jj changes and home changes go along; running processes, dev
              servers and open terminals stop, and node_modules stays behind.
            </T>
          </Text>
        </View>
      </View>
      {blocked === null ? null : (
        <Notice
          icon="exclamationmark.triangle"
          message={gt("It can't move now: {reason}", { reason: blocked })}
        />
      )}
      {query.data === null ? (
        <Text
          className={
            query.error === null
              ? "text-sm text-foreground-muted"
              : "text-sm text-danger-foreground"
          }
        >
          {query.error ?? gt("Asking the linked hosts…")}
        </Text>
      ) : targets.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {gt("This host has no full-access link to another host.")}
        </Text>
      ) : (
        <ListSection
          title={gt("Host", { $context: "label for a list of machines a thread can move to" })}
        >
          {targets.map((target, index) => (
            <ListChoiceRow
              key={target.environmentId}
              label={target.label}
              {...(target.note === null ? {} : { description: target.note })}
              selected={selected?.environmentId === target.environmentId}
              separated={index > 0}
              disabled={!target.admissible || blocked !== null || moving}
              onPress={() => setPicked(target.environmentId)}
            />
          ))}
        </ListSection>
      )}
      {state.status === "failed" ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {state.message}
        </Text>
      ) : null}
      <Button
        label={
          moving
            ? gt("Starting the move…")
            : selected === null
              ? gt("Move", { $context: "verb, moves a thread to another machine" })
              : gt("Move to {label}", { label: selected.label })
        }
        tone="primary"
        fullWidth
        loading={moving}
        disabled={!canMove || blocked !== null || selected === null}
        onPress={() => void start()}
      />
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader
          presentation="native"
          title={m(TITLE)}
          onClose={close}
          dismissDisabled={moving}
        />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
