import {
  makeSendGuard,
  sendSelections,
  unsentSelections,
  withoutSelection,
} from "@t3tools/client-runtime/state/page-selections";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, ScrollView, type ScrollViewInstance, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { pageSelectionStore, queuePageMessage, usePageThread } from "./htmlRenderParts";

const END_SLACK = 4;

// The user reads this list before it goes out, so Send waits until its end has been in sight.
export function PageSelectionBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly className?: string;
}) {
  const { threadRef } = props;
  const gt = useGT();
  const resolve = useMessages();
  const threadKey = scopedThreadKey(threadRef.environmentId, threadRef.threadId);
  const entries = unsentSelections(usePageThread(threadRef), resolve);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guard] = useState(makeSendGuard);
  const list = useRef<ScrollViewInstance>(null);
  const [listHeight, setListHeight] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const [offset, setOffset] = useState(0);
  const endHidden = contentHeight - listHeight - offset > END_SLACK;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times what is on screen, which a page may swap just before a press
  useLayoutEffect(() => guard.shows(endHidden ? [] : entries), [guard, entries, endHidden]);
  if (entries.length === 0) return null;

  const send = async () => {
    if (!guard.allows()) return;
    setSending(true);
    setError(null);
    try {
      await sendSelections(pageSelectionStore, threadKey, entries, resolve, (message) =>
        queuePageMessage(threadRef, message),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not send the reply`);
    }
    setSending(false);
  };

  return (
    <View className={cn("pb-2", props.className)}>
      <View
        accessibilityLabel={gt`Selected on the page, not sent yet`}
        className="flex-row items-end gap-3 rounded-2xl border border-border bg-card py-2 pl-3.5 pr-2"
      >
        <ScrollView
          ref={list}
          className="max-h-56 shrink flex-1"
          keyboardShouldPersistTaps="handled"
          scrollEventThrottle={32}
          onLayout={({ nativeEvent }) => setListHeight(nativeEvent.layout.height)}
          onContentSizeChange={(_width, height) => setContentHeight(height)}
          onScroll={({ nativeEvent }) => setOffset(nativeEvent.contentOffset.y)}
        >
          {entries.map((entry) => (
            <View key={entry.key} className="min-h-10 flex-row items-center gap-2">
              <View className="min-w-0 flex-1 py-0.5">
                <Text className="text-xs text-foreground-secondary" numberOfLines={1}>
                  {entry.title}
                </Text>
                <Text className="text-sm text-foreground">{entry.text}</Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Take back: ${{ selection: entry.title }}`}
                hitSlop={8}
                className="size-8 items-center justify-center active:opacity-60"
                onPress={() =>
                  pageSelectionStore.update(threadKey, (current) =>
                    withoutSelection(current, entry),
                  )
                }
              >
                <SymbolView name="xmark" size={12} tintColorClassName="accent-icon-muted" />
              </Pressable>
            </View>
          ))}
          {error === null ? null : (
            <Text accessibilityLiveRegion="polite" className="py-1 text-sm text-danger-foreground">
              {error}
            </Text>
          )}
        </ScrollView>
        <View>
          <Button
            label={
              endHidden
                ? gt`Show the rest`
                : entries.length === 1
                  ? gt({ context: "verb" })`Send`
                  : gt({ context: "verb" })`Send all ${{ count: entries.length }}`
            }
            tone="primary"
            size="compact"
            disabled={sending}
            onPress={() => {
              if (endHidden) list.current?.scrollToEnd({ animated: true });
              else void send();
            }}
          />
        </View>
      </View>
    </View>
  );
}
