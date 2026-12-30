import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { Button } from "../../components/ui/Button";
import { QuestionAttachments, customAnswerOwnerKey } from "./QuestionAttachments";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import {
  markdownFieldsDirection,
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";
import { useNavigation } from "@react-navigation/native";
import { T, useGT, plural, part } from "gt-react-native";
import { useRef, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type DerivedValue,
  type SharedValue,
} from "react-native-reanimated";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { appAtomRegistry } from "../../state/atom-registry";
import { useLiveThreadLinkLabels } from "./useLiveThreadLinkLabels";
import { serverEnvironment } from "../../state/server";
import { useDictatedSubmit } from "../voice-input/useFieldDictation";
import {
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
  isOptionalPendingUserInput,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { PendingUserInput } from "@t3tools/client-runtime/work-log/thread-feed";
import { deriveQuestionTextMaxHeight } from "./pendingUserInputLayout";

export interface PendingUserInputCardProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly canOperateThread: boolean;
  readonly pendingUserInput: PendingUserInput;
  readonly maxHeight: DerivedValue<number>;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: () => void;
  readonly onStopThread?: () => void;
  readonly cardProgress: SharedValue<number>;
  readonly cardCoverage: SharedValue<number>;
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly onInputFocusChange?: (focused: boolean) => void;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly answers: Record<string, string | ReadonlyArray<string>> | null;
  readonly respondingUserInputId: RuntimeRequestId | null;
  readonly onSelectOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => void;
  readonly onChangeCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: () => Promise<unknown>;
  /** Answers an optional question with nothing. Shown only when every question is optional. */
  readonly onSkip: () => Promise<unknown>;
  /** Closes an async question without a reply. Hidden for native callback questions. */
  readonly onDismiss: () => Promise<unknown>;
}

function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

function QuestionText(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly setDirection: TextDirection | undefined;
  readonly preserveSoftBreaks?: boolean;
}) {
  const styles = useMarkdownPreviewStyles();
  const markdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const navigation = useNavigation();
  const openPullRequest = useOpenPullRequest();
  const openLink = (href: string) => {
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") {
      void openPullRequest(href);
      return;
    }
    const path = resolveFileLinkPath(
      props.workspaceRoot,
      link.path,
      appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId))?.homeDirectory,
    );
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(
        projectPanelPath(resolveWorkspaceRelativeFilePath(props.workspaceRoot, path) ?? path),
      ),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };
  return (
    <SelectableMarkdownText
      markdown={markdown}
      textStyle={styles.nativeTextStyle}
      writingDirection={markdownProseDirection(markdown)}
      // Android's renderer aligns relative to each paragraph's direction.
      textAlign={
        Platform.OS === "android" ? undefined : props.setDirection === "rtl" ? "right" : "left"
      }
      onLinkPress={openLink}
      preserveSoftBreaks={props.preserveSoftBreaks}
    />
  );
}

function QuestionLayout(props: {
  readonly text: ReactNode;
  readonly cardMaxHeight: DerivedValue<number>;
  readonly footerHeight: SharedValue<number>;
  readonly hasNext: boolean;
  readonly onLayout: (event: LayoutChangeEvent) => void;
  readonly children: ReactNode;
}) {
  const { cardMaxHeight, footerHeight, hasNext } = props;
  const answersHeight = useSharedValue(0);
  const textStyle = useAnimatedStyle(() => ({
    maxHeight: deriveQuestionTextMaxHeight({
      cardMaxHeight: cardMaxHeight.value,
      footerHeight: footerHeight.value,
      answersHeight: answersHeight.value,
      hasNext,
    }),
  }));
  return (
    <View className="gap-2 pt-1" onLayout={props.onLayout}>
      <Animated.ScrollView
        bounces={false}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        style={[{ flexGrow: 0 }, textStyle]}
      >
        {props.text}
      </Animated.ScrollView>
      <View
        className="gap-2"
        onLayout={(event) => answersHeight.set(event.nativeEvent.layout.height)}
      >
        {props.children}
      </View>
    </View>
  );
}

