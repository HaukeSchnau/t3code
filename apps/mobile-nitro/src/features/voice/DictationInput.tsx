import { msg } from "gt-i18n";
import { type Ref, useCallback } from "react";
import {
  TextInput,
  type TextInputProps,
  type TextInputRef,
  View,
  type ViewProps,
} from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import type { DictationField } from "./dictationField.ts";
import {
  DictationNotice,
  needsMicrophoneSettings,
  openMicrophoneSettings,
} from "./DictationNotice.tsx";
import { VoiceLevelBars } from "./VoiceLevelBars.tsx";

const MIC_SIZE = 44;
const LEVELS_WIDTH = 28;
const NO_ITEMS: [] = [];
const NOOP_SELECT = () => {};

function assignRef(ref: Ref<TextInputRef> | undefined, input: TextInputRef): () => void {
  if (typeof ref === "function") {
    const detach = ref(input);
    return typeof detach === "function" ? detach : () => ref(null);
  }
  if (ref) ref.current = input;
  return () => {
    if (ref) ref.current = null;
  };
}

/**
 * A TextInput with a mic in its bottom trailing corner while voice input is available. It takes
 * the input's props; the mic only adds trailing padding, so the field keeps its size.
 */
export function DictationInput(
  props: TextInputProps & {
    readonly dictation: DictationField;
    /** Places the field among its siblings; `layout` stays the input's own. */
    readonly containerLayout?: ViewProps["layout"];
  },
) {
  const { dictation, containerLayout, ref, layout, ...input } = props;
  const { attachInput, voice } = dictation;
  const { phase } = voice.state;
  const recording = phase === "recording";
  const busy = phase === "preparing" || phase === "transcribing" || phase === "post-processing";
  const showsMic = voice.isAvailable || recording || busy;
  const reserved = (showsMic ? MIC_SIZE : 0) + (recording ? LEVELS_WIDTH : 0);
  const paddingRight = typeof layout?.paddingRight === "number" ? layout.paddingRight : 0;

  const attach = useCallback(
    (native: TextInputRef | null) => {
      if (native === null) return;
      const detach = attachInput(native);
      const detachCaller = assignRef(ref, native);
      return () => {
        detach();
        detachCaller();
      };
    },
    [attachInput, ref],
  );

  return (
    <View layout={{ gap: 6, ...containerLayout }}>
      <View>
        <TextInput
          {...input}
          ref={attach}
          layout={{ ...layout, paddingRight: paddingRight + reserved }}
        />
        {showsMic ? (
          <View
            layout={{
              position: "absolute",
              right: 0,
              bottom: 0,
              height: MIC_SIZE,
              flexDirection: "row",
              alignItems: "center",
            }}
          >
            {recording ? <VoiceLevelBars width={LEVELS_WIDTH} /> : null}
            <MicButton dictation={dictation} recording={recording} busy={busy} />
          </View>
        ) : null}
      </View>
      <DictationNotice state={voice.state} onDismiss={voice.cancel} />
    </View>
  );
}

function MicButton(props: {
  readonly dictation: DictationField;
  readonly recording: boolean;
  readonly busy: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { recording, busy } = props;
  const { voice, disabled } = props.dictation;
  const enabled = !busy && !voice.sendQueued && (recording || !disabled);
  const settings = needsMicrophoneSettings(voice.state);
  return (
    <View
      layout={{
        width: MIC_SIZE,
        height: MIC_SIZE,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {busy ? (
        <ActivityIndicator layout={{ width: 18, height: 18 }} />
      ) : (
        <Icon
          name={recording ? "stop.fill" : "mic"}
          size={18}
          color={theme.icon}
          opacity={enabled ? 1 : 0.58}
        />
      )}
      {enabled ? (
        <MenuOverlay
          items={NO_ITEMS}
          onSelect={NOOP_SELECT}
          accessibilityTitle={
            recording
              ? m(msg("Stop voice input"))
              : settings
                ? m(msg("Open microphone settings"))
                : m(msg("Start dictation"))
          }
          onPress={
            recording
              ? voice.stop
              : settings
                ? () => openMicrophoneSettings(voice.cancel)
                : voice.start
          }
        />
      ) : null}
    </View>
  );
}
