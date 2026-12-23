import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-i18n";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { Button } from "../../ui/Button.tsx";
import { SurfaceFrame } from "../../ui/SurfaceFrame.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ComposerNotice } from "../thread/ComposerNotice.tsx";

/** Whether only the system settings can turn the microphone back on. */
export function needsMicrophoneSettings(state: VoiceInputState): boolean {
  return (
    state.phase === "error" &&
    (state.errorAction === "settings" || state.errorCode === "microphone-blocked")
  );
}

export function openMicrophoneSettings(dismissError: () => void): void {
  dismissError();
  t3Platform().openAppSettings();
}

/** Why dictation stopped, and the way on: settings, a retry from the mic, or dismissing it. */
export function DictationNotice(props: {
  readonly state: VoiceInputState;
  readonly onDismiss: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { state, onDismiss } = props;
  if (state.error === null) return null;
  if (needsMicrophoneSettings(state)) {
    return (
      <SurfaceFrame
        tokens={theme.surfaceTokens.card}
        cornerRadius={16}
        contentLayout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 8,
          paddingTop: 6,
          paddingBottom: 6,
        }}
      >
        <Text fontSize={12} color={theme.secondary} layout={{ flex: 1 }}>
          {state.error}
        </Text>
        <Button
          label={m(msg("Settings"))}
          tone="text"
          onPress={() => openMicrophoneSettings(onDismiss)}
        />
      </SurfaceFrame>
    );
  }
  return state.errorCode === "no-speech" ? (
    <ComposerNotice icon="mic" text={state.error} />
  ) : (
    <ComposerNotice
      icon="exclamationmark.circle"
      text={state.error}
      tone="danger"
      onDismiss={onDismiss}
    />
  );
}
