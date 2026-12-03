import type { VoiceInputErrorCode, VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { memo, use, useEffect, useRef } from "react";
import {
  AccessibilityInfo,
  Linking,
  Platform,
  Pressable,
  View,
  type GestureResponderEvent,
} from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  withTiming,
  withSpring,
  type SharedValue,
} from "react-native-reanimated";

import { ComposerSurface } from "../../components/ComposerSurface";
import { ComposerSendPillSlot } from "../../components/ComposerToolbar";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { voiceInputAtom } from "./VoiceInputProvider";

const DICTATION_TIMING = {
  duration: 220,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
} as const;
const WAVEFORM_SPRING = {
  stiffness: 340,
  damping: 30,
  reduceMotion: ReduceMotion.System,
} as const;

const WaveformBar = memo(function WaveformBar(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly distance: number;
  readonly height: number;
}) {
  const { audioLevels, distance, height } = props;
  const animatedStyle = useAnimatedStyle(() => {
    const level = audioLevels.value[VOICE_WAVEFORM_SAMPLE_COUNT - 1 - distance] ?? 0;
    const amplitude = level * (1 - distance * 0.1);
    return {
      opacity: withTiming(0.28 + amplitude * 0.72, DICTATION_TIMING),
      transform: [{ scaleY: withSpring((2 + amplitude * (height - 2)) / height, WAVEFORM_SPRING) }],
    };
  });

  return (
    <Animated.View
      className="w-[3px] rounded-full bg-foreground"
      style={[{ height }, animatedStyle]}
    />
  );
});

export const CompactVoiceWaveform = memo(function CompactVoiceWaveform(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly compact?: boolean;
  readonly height?: number | undefined;
}) {
  const radius = props.compact === false ? VOICE_WAVEFORM_SAMPLE_COUNT - 1 : 3;
  const height = props.compact === false ? Math.min(24, props.height ?? 24) : 14;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="shrink flex-row items-center justify-center gap-[3px] overflow-hidden"
      style={{ height }}
    >
      {Array.from({ length: radius * 2 + 1 }, (_, index) => (
        <WaveformBar
          key={index}
          audioLevels={props.audioLevels}
          height={height}
          distance={Math.abs(index - radius)}
        />
      ))}
    </View>
  );
});

export function VoiceWaveform(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly height?: number;
}) {
  return (
    <View className="flex-1 items-center justify-center">
      <CompactVoiceWaveform audioLevels={props.audioLevels} compact={false} height={props.height} />
    </View>
  );
}
const LEVEL_PILL_WIDTH = 160;
const LEVEL_PILL_BAR_HEIGHT = 20;

/** The level for a draft that already had text when dictation began, floated above the composer. */
export function ComposerDictationLevelPill(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
}) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      className="items-center"
    >
      <ComposerSurface
        animateLayout={false}
        style={{ borderRadius: 18, borderCurve: "circular", paddingHorizontal: 12 }}
      >
        <View className="h-9 flex-row items-center" style={{ width: LEVEL_PILL_WIDTH }}>
          <VoiceWaveform audioLevels={props.audioLevels} height={LEVEL_PILL_BAR_HEIGHT} />
        </View>
      </ComposerSurface>
    </View>
  );
}

/**
 * What a failed dictation has to say. Silence is not a failure: it is a quiet note that clears
 * itself. `floating` gives the row its own surface for use above the composer, so it adds no height.
 */
