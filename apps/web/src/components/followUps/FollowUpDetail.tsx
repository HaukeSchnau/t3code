import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  FollowUp,
  FollowUpActor,
  FollowUpId,
  FollowUpLink,
  FollowUpSaveInput,
  FollowUpThreadRef,
  FollowUpType,
  FollowUpLane,
  FollowUpMap,
} from "@t3tools/contracts/followUps";
import {
  CalendarClockIcon,
  CheckIcon,
  ChevronDownIcon,
  RotateCcwIcon,
  Trash2Icon,
  MessageSquarePlusIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { msg, T, useGT, useMessages, Var, part, plural, type Msg } from "gt-react";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { DictatedFieldMic, DictatedTextarea, useDictatedField } from "~/speech/useTextFieldSpeech";
import { useProject, useThreadShell } from "~/state/entities";
import { followUpEnvironment } from "~/state/followUps";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "~/timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { requestCustomSnooze } from "../CustomSnoozeDialog";
import { resolveSnoozePresets } from "../Sidebar.snooze";
import { ThreadContextChip } from "../ThreadContextChip";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { isFollowUpClosed } from "@t3tools/client-runtime/state/follow-ups";
import {
  followUpsByIds,
  layoutFollowUpMap,
  litFollowUpNodes,
  unmappedTouches,
} from "@t3tools/client-runtime/state/follow-up-board";
import { followUpStatusLabel, followUpWhenLabel, PRIORITY_LABELS } from "./followUps.logic";
import { FollowUpProjectPicker } from "./FollowUpProjectPicker";
import { useStartFollowUpThread } from "./useStartFollowUpThread";
import { FollowUpMapStrip } from "./FollowUpMapView";

const LATER_COPY = {
  title: msg("Move follow-up"),
  description: msg("Choose when this follow-up comes back."),
  durationLabel: msg("Back in"),
  submitLabel: msg({ context: "verb" })`Move`,
};

function statusBadgeVariant(followUp: FollowUp) {
  if (followUp.status === "open") return followUp.returnedAt === null ? "outline" : "warning";
  if (followUp.status === "picked_up") return "info";
  if (followUp.status === "done") return "success";
  return "secondary";
}

function linkKey(link: FollowUpLink): string {
  const target =
    link.target.type === "followUp"
      ? link.target.followUpId
      : `${link.target.environmentId}:${link.target.threadId}`;
  return `${link.kind}:${target}`;
}

function fieldValueText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function Fact(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 sm:flex-row sm:gap-4">
      <dt className="w-32 shrink-0 text-muted-foreground">{props.label}</dt>
      <dd className="min-w-0 flex-1">{props.children}</dd>
    </div>
  );
}

function ThreadChip(props: { readonly threadRef: FollowUpThreadRef }) {
  const gt = useGT();
  const { threadRef } = props;
  return (
    <ThreadContextChip
      record={{
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        title: gt({ context: "noun" })`Thread`,
      }}
    />
  );
}

function ActorLabel(props: { readonly actor: FollowUpActor }) {
  const { actor } = props;
  if (actor.kind === "user") return <T>You</T>;
  if (actor.kind === "expiry") return <T>Expiry</T>;
  if (actor.thread === null) {
    return actor.kind === "gardener" ? <T>The nightly pass</T> : <T>An agent</T>;
  }
  const chip = <ThreadChip threadRef={actor.thread} />;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {actor.kind === "gardener" ? (
        <T>
          The nightly pass in <Var>{chip}</Var>
        </T>
      ) : (
        <T>
          An agent in <Var>{chip}</Var>
        </T>
      )}
    </span>
  );
}

