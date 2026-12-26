import { Text, View } from "nitro-ui-renderer";
import { msg } from "gt-i18n";
import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { SurfaceFrame } from "../../ui/SurfaceFrame.tsx";

/** A line above the composer, as apps/mobile's floating notices; `onDismiss` adds its close button. */
export function ComposerNotice(props: {
  readonly icon: string;
  readonly text: string;
  readonly detail?: string;
  readonly tone?: "danger";
  readonly onDismiss?: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color = props.tone === "danger" ? theme.danger : theme.secondary;
  return (
    <SurfaceFrame
      tokens={theme.surfaceTokens.card}
      cornerRadius={16}
      contentLayout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 12,
        paddingRight: props.onDismiss ? 4 : 12,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      <Icon name={props.icon} size={13} color={color} />
      <View layout={{ flex: 1, gap: 2, paddingTop: 2, paddingBottom: 2 }}>
        <Text fontSize={12} color={color}>
          {props.text}
        </Text>
        {props.detail ? (
          <Text fontSize={11} color={theme.tertiary} numberOfLines={2}>
            {props.detail}
          </Text>
        ) : null}
      </View>
      {props.onDismiss ? (
        <Pressable
          onPress={props.onDismiss}
          accessibilityTitle={m(msg("Dismiss message"))}
          layout={{ width: 32, height: 32, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={11} color={theme.secondary} />
        </Pressable>
      ) : null}
    </SurfaceFrame>
  );
}