export function ComposerDictationError(props: {
  readonly error: string | null;
  readonly code?: VoiceInputErrorCode | undefined;
  readonly floating?: boolean;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const heardNothing = props.error !== null && props.code === "no-speech";
  const settings = props.code === "microphone-blocked" || props.code === "microphone-missing";
  const { session } = useAtomValue(voiceInputAtom);
  const note = heardNothing ? props.error : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notify the session and VoiceOver when the note first becomes visible
  useEffect(() => {
    if (note === null || !session.showSilenceNote()) return;
    // Live regions reach TalkBack; VoiceOver needs an explicit announcement.
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(note);
  }, [note, session]);
  if (!props.error) return null;
  return (
    <View
      className={cn(
        "min-w-0 flex-row items-center gap-2 px-4 py-3",
        props.floating && "rounded-3xl border border-border bg-card",
      )}
    >
      <Text
        accessibilityLiveRegion="polite"
        accessibilityRole={heardNothing ? undefined : "alert"}
        className={cn(
          "min-w-0 flex-1 text-sm",
          heardNothing || settings ? "text-foreground-muted" : "text-danger-foreground",
        )}
      >
        {props.error}
      </Text>
      {settings ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open microphone settings`}
          className="min-h-11 justify-center px-2 active:opacity-70"
          onPress={() => {
            props.onDismiss();
            void Linking.openSettings().catch(() => {});
          }}
        >
          <Text className="text-sm text-foreground">{gt`Settings`}</Text>
        </Pressable>
      ) : null}
      {heardNothing ? null : (
        <Pressable
          accessibilityLabel={gt`Dismiss voice input error`}
          accessibilityRole="button"
          className="size-7 items-center justify-center active:opacity-70"
          hitSlop={8}
          onPress={props.onDismiss}
        >
          <SymbolView
            name="xmark"
            size={12}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
      )}
    </View>
  );
}

/**
 * Single-slot dictation button: mic when idle or errored, stop while recording,
 * and a non-tappable spinner while preparing or finishing.
 */
export function ComposerDictationButton(props: {
  readonly size?: "regular" | "large";
  readonly state: VoiceInputState;
  readonly statusLabel: string | null;
  readonly rawAudio?: boolean;
  readonly isAvailable: boolean;
  readonly disabled?: boolean;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const touchIcon = useRef<string | null>(null);
  const phase = props.state.phase;
  if (!props.isAvailable) {
    if (phase !== "error" || props.state.errorCode === "no-speech") return null;
    const closeInspectorSheet = use(InspectorSheetContext);
    const openVoice = () => navigation.navigate("SettingsVoice");
    return (
      <ComposerSendPillSlot
        kind="mic"
        size={props.size}
        accessibilityLabel={gt`Voice`}
        icon="gearshape"
        onPress={closeInspectorSheet ? () => closeInspectorSheet(openVoice) : openVoice}
      />
    );
  }

  const openSettings = phase === "error" && props.state.errorAction === "settings";
  const busy = phase === "preparing" || phase === "transcribing" || phase === "post-processing";
  const recording = phase === "recording";
  const icon = recording ? "stop.fill" : "mic";
  const disabled = busy || (!recording && props.disabled === true);
  const press = recording
    ? props.onStop
    : openSettings
      ? () => {
          props.onCancel();
          void Linking.openSettings().catch(() => {});
        }
      : props.onStart;

  return (
    <ComposerSendPillSlot
      kind="mic"
      size={props.size}
      accessibilityLabel={
        busy
          ? (props.statusLabel ?? gt`Preparing voice input`)
          : recording
            ? gt`Stop voice input`
            : openSettings
              ? gt`Open microphone settings`
              : props.rawAudio
                ? gt`Raw audio`
                : gt`Start dictation`
      }
      // A busy slot stays enabled so a long press can cancel it; its presses still no-op.
      disabled={disabled && !busy}
      busy={busy}
      icon={icon}
      onLongPress={busy || recording ? props.onCancel : undefined}
      onTouchStart={() => {
        touchIcon.current = disabled ? null : icon;
      }}
      onPress={(event?: GestureResponderEvent) => {
        // Keep the native button focused, but never let a cancelled Stop gesture start the mic.
        if (typeof event?.nativeEvent.identifier === "number" && touchIcon.current !== icon) return;
        if (!disabled) press();
      }}
    />
  );
}