function FollowUpHistory(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly followUp: FollowUp;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const history = useEnvironmentQuery(
    followUpEnvironment.history({
      environmentId: props.homeEnvironmentId,
      input: { id: props.followUp.id },
    }),
  );
  const refreshHistory = useEffectEvent(() => history.refresh());
  const updatedAt = props.followUp.updatedAt;
  // A first read is already loading; a cached one is current when it ends with this change.
  const seenUpdatedAt = useRef(history.data === null ? updatedAt : history.data.changes.at(-1)?.at);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the server's change log when the subscribed follow-up changes
  useEffect(() => {
    if (seenUpdatedAt.current === updatedAt) return;
    seenUpdatedAt.current = updatedAt;
    refreshHistory();
  }, [updatedAt]);
  const changes = history.data?.changes ?? [];
  if (changes.length === 0) {
    return history.error ? (
      <p className="text-body text-muted-foreground">
        <T>
          Could not load the history: <Var>{history.error}</Var>
        </T>
      </p>
    ) : null;
  }
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-label text-foreground">
        <T>History</T>
      </h3>
      <ol className="flex flex-col gap-1.5 text-body">
        {changes.toReversed().map((change) => (
          <li
            key={`${change.at}:${change.summary}`}
            className="flex flex-wrap items-baseline gap-x-2"
          >
            <span className="shrink-0 text-meta text-muted-foreground tabular-nums">
              {formatDayAwareTimestamp(change.at, timestampFormat)}
            </span>
            <span className="min-w-0">
              <ActorLabel actor={change.actor} />: {change.summary}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function LaterMenu(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly hasDate: boolean;
  readonly disabled: boolean;
  readonly onMove: (dueAt: string | null) => void;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [open, setOpen] = useState(false);
  const presets = open
    ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
      resolveSnoozePresets(new Date(), timestampFormat, props.homeEnvironmentId)
    : [];
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger render={<Button size="sm" variant="secondary" disabled={props.disabled} />}>
        <CalendarClockIcon />
        <T>Later</T>
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="start">
        {presets.map((preset) => (
          <MenuItem key={preset.id} onClick={() => props.onMove(preset.snoozedUntil)}>
            {preset.label}
            <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
          </MenuItem>
        ))}
        {presets.length > 0 ? <MenuSeparator /> : null}
        <MenuItem
          onClick={async () => {
            const choice = await requestCustomSnooze(LATER_COPY);
            if (choice) props.onMove(choice.snoozedUntil);
          }}
        >
          <T>Pick a date…</T>
        </MenuItem>
        {props.hasDate ? (
          <MenuItem onClick={() => props.onMove(null)}>
            <T>Clear the date</T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

/** Its own component, so closing the popover also discards a recording. */
function DoneForm(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly followUpId: FollowUpId;
  readonly open: boolean;
  readonly disabled: boolean;
  readonly result: string;
  readonly onResultChange: (result: string) => void;
  readonly onSubmit: (result: string) => void;
}) {
  const { result, disabled } = props;
  const resultRef = useRef<HTMLTextAreaElement>(null);
  const { speech, submit } = useDictatedField({
    environmentId: props.homeEnvironmentId,
    ownerKey: JSON.stringify(["follow-up-result", props.homeEnvironmentId, props.followUpId]),
    text: result,
    textareaRef: resultRef,
    onTextChange: props.onResultChange,
    onSubmit: (text) => {
      if (!disabled) props.onSubmit(text.trim());
    },
    disabled: !props.open,
  });
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label className="flex flex-col gap-1.5 text-label">
        <T>What came of it? (optional)</T>
        <DictatedTextarea
          speech={speech}
          textareaRef={resultRef}
          rows={3}
          value={result}
          onValueChange={props.onResultChange}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
      </label>
      <div className="flex items-center justify-end gap-2">
        <DictatedFieldMic speech={speech} disabled={disabled} />
        <Button type="submit" size="sm" disabled={disabled || speech.preparing}>
          <T>Mark done</T>
        </Button>
      </div>
    </form>
  );
}

function DonePopover(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly followUpId: FollowUpId;
  readonly disabled: boolean;
  /** Resolves whether the save went through; the popover keeps the text until it does. */
  readonly onDone: (result: string) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState("");
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setResult("");
      }}
    >
      <PopoverTrigger render={<Button size="sm" variant="secondary" disabled={props.disabled} />}>
        <CheckIcon />
        <T context="verb, marks the follow-up done">Done</T>
      </PopoverTrigger>
      <PopoverPopup align="start" width="md">
        <DoneForm
          homeEnvironmentId={props.homeEnvironmentId}
          followUpId={props.followUpId}
          open={open}
          disabled={props.disabled}
          result={result}
          onResultChange={setResult}
          onSubmit={(text) =>
            void props.onDone(text).then((saved) => {
              if (!saved) return;
              setOpen(false);
              setResult("");
            })
          }
        />
      </PopoverPopup>
    </Popover>
  );
}

function FollowUpActions(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly followUp: FollowUp;
}) {
  const { homeEnvironmentId, followUp } = props;
  const gt = useGT();
  const canSave = useAtomValue(followUpEnvironment.save.permissionAtom(homeEnvironmentId));
  const save = useAtomCommand(followUpEnvironment.save, { reportFailure: false });
  const startThread = useStartFollowUpThread();
  const [busy, setBusy] = useState(false);
  const originShell = useThreadShell(
    followUp.origin === null
      ? null
      : scopeThreadRef(followUp.origin.environmentId, followUp.origin.threadId),
  );
  const originProject = useProject(
    originShell === null ? null : scopeProjectRef(originShell.environmentId, originShell.projectId),
  );
  const disabled = busy || !canSave;

  const apply = async (patch: Omit<FollowUpSaveInput, "id">): Promise<boolean> => {
    setBusy(true);
    const result = await save({
      environmentId: homeEnvironmentId,
      input: { id: followUp.id, ...patch },
    });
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
  const start = async (project: EnvironmentProject) => {
    setBusy(true);
    await startThread({ homeEnvironmentId, followUp, project });
    setBusy(false);
  };

  if (isFollowUpClosed(followUp)) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled}
          onClick={() => void apply({ status: "open" })}
        >
          <RotateCcwIcon />
          <T>Reopen</T>
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {originProject !== null ? (
        <Button size="sm" disabled={disabled} onClick={() => void start(originProject)}>
          <MessageSquarePlusIcon />
          <T>Start a thread</T>
        </Button>
      ) : (
        <FollowUpProjectPicker disabled={disabled} onPick={(project) => void start(project)} />
      )}
      <DonePopover
        homeEnvironmentId={homeEnvironmentId}
        followUpId={followUp.id}
        disabled={disabled}
        onDone={(result) => apply({ status: "done", ...(result === "" ? {} : { result }) })}
      />
      <LaterMenu
        homeEnvironmentId={homeEnvironmentId}
        hasDate={followUp.dueAt !== null}
        disabled={disabled}
        // A picked-up follow-up only comes back once it is open again.
        onMove={(dueAt) =>
          void apply({ dueAt, ...(followUp.status === "picked_up" ? { status: "open" } : {}) })
        }
      />
      <Button
        size="sm"
        variant="ghost-destructive"
        disabled={disabled}
        onClick={() => void apply({ status: "dropped" })}
      >
        <Trash2Icon />
        <T context="verb, drops the follow-up">Drop</T>
      </Button>
    </div>
  );
}

