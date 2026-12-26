import { useAtomValue } from "@effect/atom-react";
import {
  useNavigation,
  usePreventRemove,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import { captureHome } from "@t3tools/client-runtime/state/follow-ups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FollowUpOrigin } from "@t3tools/contracts/followUps";
import * as Atom from "effect/reactivity/Atom";
import * as Haptics from "expo-haptics";
import { T, useGT, Var } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { SheetHeader } from "../../components/ui/SheetHeader";
import {
  environmentFollowUpHomeAtom,
  followUpEnvironment,
  followUpHomesAtom,
} from "../../state/follow-ups";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { DictationField } from "../voice-input/DictationField";
import { useDictatedSubmit, useFieldDictation } from "../voice-input/useFieldDictation";
import {
  captureOriginFromParams,
  followUpCaptureInput,
  type FollowUpCaptureParams,
} from "./followUpCapture";
import { failureMessage } from "./useStartFollowUpThread";

/** Writes a follow-up down quickly, by keyboard or voice, or from a quote in a thread. */
export function FollowUpCaptureRouteScreen({
  route,
}: StaticScreenProps<FollowUpCaptureParams | undefined>) {
  const origin = captureOriginFromParams(route.params);
  // The route keeps its component when another quote opens it, so start fresh then.
  return (
    <FollowUpCapture
      key={origin === null ? "note" : `${origin.messageId}\n${origin.quote}`}
      origin={origin}
    />
  );
}

const noHomeAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.withLabel("mobile:follow-up-capture:no-home"),
);

function FollowUpCapture(props: { readonly origin: FollowUpOrigin | null }) {
  const { origin } = props;
  const gt = useGT();
  const navigation = useNavigation();
  const routeKey = useRoute().key;
  const environments = useWorkspaceEnvironments();
  const label = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)
      ?.environmentLabel ?? environmentId;

  const homes = useAtomValue(followUpHomesAtom);
  const connectedHomes = homes.filter((home) => home.connected);
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const threadHome = useAtomValue(
    origin === null ? noHomeAtom : environmentFollowUpHomeAtom(origin.environmentId),
  );
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  // A quote goes to its thread's home; a note to the one home in reach, else the one picked.
  const destination =
    origin !== null
      ? threadHome !== null && connected.includes(threadHome)
        ? threadHome
        : null
      : (captureHome(homes)?.environmentId ??
        connectedHomes.find((home) => home.environmentId === picked)?.environmentId ??
        null);
  const canSave = useAtomValue(followUpEnvironment.save.permissionAtom(destination));

  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const saved = useRef(false);
  const dictation = useFieldDictation({
    ownerKey: `follow-up-capture:${routeKey}`,
    label: gt`New follow-up`,
    lifetime: "screen",
    readText: () => text,
    writeText: setText,
    disabled: saving,
  });

  const input = followUpCaptureInput(text, origin);
  const savable = destination !== null && canSave;
  const saveCommand = useAtomCommand(followUpEnvironment.save, {
    label: "follow-up capture",
    reportFailure: false,
  });
  const save = async () => {
    if (!savable || input === null || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    const result = await saveCommand({ environmentId: destination, input });
    inFlight.current = false;
    setSaving(false);
    const message = failureMessage(result);
    if (message !== null) Dialog.alert(gt`Could not save the follow-up`, message);
    if (result._tag !== "Success") return;
    saved.current = true;
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    navigation.goBack();
  };

  const submission = useDictatedSubmit([dictation.ownerKey], () => void save());

  usePreventRemove(text.trim() !== "" || saving || dictation.isBusy, ({ data }) => {
    if (saved.current) {
      navigation.dispatch(data.action);
      return;
    }
    if (saving) return;
    Dialog.confirm({
      title: gt`Discard this follow-up?`,
      message: gt`What you wrote or dictated will be lost.`,
      confirmText: gt`Discard`,
      cancelText: gt`Keep editing`,
      destructive: true,
      onConfirm: () => {
        if (dictation.isBusy) dictation.cancel();
        navigation.dispatch(data.action);
      },
    });
  });

  const notice =
    origin !== null
      ? threadHome === null
        ? gt`This thread's environment keeps no follow-ups.`
        : destination === null
          ? gt`${{ environment: label(threadHome) }} keeps this thread's follow-ups but isn't connected.`
          : null
      : connectedHomes.length === 0
        ? gt`No connected environment keeps follow-ups.`
        : null;
  const picking = origin === null && connectedHomes.length > 1;
  const destinationNotice =
    destination === null
      ? null
      : !canSave
        ? gt`This device may not add follow-ups on ${{ environment: label(destination) }}.`
        : homes.length > 1 && !picking
          ? gt`Saves to ${{ environment: label(destination) }}.`
          : null;

  return (
    <View className="flex-1 bg-sheet">
      <SheetHeader
        title={gt`New follow-up`}
        onCancel={() => navigation.goBack()}
        confirm={{
          label: gt`Save`,
          onPress: () => submission.submit(),
          disabled: !savable || !submission.canSubmit(input !== null),
          loading: saving,
        }}
      />
      <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
        <ScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: 20 }}
        >
          <View className="gap-4">
            {origin !== null ? (
              <View className="gap-1.5 px-1">
                <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
                  {origin.threadTitle !== null ? (
                    <T>
                      From <Var>{origin.threadTitle}</Var>
                    </T>
                  ) : (
                    <T>From a thread</T>
                  )}
                </Text>
                <View className="border-l-2 border-border pl-3">
                  <Text textRole="body" selectable className="text-foreground" numberOfLines={8}>
                    {origin.quote}
                  </Text>
                </View>
              </View>
            ) : null}
            {picking ? (
              <View className="gap-2 px-1">
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>Save it to</T>
                </Text>
                <View className="flex-row flex-wrap gap-2">
                  {connectedHomes.map((home) => (
                    <Chip
                      key={home.environmentId}
                      label={label(home.environmentId)}
                      selected={home.environmentId === destination}
                      disabled={saving}
                      onPress={() => setPicked(home.environmentId)}
                    />
                  ))}
                </View>
              </View>
            ) : null}
            <DictationField
              dictation={dictation}
              autoFocus
              multiline
              scrollEnabled
              accessibilityLabel={origin === null ? gt`Follow-up` : gt`Title`}
              placeholder={origin === null ? gt`What's worth doing later?` : gt`Title (optional)`}
              placeholderTextColorClassName="accent-foreground-muted"
              value={text}
              onChangeText={setText}
              editable={!saving}
              textAlignVertical="top"
              className="max-h-64 min-h-28 rounded-[20px] border-0 bg-grouped-card px-4 py-3"
            />
            {(notice ?? destinationNotice) ? (
              <Text textRole="footnote" className="px-1 text-foreground-muted">
                {notice ?? destinationNotice}
              </Text>
            ) : null}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}
