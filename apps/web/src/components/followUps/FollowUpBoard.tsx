import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildFollowUpBoard,
  countFollowUpsByNode,
  countOpenDescendants,
  followUpAges,
  type FollowUpGroup,
  followUpPullRequestUrls,
  followUpSectionRows,
  followUpsByIds,
  followUpTouchesNode,
  hasOpenParts,
  layoutFollowUpMap,
  litFollowUpNodes,
  pullRequestLabel,
  unmappedTouches,
  type FollowUpMapLayout,
} from "@t3tools/client-runtime/state/follow-up-board";
import { groupFollowUps, isFollowUpClosed } from "@t3tools/client-runtime/state/follow-ups";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  FollowUp,
  FollowUpFlowWeek,
  FollowUpId,
  FollowUpMap,
  FollowUpPriority,
  FollowUpSaveInput,
} from "@t3tools/contracts/followUps";
import { T, useGT, useMessages, Var, part, plural } from "gt-react";
import { BellOffIcon, MessageSquareReplyIcon, Trash2Icon, XIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { DictatedFieldMic, DictatedTextarea, useDictatedField } from "~/speech/useTextFieldSpeech";
import { useProject, useThreadShell } from "~/state/entities";
import { followUpEnvironment } from "~/state/followUps";
import { useAtomCommand } from "~/state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { ThreadContextChip } from "../ThreadContextChip";
import { Badge } from "../ui/badge";
import { Button, ContentButton } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Meter } from "../ui/meter";
import { Separator } from "../ui/separator";
import { Text } from "../ui/text";
import { toastManager } from "../ui/toast";
import { FollowUpFlowChart } from "./FollowUpFlowChart";
import { FollowUpMapStrip, FollowUpMapView } from "./FollowUpMapView";
import { FollowUpProjectPicker } from "./FollowUpProjectPicker";
import { followUpWhenLabel, PRIORITY_LABELS } from "./followUps.logic";
import { useStartFollowUpThread } from "./useStartFollowUpThread";

const SNOOZE_DAYS = 30;

export interface FollowUpBoardStore {
  readonly environmentId: EnvironmentId;
  readonly followUps: ReadonlyArray<FollowUp>;
  readonly map: FollowUpMap | null;
  readonly flow: ReadonlyArray<FollowUpFlowWeek>;
}

interface BoardContext {
  readonly homeEnvironmentId: EnvironmentId;
  readonly followUps: ReadonlyArray<FollowUp>;
  readonly layout: FollowUpMapLayout | null;
  readonly nowMs: number;
  readonly selectedId: string | undefined;
  readonly onSelect: (id: FollowUpId) => void;
}

function useNowMs() {
  const nowMinute = useNowMinute();
  return Date.parse(`${nowMinute}:00.000Z`);
}

function PriorityBadge(props: { readonly priority: FollowUpPriority | null }) {
  const m = useMessages();
  if (props.priority === null || props.priority === "medium" || props.priority === "low") {
    return null;
  }
  return (
    <Badge size="sm" variant={props.priority === "urgent" ? "error" : "warning"}>
      {m(PRIORITY_LABELS[props.priority])}
    </Badge>
  );
}

