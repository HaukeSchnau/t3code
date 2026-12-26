import {
  hasUnreadRow,
  SELECTIONS_SETTLE_MS,
  selectionsKey,
  sendSelections,
  unsentSelections,
  withoutSelection,
} from "@t3tools/client-runtime/state/page-selections";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, type ScrollViewInstance, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { pageSelectionStore } from "../../state/page-selections";
import { clearThreadComposerError } from "../../state/thread-composer-error";
import { queuePageMessage, usePageThread } from "./htmlRenderParts";

const END_SLACK = 4;
/** What stays in sight when the list moves on by a screen. */
const SCREEN_OVERLAP = 24;

// The user reads this list before it goes out, so Send comes only after its end, a screen at a time,
// and waits after each change and once the end comes into sight.
export function PageSelectionBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly className?: string;
}) {
  const { threadRef } = props;
  const gt = useGT();
  const resolve = useMessages();
  const threadKey = scopedThreadKey(threadRef.environmentId, threadRef.threadId);
  const pageThread = usePageThread(threadRef);
  const entries = unsentSelections(pageThread, resolve);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = useRef<ScrollViewInstance>(null);
  const [listHeight, setListHeight] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const [offset, setOffset] = useState(0);
  const read = useRef(entries);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the native list scrolls: what changed may stand above what is in sight, so the user reads from the start again
  useEffect(() => {
    if (hasUnreadRow(read.current, entries)) {
      list.current?.scrollTo({ y: 0, animated: false });
      setOffset(0);
    }
    read.current = entries;
  });
  const overflows = contentHeight - listHeight > END_SLACK;
  const endHidden = contentHeight - listHeight - offset > END_SLACK;
  const shown = endHidden ? null : selectionsKey(entries);
  const [settled, setSettled] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times what is on screen, which a page may swap just before a press
  useEffect(() => {
    const timer = setTimeout(setSettled, SELECTIONS_SETTLE_MS, shown);
    return () => {
      clearTimeout(timer);
      // What comes back after a change waits again.
      setSettled(null);
    };
  }, [shown]);
  if (entries.length === 0) return null;

  const send = async () => {
    setSending(true);
    setError(null);
    // What an earlier try failed with is no longer true.
    clearThreadComposerError(threadKey);
    try {
      await sendSelections(
        entries,
        pageThread,
        resolve,
        async (message) => {
          // When the server refuses it, what it said returns to this bar.
          await queuePageMessage(threadRef, { ...message, restoreToDraft: false });
          return true;
        },
        (change) => pageSelectionStore.update(threadKey, change),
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
                <Text className="text-xs text-foreground-secondary">{entry.title}</Text>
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
        {/* One width in every state: a new one would wrap the list anew and hide its end again. */}
        <View className={overflows ? "w-40" : "max-w-40"}>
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
            fullWidth={overflows}
            disabled={sending || (!endHidden && settled !== shown)}
            onPress={() => {
              if (!endHidden) return void send();
              list.current?.scrollTo({ y: offset + listHeight - SCREEN_OVERLAP, animated: true });
            }}
          />
        </View>
      </View>
    </View>
  );
}