export function PendingUserInputCard(props: PendingUserInputCardProps) {
  const gt = useGT();
  const { colorScheme } = useControlTheme();
  const count = props.pendingUserInput.questions.length;
  const optional = isOptionalPendingUserInput(props.pendingUserInput.questions);
  // Message responses start a new run and remain available after the provider exits.
  const canRespond = props.pendingUserInput.responseCapability !== "not_resumable";
  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;
  const responseDisabled = !canRespond || isResponding;
  const answerOwnerKey = (questionId: string) =>
    customAnswerOwnerKey(
      props.environmentId,
      props.threadId,
      props.pendingUserInput.requestId,
      questionId,
    );
  const submission = useDictatedSubmit(
    props.pendingUserInput.questions.map((question) => answerOwnerKey(question.id)),
    () => void props.onSubmit(),
  );
  // The transcript will clear these ticks, which has to be seen before the answer goes out, so
  // Submit only finishes the recording.
  const replacesTicks = props.pendingUserInput.questions.some(
    (question) =>
      question.multiSelect &&
      submission.dictating === answerOwnerKey(question.id) &&
      (props.drafts[question.id]?.selectedOptionValues?.length ?? 0) > 0,
  );
  const setDirection = markdownFieldsDirection(
    props.pendingUserInput.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );

  // iOS scrolls a focused one-line input into view, but not a multiline one, and the keyboard
  // shrinks this list under it. Each answer ends its question, so its bottom edge is enough.
  const scrollRef = useRef<ScrollViewInstance>(null);
  const viewportHeight = useRef(0);
  const questionBottoms = useRef(new Map<string, number>());
  const focusedQuestion = useRef<string | null>(null);
  const revealFocusedAnswer = () => {
    const bottom = questionBottoms.current.get(focusedQuestion.current ?? "");
    if (bottom === undefined) return;
    scrollRef.current?.scrollTo({
      y: Math.max(0, bottom - viewportHeight.current),
      animated: false,
    });
  };

  const { cardCoverage, cardProgress, maxHeight } = props;
  const barHeightRef = useRef(0);
  const cardHeightRef = useRef(0);
  const cardHeight = useSharedValue(0);
  const footerHeight = useSharedValue(0);
  const notifyCoverage = () => {
    // The card resizes with the keyboard every frame, so easing each sample would leave the
    // feed inset and floating controls trailing it.
    cardCoverage.set(Math.max(0, cardHeightRef.current - barHeightRef.current));
  };
  const handleBarLayout = (event: LayoutChangeEvent) => {
    barHeightRef.current = event.nativeEvent.layout.height;
    notifyCoverage();
  };
  const handleCardLayout = (event: LayoutChangeEvent) => {
    cardHeightRef.current = event.nativeEvent.layout.height;
    cardHeight.set(event.nativeEvent.layout.height);
    notifyCoverage();
  };
  const cardAnimatedStyle = useAnimatedStyle(() => {
    const progress = cardProgress.value;
    const travel = Platform.OS === "android" ? cardCoverage.value : cardHeight.value;
    return {
      maxHeight: maxHeight.value,
      opacity:
        Platform.OS === "android"
          ? Math.min(1, (progress * cardHeight.value) / Math.max(1, cardHeight.value - travel))
          : 1,
      transform: [{ translateY: (1 - progress) * travel }],
    };
  });
  // Android hit-tests inside the parent; its height is also the space the card takes below the feed.
  const androidBoundsStyle = useAnimatedStyle(() => ({
    paddingTop: cardCoverage.value * cardProgress.value,
  }));
  const overlayHeightStyle = useAnimatedStyle(() => ({ height: maxHeight.value }));

  const stopButton = (compact: boolean) =>
    props.onStopThread ? (
      <ControlPill
        accessibilityLabel={gt({ context: "verb, stops the thread" })`Stop`}
        icon="stop.fill"
        iconNode={
          compact ? (
            <SymbolView name="stop.fill" size={13} tintColorClassName="accent-danger-foreground" />
          ) : undefined
        }
        variant="danger"
        className={compact ? "bg-transparent" : undefined}
        disabled={!props.canOperateThread}
        onPress={props.onStopThread}
      />
    ) : null;
  const bar = (
    <View
      onLayout={handleBarLayout}
      pointerEvents={props.collapsed ? "auto" : "none"}
      accessibilityElementsHidden={!props.collapsed}
      importantForAccessibility={props.collapsed ? "auto" : "no-hide-descendants"}
      className="flex-row items-center justify-center gap-2"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`${plural(
          { count },
          {
            one: part`Expand user input, ${{ count }} question`,
            other: part`Expand user input, ${{ count }} questions`,
          },
        )}`}
        onPress={props.onToggleCollapsed}
        className="min-h-[44px] shrink justify-center active:opacity-70"
      >
        <Chip
          glass
          colorScheme={colorScheme}
          label={gt`${plural({ count }, { one: part`${{ count }} question`, other: part`${{ count }} questions` })}`}
          trailingIcon="chevron.up"
        />
      </Pressable>
      {stopButton(true)}
    </View>
  );
  const card = (
    <Animated.View
      onLayout={handleCardLayout}
      pointerEvents={props.collapsed ? "none" : "auto"}
      accessibilityElementsHidden={props.collapsed}
      importantForAccessibility={props.collapsed ? "no-hide-descendants" : "auto"}
      className="overflow-hidden gap-2.5 rounded-[20px] border border-border bg-card-alt p-4"
      style={cardAnimatedStyle}
    >
      {optional ? (
        <Text textRole="footnote" className="font-t3-medium text-foreground-secondary">
          <T>Optional input</T>
        </Text>
      ) : null}
      <ScrollView
        ref={scrollRef}
        onLayout={(event) => {
          viewportHeight.current = event.nativeEvent.layout.height;
          revealFocusedAnswer();
        }}
        bounces={false}
        className="min-h-0"
        contentContainerClassName="gap-2.5 pb-1"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        style={{ flexShrink: 1 }}
      >
        {!canRespond ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            <T>
              The provider process for this request is no longer available. Interrupt or restart the
              run to continue.
            </T>
          </Text>
        ) : null}
        {props.pendingUserInput.questions.map((question, index) => {
          const draft = props.drafts[question.id];
          // Options and a custom answer replace each other, so none is taken before the transcript.
          const optionsDisabled =
            responseDisabled || submission.dictating === answerOwnerKey(question.id);
          return (
            <QuestionLayout
              key={question.id}
              cardMaxHeight={maxHeight}
              footerHeight={footerHeight}
              hasNext={index < count - 1}
              onLayout={({ nativeEvent: { layout } }) => {
                questionBottoms.current.set(question.id, layout.y + layout.height);
                if (focusedQuestion.current === question.id) revealFocusedAnswer();
              }}
              text={
                <QuestionText
                  markdown={question.question}
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  workspaceRoot={props.workspaceRoot}
                  setDirection={setDirection}
                  preserveSoftBreaks
                />
              }
            >
              {question.header.trim() && question.header.trim() !== question.question.trim() ? (
                <Text
                  textRole="footnote"
                  className="font-t3-medium text-foreground-secondary"
                  style={proseDirectionStyle(question.header, setDirection)}
                >
                  {question.header}
                </Text>
              ) : null}
              {question.multiSelect ? (
                <Text textRole="footnote" className="text-foreground-secondary">
                  <T>Select all that apply</T>
                </Text>
              ) : null}
              <ListSection>
                {question.options.map((option, index) => {
                  const optionValue = option.value ?? option.label.trim();
                  const selected = isPendingUserInputOptionSelected(question, draft, optionValue);
                  const description =
                    option.description !== option.label ? option.description : undefined;
                  return (
                    <View
                      key={optionValue}
                      className={index > 0 ? "border-t border-border-subtle" : undefined}
                    >
                      <Pressable
                        accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                        accessibilityState={{ checked: selected, disabled: optionsDisabled }}
                        disabled={optionsDisabled}
                        className={cn(
                          "min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle",
                          optionsDisabled && "opacity-45",
                        )}
                        onPress={() =>
                          props.onSelectOption(
                            props.pendingUserInput.requestId,
                            question,
                            optionValue,
                          )
                        }
                      >
                        <View className="min-w-0 flex-1 gap-0.5">
                          <Text
                            textRole="body"
                            style={proseDirectionStyle(option.label, setDirection)}
                          >
                            {option.label}
                          </Text>
                          {description ? (
                            <Text
                              textRole="footnote"
                              className="text-foreground-secondary"
                              style={proseDirectionStyle(description, setDirection)}
                            >
                              {description}
                            </Text>
                          ) : null}
                        </View>
                        <View
                          accessibilityElementsHidden
                          importantForAccessibility="no-hide-descendants"
                          className="size-6 items-center justify-center"
                        >
                          {selected ? (
                            <SymbolView
                              name="checkmark"
                              size={18}
                              tintColorClassName="accent-primary-text"
                              type="monochrome"
                              weight="semibold"
                            />
                          ) : null}
                        </View>
                      </Pressable>
                      {option.preview ? (
                        <View className="px-4 pb-3">
                          <QuestionText
                            markdown={option.preview}
                            environmentId={props.environmentId}
                            threadId={props.threadId}
                            workspaceRoot={props.workspaceRoot}
                            setDirection={setDirection}
                            preserveSoftBreaks
                          />
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </ListSection>
              {question.allowCustomAnswer !== false ? (
                <QuestionAttachments
                  key={`${props.pendingUserInput.requestId}:${question.id}`}
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  requestId={props.pendingUserInput.requestId}
                  question={question}
                  questions={props.pendingUserInput.questions}
                  disabled={responseDisabled}
                  collapsed={props.collapsed}
                  onExpand={props.onToggleCollapsed}
                  value={draft?.customAnswer ?? ""}
                  onChangeText={(value) =>
                    props.onChangeCustomAnswer(props.pendingUserInput.requestId, question.id, value)
                  }
                  onInputFocusChange={(focused) => {
                    if (focused) focusedQuestion.current = question.id;
                    else if (focusedQuestion.current === question.id)
                      focusedQuestion.current = null;
                    revealFocusedAnswer();
                    props.onInputFocusChange?.(focused);
                  }}
                />
              ) : null}
            </QuestionLayout>
          );
        })}
      </ScrollView>
      <View
        className="gap-2.5"
        onLayout={(event) => footerHeight.set(event.nativeEvent.layout.height)}
      >
        <View className="flex-row items-center gap-3">
          <ControlPill
            accessibilityLabel={gt`Collapse user input`}
            icon="chevron.down"
            onPress={props.onToggleCollapsed}
          />
          {optional ? (
            <Button
              label={gt({ context: "verb, skips an optional question" })`Skip`}
              tone="secondary"
              disabled={!props.canOperateThread || responseDisabled}
              onPress={() => void props.onSkip()}
            />
          ) : null}
          <View className="min-w-0 flex-1">
            <Button
              label={count === 1 ? gt`Submit answer` : gt`Submit answers`}
              fullWidth
              tone={props.answers ? "primary" : "secondary"}
              disabled={
                !props.canOperateThread ||
                responseDisabled ||
                !submission.canSubmit(props.answers !== null)
              }
              onPress={() => (replacesTicks ? submission.stop() : submission.submit())}
            />
          </View>
          {stopButton(false)}
        </View>
        {props.pendingUserInput.dismissible ? (
          <Button
            label={gt`Dismiss without answering`}
            tone="text"
            disabled={isResponding}
            onPress={() => void props.onDismiss()}
          />
        ) : null}
        {!props.canOperateThread ? (
          <Text className="font-sans text-xs text-foreground-tertiary">
            <T>This connection cannot submit answers.</T>
          </Text>
        ) : null}
      </View>
    </Animated.View>
  );
  return (
    <Animated.View
      className="relative"
      style={Platform.OS === "android" ? androidBoundsStyle : undefined}
      onLayout={props.onLayout}
    >
      {bar}
      <Animated.View
        pointerEvents={props.collapsed ? "none" : "box-none"}
        className="absolute inset-x-0 bottom-0 justify-end overflow-hidden"
        style={overlayHeightStyle}
      >
        {card}
      </Animated.View>
    </Animated.View>
  );
}