const LANE_LABELS: Readonly<Record<FollowUpLane, string | Msg>> = {
  you: msg`Needs you`,
  ready: msg`Ready to start`,
  check: msg({ context: "a follow-up a date or an event settles" })`Check`,
  idea: msg`Idea`,
};

function FollowUpList(props: {
  readonly followUps: ReadonlyArray<FollowUp>;
  readonly onOpen: (id: FollowUpId) => void;
}) {
  const m = useMessages();
  return (
    <ul className="flex flex-col gap-1">
      {props.followUps.map((item) => (
        <li key={item.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <FollowUpLinkButton id={item.id} title={item.title} onOpen={props.onOpen} />
          {item.status === "open" ? null : (
            <Badge size="sm" variant={statusBadgeVariant(item)}>
              {followUpStatusLabel(item.status, m)}
            </Badge>
          )}
        </li>
      ))}
    </ul>
  );
}

export function FollowUpDetail(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly followUp: FollowUp;
  readonly types: ReadonlyArray<FollowUpType>;
  /** The store's follow-ups, for its parent, parts and dependencies. */
  readonly followUps: ReadonlyArray<FollowUp>;
  readonly map: FollowUpMap | null;
  /** Titles of the follow-ups this store holds, for its links. */
  readonly titleOf: (id: FollowUpId) => string | null;
  readonly onOpenFollowUp: (id: FollowUpId) => void;
}) {
  const { followUp, homeEnvironmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const when = followUpWhenLabel(followUp, timestampFormat, Date.parse(`${nowMinute}:00.000Z`), m);
  const type = props.types.find((candidate) => candidate.name === followUp.type) ?? null;
  const fields = Object.entries(followUp.fields);
  const fieldDescription = (name: string) =>
    type?.fields.find((field) => field.name === name)?.description ?? undefined;
  const layout = props.map === null ? null : layoutFollowUpMap(props.map);
  const parent =
    followUp.parentId === null ? [] : followUpsByIds(props.followUps, [followUp.parentId]);
  const parts = props.followUps.filter((candidate) => candidate.parentId === followUp.id);
  const waitsOn = followUpsByIds(props.followUps, followUp.dependsOn);
  const unblocks = followUpsByIds(props.followUps, followUp.blocks);
  const tags = unmappedTouches(layout, followUp.touches);

  return (
    <article className="flex flex-col gap-6">
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={statusBadgeVariant(followUp)}>
            {followUp.status === "open" && followUp.returnedAt !== null
              ? gt`Back now`
              : followUpStatusLabel(followUp.status, m)}
          </Badge>
          <Badge variant="outline">
            {followUp.lane === null
              ? gt({ context: "follow-ups the nightly pass hasn't sorted yet" })`Unsorted`
              : m(LANE_LABELS[followUp.lane])}
          </Badge>
          {followUp.priority !== null ? (
            <Badge
              variant={
                followUp.priority === "urgent"
                  ? "error"
                  : followUp.priority === "high"
                    ? "warning"
                    : "secondary"
              }
            >
              {m(PRIORITY_LABELS[followUp.priority])}
            </Badge>
          ) : null}
          {followUp.type !== null ? <Badge variant="outline">{followUp.type}</Badge> : null}
          {followUp.tags.map((tag) => (
            <Badge key={tag} variant="secondary">
              {tag}
            </Badge>
          ))}
        </div>
        <h2 className="text-title text-balance text-foreground">{followUp.title}</h2>
        {when !== null ? <p className="text-body text-muted-foreground">{when}</p> : null}
        {followUp.summary !== null && followUp.summary.trim() !== "" ? (
          <p className="text-body text-foreground">{followUp.summary}</p>
        ) : null}
        {followUp.next !== null && followUp.next.trim() !== "" ? (
          <div className="flex flex-col gap-0.5 rounded-row surface-well px-3 py-2">
            <span className="text-caption text-muted-foreground">
              {followUp.lane === "you" ? <T>Your call</T> : <T>Next step</T>}
            </span>
            <p className="text-body text-foreground">{followUp.next}</p>
          </div>
        ) : null}
        <FollowUpActions homeEnvironmentId={homeEnvironmentId} followUp={followUp} />
      </header>

      {followUp.body.trim() !== "" ? (
        <ChatMarkdown text={followUp.body} cwd={undefined} environmentId={homeEnvironmentId} />
      ) : null}

      <dl className="flex flex-col gap-3 rounded-card surface-card-settings p-4 text-body">
        {followUp.origin !== null ? (
          <Fact label={gt`Came from`}>
            <div className="flex flex-col items-start gap-2">
              <ThreadContextChip
                record={{
                  environmentId: followUp.origin.environmentId,
                  threadId: followUp.origin.threadId,
                  title: followUp.origin.threadTitle ?? gt({ context: "noun" })`Thread`,
                }}
              />
              {followUp.origin.quote !== null ? (
                // Chat markdown's quote: a bar in the text's own color.
                <blockquote className="border-s-2 border-current/35 ps-3 whitespace-pre-wrap text-muted-foreground">
                  {followUp.origin.quote}
                </blockquote>
              ) : null}
            </div>
          </Fact>
        ) : null}
        {parent.length > 0 ? (
          <Fact label={gt`Part of`}>
            <FollowUpList followUps={parent} onOpen={props.onOpenFollowUp} />
          </Fact>
        ) : null}
        {parts.length > 0 || followUp.childCounts.total > 0 ? (
          <Fact
            label={gt`${plural(
              { total: followUp.childCounts.total },
              {
                one: part`${{ done: followUp.childCounts.total - followUp.childCounts.open }} of ${{ total: followUp.childCounts.total }} part done`,
                other: part`${{ done: followUp.childCounts.total - followUp.childCounts.open }} of ${{ total: followUp.childCounts.total }} parts done`,
              },
            )}`}
          >
            <FollowUpList followUps={parts} onOpen={props.onOpenFollowUp} />
          </Fact>
        ) : null}
        {waitsOn.length > 0 ? (
          <Fact label={gt`Waits on`}>
            <FollowUpList followUps={waitsOn} onOpen={props.onOpenFollowUp} />
          </Fact>
        ) : null}
        {unblocks.length > 0 ? (
          <Fact label={gt`Unblocks`}>
            <FollowUpList followUps={unblocks} onOpen={props.onOpenFollowUp} />
          </Fact>
        ) : null}
        {followUp.touches.length > 0 ? (
          <Fact label={gt`Touches`}>
            <div className="flex flex-col gap-1.5">
              {layout !== null ? (
                <FollowUpMapStrip
                  layout={layout}
                  lit={litFollowUpNodes(layout, followUp.touches)}
                />
              ) : null}
              {tags.length > 0 ? (
                <span className="flex flex-wrap gap-1">
                  {tags.map((tag) => (
                    <Badge key={tag} variant="secondary" size="sm">
                      {tag}
                    </Badge>
                  ))}
                </span>
              ) : null}
            </div>
          </Fact>
        ) : null}
        {followUp.sightings.length > 0 ? (
          <Fact label={gt`Seen again`}>
            <ol className="flex flex-col gap-2">
              {followUp.sightings.toReversed().map((sighting) => (
                <li key={`${sighting.at}:${sighting.note}`} className="flex flex-col gap-1">
                  <span className="flex flex-wrap items-center gap-1.5 text-meta text-muted-foreground">
                    {formatDayAwareTimestamp(sighting.at, timestampFormat)}
                    {sighting.origin !== null ? (
                      <ThreadContextChip
                        record={{
                          environmentId: sighting.origin.environmentId,
                          threadId: sighting.origin.threadId,
                          title: sighting.origin.threadTitle ?? gt({ context: "noun" })`Thread`,
                        }}
                      />
                    ) : null}
                  </span>
                  <span>{sighting.note}</span>
                </li>
              ))}
            </ol>
          </Fact>
        ) : null}
        {followUp.dueAt !== null ? (
          <Fact label={gt`Date`}>
            {formatChatTimestampTooltip(followUp.dueAt, timestampFormat)}
          </Fact>
        ) : null}
        {followUp.condition !== null && when !== followUp.condition ? (
          <Fact label={gt({ context: "the condition a follow-up waits for" })`When`}>
            {followUp.condition}
          </Fact>
        ) : null}
        {followUp.pickedUpThread !== null ? (
          <Fact label={gt`Picked up in`}>
            <ThreadChip threadRef={followUp.pickedUpThread} />
          </Fact>
        ) : null}
        {followUp.result !== null && followUp.result.trim() !== "" ? (
          <Fact label={gt`Result`}>
            <ChatMarkdown
              text={followUp.result}
              cwd={undefined}
              environmentId={homeEnvironmentId}
            />
          </Fact>
        ) : null}
        {followUp.mergedInto !== null ? (
          <Fact label={gt`Merged into`}>
            <FollowUpLinkButton
              id={followUp.mergedInto}
              title={props.titleOf(followUp.mergedInto)}
              onOpen={props.onOpenFollowUp}
            />
          </Fact>
        ) : null}
        {followUp.links.length > 0 ? (
          <Fact label={gt`Links`}>
            <ul className="flex flex-col gap-1.5">
              {followUp.links.map((link) => (
                <li key={linkKey(link)} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-muted-foreground">{link.kind}</span>
                  {link.target.type === "followUp" ? (
                    <FollowUpLinkButton
                      id={link.target.followUpId}
                      title={props.titleOf(link.target.followUpId)}
                      onOpen={props.onOpenFollowUp}
                    />
                  ) : (
                    <ThreadChip
                      threadRef={{
                        environmentId: link.target.environmentId,
                        threadId: link.target.threadId,
                      }}
                    />
                  )}
                </li>
              ))}
            </ul>
          </Fact>
        ) : null}
        {fields.map(([name, value]) => {
          const description = fieldDescription(name);
          return (
            <Fact key={name} label={name}>
              <span className="break-words whitespace-pre-wrap">{fieldValueText(value)}</span>
              {description ? (
                <p className="text-meta text-muted-foreground">{description}</p>
              ) : null}
            </Fact>
          );
        })}
        <Fact label={gt`Written by`}>
          <span className="inline-flex flex-wrap items-center gap-1">
            <ActorLabel actor={followUp.createdBy} />,{" "}
            {formatDayAwareTimestamp(followUp.createdAt, timestampFormat)}
          </span>
        </Fact>
      </dl>

      <FollowUpHistory homeEnvironmentId={homeEnvironmentId} followUp={followUp} />
    </article>
  );
}

function FollowUpLinkButton(props: {
  readonly id: FollowUpId;
  readonly title: string | null;
  readonly onOpen: (id: FollowUpId) => void;
}) {
  return (
    <Button size="xs" variant="link" onClick={() => props.onOpen(props.id)}>
      {props.title ?? props.id}
    </Button>
  );
}
