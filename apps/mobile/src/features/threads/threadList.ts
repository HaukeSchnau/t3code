import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListRowItem as SharedThreadListRowItem,
  type ThreadListVariant,
} from "@t3tools/client-runtime/state/thread-list";
import {
  resolveSnoozePresets,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { placementWaitOf } from "@t3tools/client-runtime/state/placement-wait";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadNeedsYou } from "@t3tools/client-runtime/state/thread-inbox";
import {
  resolveThreadListRowStatus as resolveSharedThreadListRowStatus,
  resolveThreadListStatus as resolveSharedThreadListStatus,
  type ThreadListRowStatusInput,
  type ThreadListStatus as SharedThreadListStatus,
  type ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import { mSource, msg, part as gtPart, plural } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";

export type ThreadListRowItem = SharedThreadListRowItem<PendingNewTask>;

/** Shared statuses plus `room`, a run that waits for a machine (patches/fleet-placement.md). */
export type ThreadListStatus = SharedThreadListStatus | "room";

type ThreadListStatusSource = ThreadListStatusInput &
  Pick<EnvironmentThreadShell, "pendingUserInputAt" | "openAsks"> &
  Partial<Pick<EnvironmentThreadShell, "placement" | "roomWait">>;

export function resolveThreadListStatus(thread: ThreadListStatusSource): ThreadListStatus {
  return withForkStatus(thread, resolveSharedThreadListStatus(thread));
}

/** Row status: what the user has already opened settles to ready (the shared resolver's rules). */
export function resolveThreadListRowStatus(
  thread: ThreadListStatusSource & ThreadListRowStatusInput,
): ThreadListStatus {
  return withForkStatus(thread, resolveSharedThreadListRowStatus(thread));
}

function withForkStatus(
  thread: ThreadListStatusSource,
  status: SharedThreadListStatus,
): ThreadListStatus {
  if (status === "approval" || status === "input") return status;
  // A guest is waiting on the owner; the agent's own requests come first. An ask reads like a
  // question even while the thread works on, since the agent waits on the answer.
  switch (threadNeedsYou(thread)?.kind) {
    case "guest":
      return "request";
    case "turn_end":
    case "page":
      return "input";
  }
  if (
    placementWaitOf({
      placement: thread.placement ?? null,
      roomWait: thread.roomWait ?? null,
      runtime: thread.runtime,
    }) !== null
  ) {
    return "room";
  }
  return status;
}

export function isThreadListRowItem(value: { readonly type: string }): value is ThreadListRowItem {
  return (
    value.type === "list-thread" ||
    value.type === "list-group" ||
    value.type === "list-pending" ||
    value.type === "list-needs-you-section" ||
    value.type === "list-needs-you-end" ||
    value.type === "list-older-shelf" ||
    value.type === "list-project-folder" ||
    value.type === "list-project-folder-more" ||
    value.type === "list-working-shelf" ||
    value.type === "list-snoozed-shelf" ||
    value.type === "list-settled-shelf"
  );
}

export function resolveThreadListSnoozePresetsByEnvironment(
  presetsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
  resolve: MessageResolver,
  // Keep the memo keyed to the catalog even if its resolver retains its identity.
  _locale: string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>> {
  const bySettings = new Map<
    ReadonlyArray<SnoozePresetSetting> | undefined,
    ReadonlyArray<SnoozePreset>
  >();
  const date = new Date(now);
  return new Map(
    Array.from(presetsByEnvironment, ([environmentId, settings]) => {
      let presets = bySettings.get(settings);
      if (!presets) {
        presets = resolveSnoozePresets(date, settings ? { presets: settings } : {}, resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

export function threadListShowMoreAccessibilityLabel(
  hiddenCount: number,
  resolve: MessageResolver = mSource,
): string {
  return resolve(
    msg`${plural(
      { count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) },
      {
        one: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled thread`,
        other: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled threads`,
      },
    )}`,
  );
}

export function threadListRowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: ThreadListVariant;
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = mSource,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
        : (input.statusLabel ?? input.timeLabel);
  // Leaves out empty parts, such as a ready row's time label while its Done is hidden.
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter(Boolean)
    .join(", ");
}
