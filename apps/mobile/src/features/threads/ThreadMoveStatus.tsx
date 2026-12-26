import { threadMoveLine } from "@t3tools/client-runtime/state/thread-moves";
import type { ThreadMove } from "@t3tools/contracts/capsules";
import { useMessages } from "gt-react-native";
import { View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { formatBytes } from "@t3tools/shared/formatBytes";

const SYMBOL = {
  moving: "arrow.left.arrow.right",
  moved: "arrow.left.arrow.right",
  failed: "exclamationmark.triangle",
  arrived: "arrow.left.arrow.right",
  shelved: "archivebox",
} as const;

/** A world thread's move or shelve, above the composer: the step while it moves, the outcome after. */
export function ThreadMoveStatus(props: { readonly move: ThreadMove | null | undefined }) {
  const messages = useMessages();
  const line = threadMoveLine(props.move, formatBytes, messages);
  if (line === null) return null;
  const failed = line.state === "failed";
  return (
    <View className="flex-row items-start gap-2 px-4 pb-2" accessibilityRole="summary">
      <View className="pt-0.5">
        <SymbolView
          name={SYMBOL[line.state]}
          size={12}
          tintColorClassName={failed ? "accent-danger-foreground" : "accent-foreground-muted"}
        />
      </View>
      <View className="min-w-0 flex-1">
        <Text
          className={failed ? "text-xs text-danger-foreground" : "text-xs text-foreground-muted"}
          numberOfLines={3}
        >
          {line.text}
        </Text>
        {line.detail === null ? null : (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {line.detail}
          </Text>
        )}
      </View>
    </View>
  );
}