/** One line on the board: the title, what to do next in plain words, and where it stands. */
function FollowUpRow(props: {
  readonly context: BoardContext;
  readonly followUp: FollowUp;
  readonly depth?: number;
}) {
  const { followUp, context } = props;
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const when = followUpWhenLabel(followUp, timestampFormat, useNowMs(), m);
  const selected = followUp.id === context.selectedId;
  const line = followUp.next ?? followUp.summary;
  const waitsOn = followUpsByIds(context.followUps, followUp.dependsOn).filter(
    (dependency) => !isFollowUpClosed(dependency),
  );
  return (
    <div
      className={cn("rounded-row", selected && "bg-selection-subtle")}
      style={props.depth ? { paddingInlineStart: `${props.depth * 16}px` } : undefined}
    >
      <ContentButton
        variant="inset-row-multiline"
        aria-current={selected ? "true" : undefined}
        onClick={() => context.onSelect(followUp.id)}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <Text variant="label" truncate>
              {followUp.title}
            </Text>
            <PriorityBadge priority={followUp.priority} />
            {hasOpenParts(followUp) ? (
              <Badge size="sm" variant="outline">
                {gt`${plural(
                  { total: followUp.childCounts.total },
                  {
                    one: part`${{ done: followUp.childCounts.total - followUp.childCounts.open }} of ${{ total: followUp.childCounts.total }} part done`,
                    other: part`${{ done: followUp.childCounts.total - followUp.childCounts.open }} of ${{ total: followUp.childCounts.total }} parts done`,
                  },
                )}`}
              </Badge>
            ) : null}
            <span className="min-w-0 flex-1" />
            {when !== null ? (
              <Text variant="caption" tone="dim" numeric truncate>
                {when}
              </Text>
            ) : null}
          </span>
          {line !== null && line.trim() !== "" ? (
            <Text variant="caption" tone="muted" truncate>
              {line}
            </Text>
          ) : null}
          {waitsOn.length > 0 ? (
            <Text variant="caption" tone="muted" truncate>
              <T>
                Waits on <Var>{waitsOn.map((dependency) => dependency.title).join(", ")}</Var>
              </T>
            </Text>
          ) : null}
        </span>
      </ContentButton>
    </div>
  );
}

function SectionHeader(props: {
  readonly label: string;
  /** Left out for ideas, which are owed to nobody. */
  readonly count?: number;
}) {
  return (
    <div className="flex h-7 items-center gap-2 px-2">
      <Text variant="meta" tone="muted" render={<h3 />}>
        {props.label}
      </Text>
      {props.count !== undefined ? (
        <Text variant="meta" tone="dim" numeric>
          {props.count}
        </Text>
      ) : null}
      <Separator className="min-w-2 flex-1" />
    </div>
  );
}

function CollapsedSection(props: {
  readonly label: string;
  readonly count: number;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section className="flex flex-col">
      <CollapsibleSectionHeader
        expanded={open}
        onClick={() => setOpen(!open)}
        accessory={
          <Text variant="meta" tone="dim" numeric>
            {props.count}
          </Text>
        }
      >
        {props.label}
      </CollapsibleSectionHeader>
      {open ? props.children : null}
    </section>
  );
}

function useOriginProject(followUp: FollowUp) {
  const originShell = useThreadShell(
    followUp.origin === null
      ? null
      : scopeThreadRef(followUp.origin.environmentId, followUp.origin.threadId),
  );
  return useProject(
    originShell === null ? null : scopeProjectRef(originShell.environmentId, originShell.projectId),
  );
}

