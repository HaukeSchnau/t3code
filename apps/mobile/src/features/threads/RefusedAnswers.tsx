import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { messageWords } from "@t3tools/client-runtime/state/page-selections";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { editPendingThreadMessage } from "../../state/edit-pending-thread-message";
import {
  modifyThreadOutboxMessage,
  threadOutboxManager,
  threadOutboxRevision,
} from "../../state/thread-outbox";
import { removeThreadOutboxMessage } from "../../state/thread-outbox-removal";
import { readThreadAsks } from "./htmlRenderParts";

/**
 * The thread's answer or objection that the server refused, with all it says. It has no other place,
 * so each place that shows the thread's page or its asks shows this too.
 */
export function RefusedAnswers(props: {
  readonly threadRef: ScopedThreadRef;
  /** What Edit can't select again waits in the thread's composer. */
  readonly onEditInComposer?: () => void;
  readonly className?: string;
}) {
  const { threadRef, onEditInComposer } = props;
  const gt = useGT();
  const resolve = useMessages();
  const threadKey = scopedThreadKey(threadRef.environmentId, threadRef.threadId);
  const message = useAtomValue(threadOutboxManager.queuedMessagesByThreadKeyAtom, (queues) =>
    queues[threadKey]?.find(({ refused }) => refused !== undefined),
  );
  const [busy, setBusy] = useState(false);
  if (message === undefined) return null;

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } catch (cause) {
      Dialog.alert(
        gt`Could not change the message`,
        errorDisplayMessage(cause, resolve) ?? gt`Please try again.`,
      );
    }
    setBusy(false);
  };
  const retry = () =>
    modifyThreadOutboxMessage(message.messageId, ({ refused, ...current }) =>
      // The server answers the old command again with its refusal.
      refused === undefined ? null : { ...current, commandId: CommandId.make(uuidv4()) },
    );
  const edit = async () => {
    if (await editPendingThreadMessage(message, readThreadAsks(threadRef))) onEditInComposer?.();
  };
  const discard = () => removeThreadOutboxMessage(message, threadOutboxRevision(message.messageId));

  return (
    <View className={cn("pb-2", props.className)}>
      <View
        accessibilityLabel={gt`Not delivered`}
        className="gap-2 rounded-2xl border border-danger-border bg-card px-3.5 py-3"
      >
        <Text accessibilityLiveRegion="polite" className="text-xs text-danger-foreground">
          {gt`Not delivered: ${{ reason: message.refused }}`}
        </Text>
        <ScrollView className="max-h-40">
          <Text selectable className="text-sm text-foreground">
            {messageWords(message)}
          </Text>
        </ScrollView>
        <View className="flex-row flex-wrap items-center gap-2">
          <Button
            label={gt({ context: "verb" })`Retry`}
            tone="primary"
            size="compact"
            disabled={busy}
            onPress={() => void run(retry)}
          />
          <Button
            label={gt({ context: "verb" })`Edit`}
            size="compact"
            disabled={busy}
            onPress={() => void run(edit)}
          />
          <Button
            label={gt({ context: "verb" })`Discard`}
            tone="text"
            size="compact"
            disabled={busy}
            onPress={() => void run(discard)}
          />
        </View>
      </View>
    </View>
  );
}
