import { View } from "nitro-ui-renderer";

import { useTheme } from "../../ui/theme.ts";
import { useVoiceLevels } from "./voiceSession.ts";

const HEIGHT = 20;
const BAR_WIDTH = 3;
const BAR_GAP = 2;
const BAR_MIN_HEIGHT = 3;

/** The running recording's level as bars, as many as fit in `width`. */
export function VoiceLevelBars(props: { readonly width: number }) {
  const theme = useTheme();
  const levels = useVoiceLevels();
  const count = Math.floor((props.width + BAR_GAP) / (BAR_WIDTH + BAR_GAP));
  const barStyle = { background: theme.secondary, cornerRadius: BAR_WIDTH / 2 };
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{
        width: props.width,
        height: HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
      }}
    >
      {levels.slice(-count).map((value, index) => (
        <View
          // Bars are positional: index is the slot, its height the level shifting through it.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          layout={{ width: BAR_WIDTH, height: BAR_MIN_HEIGHT + value * (HEIGHT - BAR_MIN_HEIGHT) }}
          style={barStyle}
        />
      ))}
    </View>
  );
}