function useSaveFollowUp(homeEnvironmentId: EnvironmentId) {
  const gt = useGT();
  const canSave = useAtomValue(followUpEnvironment.save.permissionAtom(homeEnvironmentId));
  const save = useAtomCommand(followUpEnvironment.save, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const apply = async (id: FollowUpId, patch: Omit<FollowUpSaveInput, "id">) => {
    setBusy(true);
    const result = await save({ environmentId: homeEnvironmentId, input: { id, ...patch } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not update the follow-up`,
        description: failure instanceof Error ? failure.message : gt`An error occurred.`,
      });
    }
    return result._tag === "Success";
  };
  return { apply, busy, canSave };
}

/** Starts the thread in the origin's project, or lets the user pick one. */
function StartButton(props: {
  readonly followUp: FollowUp;
  readonly disabled: boolean;
  readonly label: string;
  readonly onStart: (project: EnvironmentProject) => void;
}) {
  const originProject = useOriginProject(props.followUp);
  return originProject !== null ? (
    <Button size="sm" disabled={props.disabled} onClick={() => props.onStart(originProject)}>
      <MessageSquareReplyIcon />
      {props.label}
    </Button>
  ) : (
    <FollowUpProjectPicker disabled={props.disabled} label={props.label} onPick={props.onStart} />
  );
}

/** Parent, dependencies, what it unblocks, links and pull requests, each one click away. */
function Connections(props: { readonly context: BoardContext; readonly followUp: FollowUp }) {
  const { followUp, context } = props;
  const gt = useGT();
  const parent =
    followUp.parentId === null ? [] : followUpsByIds(context.followUps, [followUp.parentId]);
  const waitsOn = followUpsByIds(context.followUps, followUp.dependsOn);
  const unblocks = followUpsByIds(context.followUps, followUp.blocks).filter(
    (dependent) => !isFollowUpClosed(dependent),
  );
  const linked = followUp.links.flatMap((link) =>
    link.target.type === "followUp"
      ? followUpsByIds(context.followUps, [link.target.followUpId]).map((target) => ({
          kind: link.kind,
          target,
        }))
      : [],
  );
  const threads = followUp.links.flatMap((link) =>
    link.target.type === "thread" ? [{ kind: link.kind, target: link.target }] : [],
  );
  const pullRequests = followUpPullRequestUrls(followUp);
  const rows: Array<{ readonly label: string; readonly items: ReactNode }> = [];
  const followUpButtons = (items: ReadonlyArray<FollowUp>) =>
    items.map((item) => (
      <Button key={item.id} size="micro" variant="link" onClick={() => context.onSelect(item.id)}>
        {item.title}
        {isFollowUpClosed(item) ? (
          <Badge size="sm" variant="success">
            <T context="follow-up status">Done</T>
          </Badge>
        ) : null}
      </Button>
    ));
  if (parent.length > 0) rows.push({ label: gt`Part of`, items: followUpButtons(parent) });
  if (waitsOn.length > 0) rows.push({ label: gt`Waits on`, items: followUpButtons(waitsOn) });
  if (unblocks.length > 0) rows.push({ label: gt`Unblocks`, items: followUpButtons(unblocks) });
  if (linked.length > 0 || threads.length > 0) {
    rows.push({
      label: gt`Linked`,
      items: [
        ...followUpButtons(linked.map((link) => link.target)),
        ...threads.map((link) => (
          <span
            key={`${link.target.environmentId}:${link.target.threadId}`}
            className="inline-flex items-center gap-1"
          >
            <Text variant="caption" tone="muted">
              {link.kind}
            </Text>
            <ThreadContextChip
              record={{ ...link.target, title: gt({ context: "noun" })`Thread` }}
            />
          </span>
        )),
      ],
    });
  }
  if (pullRequests.length > 0) {
    rows.push({
      label: gt`Pull requests`,
      items: pullRequests.map((url) => (
        <Button
          key={url}
          size="micro"
          variant="link"
          render={<a href={url} target="_blank" rel="noreferrer" />}
        >
          {pullRequestLabel(url)}
        </Button>
      )),
    });
  }
  if (rows.length === 0) return null;
  return (
    <dl className="flex flex-col gap-1">
      {rows.map((row) => (
        <div key={row.label} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          <Text variant="caption" tone="muted" render={<dt />}>
            {row.label}
          </Text>
          <dd className="flex min-w-0 flex-wrap items-center gap-1">{row.items}</dd>
        </div>
      ))}
    </dl>
  );
}

function Touches(props: {
  readonly layout: FollowUpMapLayout | null;
  readonly touches: ReadonlyArray<string>;
}) {
  const tags = unmappedTouches(props.layout, props.touches);
  return (
    <>
      {props.layout !== null ? (
        <FollowUpMapStrip
          layout={props.layout}
          lit={litFollowUpNodes(props.layout, props.touches)}
        />
      ) : null}
      {tags.length > 0 ? (
        <span className="flex flex-wrap gap-1">
          {tags.map((tag) => (
            <Badge key={tag} size="sm" variant="secondary">
              {tag}
            </Badge>
          ))}
        </span>
      ) : null}
    </>
  );
}

function Origin(props: { readonly followUp: FollowUp }) {
  const { followUp } = props;
  const gt = useGT();
  const lastSighting = followUp.sightings.at(-1);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        {followUp.origin !== null ? (
          <>
            <Text variant="caption" tone="muted">
              <T>From</T>
            </Text>
            <ThreadContextChip
              record={{
                environmentId: followUp.origin.environmentId,
                threadId: followUp.origin.threadId,
                title: followUp.origin.threadTitle ?? gt({ context: "noun" })`Thread`,
              }}
            />
          </>
        ) : null}
        <Text variant="caption" tone="dim" numeric>
          <RelativeTime timestamp={followUp.createdAt} />
        </Text>
        {lastSighting !== undefined ? (
          <Text variant="caption" tone="muted">
            <T>
              Seen again <Var>{followUp.sightings.length}</Var> times, last{" "}
              <Var>
                <RelativeTime timestamp={lastSighting.at} />
              </Var>
            </T>
          </Text>
        ) : null}
      </div>
      {followUp.origin?.quote ? (
        <Text
          variant="caption"
          tone="muted"
          render={<blockquote className="line-clamp-2 border-s-2 border-current/35 ps-3" />}
        >
          {followUp.origin.quote}
        </Text>
      ) : null}
    </div>
  );
}

/** Its own component, so cancelling the answer also discards a recording. */
function AnswerForm(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly followUp: FollowUp;
  readonly answer: string;
  readonly disabled: boolean;
  readonly onAnswerChange: (answer: string) => void;
  readonly onStart: (project: EnvironmentProject, answer: string) => void;
  readonly onCancel: () => void;
}) {
  const { answer, disabled } = props;
  const gt = useGT();
  const answerRef = useRef<HTMLTextAreaElement>(null);
  const { speech, submit } = useDictatedField<EnvironmentProject>({
    environmentId: props.homeEnvironmentId,
    ownerKey: JSON.stringify(["follow-up-answer", props.homeEnvironmentId, props.followUp.id]),
    label: props.followUp.title,
    text: answer,
    textareaRef: answerRef,
    onTextChange: props.onAnswerChange,
    onSubmit: (text, project) => {
      if (!disabled && text.trim() !== "") props.onStart(project, text);
    },
  });
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
      }}
    >
      <DictatedTextarea
        speech={speech}
        textareaRef={answerRef}
        rows={3}
        autoFocus
        aria-label={gt`Your answer`}
        placeholder={gt`Your answer. It starts a thread on this follow-up.`}
        value={answer}
        onValueChange={props.onAnswerChange}
      />
      <div className="flex flex-wrap items-center gap-2">
        <StartButton
          followUp={props.followUp}
          disabled={
            disabled || speech.preparing || (answer.trim() === "" && !speech.blocksSubmission)
          }
          label={gt`Start a thread with this answer`}
          onStart={submit}
        />
        <Button size="sm" variant="ghost" onClick={props.onCancel}>
          <XIcon />
          <T>Cancel</T>
        </Button>
        <DictatedFieldMic speech={speech} disabled={disabled} />
      </div>
    </form>
  );
}

/** A follow-up only the user can move: what it's about, the question, and the answer box. */
function NeedsYouCard(props: { readonly context: BoardContext; readonly followUp: FollowUp }) {
  const { followUp, context } = props;
  const gt = useGT();
  const { apply, busy, canSave } = useSaveFollowUp(context.homeEnvironmentId);
  const startThread = useStartFollowUpThread();
  const [answering, setAnswering] = useState(false);
  const [answer, setAnswer] = useState("");
  const [starting, setStarting] = useState(false);
  const nowMs = useNowMs();
  const disabled = busy || starting || !canSave;
  const openParts = countOpenDescendants(context.followUps, followUp);
  const start = async (project: EnvironmentProject, text: string) => {
    setStarting(true);
    await startThread({
      homeEnvironmentId: context.homeEnvironmentId,
      followUp,
      project,
      answer: text,
    });
    setStarting(false);
  };
  return (
    <article className="flex flex-col gap-3 rounded-card surface-card p-4">
      <header className="flex flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <ContentButton
            variant="inset-row-multiline"
            aria-current={followUp.id === context.selectedId ? "true" : undefined}
            onClick={() => context.onSelect(followUp.id)}
          >
            <Text variant="label" render={<h4 />}>
              {followUp.title}
            </Text>
          </ContentButton>
          <PriorityBadge priority={followUp.priority} />
        </div>
        {followUp.summary !== null ? (
          <Text variant="body" render={<p className="px-2" />}>
            {followUp.summary}
          </Text>
        ) : null}
      </header>
      {followUp.next !== null ? (
        <div className="flex flex-col gap-0.5 rounded-row surface-well px-3 py-2">
          <Text variant="caption" tone="muted">
            <T>Your call</T>
          </Text>
          <Text variant="body" render={<p />}>
            {followUp.next}
          </Text>
        </div>
      ) : null}
      <div className="flex flex-col gap-2 px-2">
        <Origin followUp={followUp} />
        <Connections context={context} followUp={followUp} />
        <Touches layout={context.layout} touches={followUp.touches} />
      </div>
      {answering ? (
        <AnswerForm
          homeEnvironmentId={context.homeEnvironmentId}
          followUp={followUp}
          answer={answer}
          disabled={disabled}
          onAnswerChange={setAnswer}
          onStart={(project, text) => void start(project, text)}
          onCancel={() => setAnswering(false)}
        />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={disabled} onClick={() => setAnswering(true)}>
            <MessageSquareReplyIcon />
            <T context="verb, answers the follow-up's question">Answer</T>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled}
            onClick={() =>
              void apply(followUp.id, {
                dueAt: new Date(nowMs + SNOOZE_DAYS * 86_400_000).toISOString(),
              })
            }
          >
            <BellOffIcon />
            <T>Snooze 30 days</T>
          </Button>
          <Button
            size="sm"
            variant="ghost-destructive"
            disabled={disabled}
            onClick={() =>
              void apply(followUp.id, {
                status: "dropped",
                ...(openParts > 0 ? { cascade: true } : {}),
              })
            }
          >
            <Trash2Icon />
            {openParts > 0 ? (
              gt`${plural(
                { count: openParts },
                {
                  one: part`Drop with ${{ count: openParts }} open part`,
                  other: part`Drop with ${{ count: openParts }} open parts`,
                },
              )}`
            ) : (
              <T context="verb, drops the follow-up">Drop</T>
            )}
          </Button>
        </div>
      )}
    </article>
  );
}

/** A parent one thread can do together: its progress, its open parts, and Start. */
function GroupCard(props: { readonly context: BoardContext; readonly group: FollowUpGroup }) {
  const { group, context } = props;
  const gt = useGT();
  const startThread = useStartFollowUpThread();
  const canSave = useAtomValue(followUpEnvironment.save.permissionAtom(context.homeEnvironmentId));
  const [starting, setStarting] = useState(false);
  const { parent } = group;
  const start = async (project: EnvironmentProject) => {
    setStarting(true);
    await startThread({
      homeEnvironmentId: context.homeEnvironmentId,
      followUp: parent,
      project,
      parts: group.members,
    });
    setStarting(false);
  };
  return (
    <article className="flex flex-col gap-3 rounded-card surface-card p-4">
      <header className="flex flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <ContentButton
            variant="inset-row-multiline"
            aria-current={parent.id === context.selectedId ? "true" : undefined}
            onClick={() => context.onSelect(parent.id)}
          >
            <Text variant="label" render={<h4 />}>
              {parent.title}
            </Text>
          </ContentButton>
          <PriorityBadge priority={parent.priority} />
          <span className="min-w-0 flex-1" />
          <span className="flex w-28 shrink-0 flex-col gap-1">
            <Text variant="caption" tone="muted" numeric>
              <T>
                <Var>{group.done}</Var> of <Var>{group.total}</Var> done
              </T>
            </Text>
            <Meter
              value={group.done}
              max={Math.max(1, group.total)}
              role="progressbar"
              tone="success"
              aria-label={gt`${plural(
                { total: group.total },
                {
                  one: part`${{ done: group.done }} of ${{ total: group.total }} part done`,
                  other: part`${{ done: group.done }} of ${{ total: group.total }} parts done`,
                },
              )}`}
            />
          </span>
        </div>
        {parent.summary !== null ? (
          <Text variant="body" render={<p className="px-2" />}>
            {parent.summary}
          </Text>
        ) : null}
        {group.unblocks > 0 ? (
          <Text variant="caption" tone="muted" render={<p className="px-2" />}>
            <T>
              Unblocks <Var>{group.unblocks}</Var> more
            </T>
          </Text>
        ) : null}
      </header>
      {group.members.length > 0 ? (
        <div className="flex flex-col">
          {group.members.map((member) => (
            <FollowUpRow
              key={member.followUp.id}
              context={context}
              followUp={member.followUp}
              depth={member.depth - 1}
            />
          ))}
        </div>
      ) : null}
      <div className="px-2">
        <Touches layout={context.layout} touches={group.touches} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <StartButton
          followUp={parent}
          disabled={starting || !canSave}
          label={gt`Start a thread`}
          onStart={(project) => void start(project)}
        />
      </div>
    </article>
  );
}

/** Rows, with the open parts of any parent nested under it. */
function Rows(props: {
  readonly context: BoardContext;
  readonly followUps: ReadonlyArray<FollowUp>;
}) {
  const rows = followUpSectionRows(props.context.followUps, props.followUps, props.context.nowMs);
  return (
    <div className="flex flex-col">
      {rows.map((row) => (
        <FollowUpRow
          key={row.followUp.id}
          context={props.context}
          followUp={row.followUp}
          depth={row.depth}
        />
      ))}
    </div>
  );
}

/**
 * One store's follow-ups by who moves them next, with the map and the flow on top. Ideas have a
 * view of their own and no count anywhere.
 */
export function FollowUpBoardView(props: {
  readonly store: FollowUpBoardStore;
  readonly view: "board" | "ideas";
  readonly showClosed: boolean;
  readonly node: string | null;
  readonly onSelectNode: (node: string | null) => void;
  readonly selectedId: string | undefined;
  readonly onSelect: (id: FollowUpId) => void;
}) {
  const { store } = props;
  const gt = useGT();
  const nowMs = useNowMs();
  const layout = store.map === null ? null : layoutFollowUpMap(store.map);
  const node = props.node !== null && layout?.byId.has(props.node) ? props.node : null;
  // The map and its filter show on the board only, so Ideas lists every idea.
  const matches =
    props.view === "ideas" || layout === null || node === null
      ? undefined
      : (followUp: FollowUp) => followUpTouchesNode(layout, followUp, node);
  const board = buildFollowUpBoard(store.followUps, nowMs, matches);
  const context: BoardContext = {
    homeEnvironmentId: store.environmentId,
    followUps: store.followUps,
    layout,
    nowMs,
    selectedId: props.selectedId,
    onSelect: props.onSelect,
  };
  const owed = store.followUps.filter(
    (followUp) => !isFollowUpClosed(followUp) && followUp.lane !== "idea",
  );

  if (props.view === "ideas") {
    return board.ideas.length === 0 ? (
      <Text variant="body" tone="muted" render={<p className="px-2" />}>
        <T>No ideas yet. Agents keep options nobody owes here.</T>
      </Text>
    ) : (
      <section className="flex flex-col">
        <SectionHeader label={gt`Ideas`} />
        <Rows context={context} followUps={board.ideas} />
      </section>
    );
  }

  const closed = props.showClosed
    ? groupFollowUps(store.followUps).closed.filter((followUp) => matches?.(followUp) ?? true)
    : [];
  const readyCount = board.readyGroups.length + board.ready.length;
  const nothing =
    board.backNow.length +
      board.needsYou.length +
      readyCount +
      board.unsorted.length +
      board.pickedUp.length +
      board.later.length +
      board.checks.length +
      closed.length ===
    0;
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap gap-3">
        <FollowUpFlowChart
          flow={store.flow}
          ages={followUpAges(store.followUps, nowMs)}
          open={owed.length}
        />
        {layout !== null ? (
          <div className="min-w-0 grow-[3] basis-96">
            <FollowUpMapView
              layout={layout}
              counts={countFollowUpsByNode(layout, owed)}
              selected={node}
              onSelect={props.onSelectNode}
            />
          </div>
        ) : null}
      </div>
      {node !== null && layout !== null ? (
        <div className="flex items-center gap-2 px-2">
          <Text variant="body" tone="muted">
            <T>
              Follow-ups that touch <Var>{layout.byId.get(node)!.label}</Var>
            </T>
          </Text>
          <Button size="xs" variant="ghost" onClick={() => props.onSelectNode(null)}>
            <XIcon />
            <T>Show all</T>
          </Button>
        </div>
      ) : null}
      {nothing ? (
        <Text variant="body" tone="muted" render={<p className="px-2" />}>
          <T>Nothing to follow up on. Agents add follow-ups here as they work.</T>
        </Text>
      ) : null}
      {board.backNow.length > 0 ? (
        <section className="flex flex-col">
          <SectionHeader label={gt`Back now`} count={board.backNow.length} />
          <Rows context={context} followUps={board.backNow} />
        </section>
      ) : null}
      {board.needsYou.length > 0 ? (
        <section className="flex flex-col gap-3">
          <SectionHeader label={gt`Needs you`} count={board.needsYou.length} />
          {board.needsYou.map((followUp) => (
            <NeedsYouCard key={followUp.id} context={context} followUp={followUp} />
          ))}
        </section>
      ) : null}
      {readyCount > 0 ? (
        <section className="flex flex-col gap-3">
          <SectionHeader label={gt`Ready to start`} count={readyCount} />
          {board.readyGroups.map((group) => (
            <GroupCard key={group.parent.id} context={context} group={group} />
          ))}
          {board.ready.length > 0 ? <Rows context={context} followUps={board.ready} /> : null}
        </section>
      ) : null}
      {board.unsorted.length > 0 ? (
        <section className="flex flex-col">
          <SectionHeader
            label={gt({ context: "follow-ups the nightly pass hasn't sorted yet" })`Unsorted`}
            count={board.unsorted.length}
          />
          <Rows context={context} followUps={board.unsorted} />
        </section>
      ) : null}
      {board.pickedUp.length > 0 ? (
        <section className="flex flex-col">
          <SectionHeader label={gt`Picked up`} count={board.pickedUp.length} />
          <Rows context={context} followUps={board.pickedUp} />
        </section>
      ) : null}
      {board.later.length > 0 ? (
        <CollapsedSection
          label={gt({ context: "follow-ups moved to a later date" })`Later`}
          count={board.later.length}
        >
          <Rows context={context} followUps={board.later} />
        </CollapsedSection>
      ) : null}
      {board.checks.length > 0 ? (
        <CollapsedSection label={gt`Checks`} count={board.checks.length}>
          <Rows context={context} followUps={board.checks} />
        </CollapsedSection>
      ) : null}
      {closed.length > 0 ? (
        <section className="flex flex-col">
          <SectionHeader
            label={gt({ context: "follow-ups that are done, dropped or merged" })`Closed`}
            count={closed.length}
          />
          <Rows context={context} followUps={closed} />
        </section>
      ) : null}
    </div>
  );
}
