import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import type {
  FollowUp,
  FollowUpActor,
  FollowUpLane,
  FollowUpPriority,
  FollowUpStatus,
} from "@t3tools/contracts/followUps";
import { mSource, msg, type Msg } from "gt-react-native";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import type { MessageResolver } from "../../i18n/messages";

export const FOLLOW_UP_ICON = "tray.and.arrow.down" satisfies AppSymbolName;

/** The Later menu: the snooze presets' rules, so "Next week" means the same in both menus. */
export const FOLLOW_UP_LATER_PRESETS: ReadonlyArray<SnoozePresetSetting> = [
  { kind: "at", day: "tomorrow", time: "09:00" },
  { kind: "at", day: "monday", time: "09:00" },
  { kind: "after", minutes: 30 * 24 * 60 },
];

/** `msg()` labels, plain English until resolved with `useMessages()` where they render. */
export const FOLLOW_UP_STATUS_LABELS: Readonly<Record<FollowUpStatus, string>> = {
  open: msg("Open"),
  picked_up: msg("Picked up"),
  done: msg("Done"),
  dropped: msg("Dropped"),
  merged: msg("Merged"),
};

export const FOLLOW_UP_LANE_LABELS: Readonly<Record<FollowUpLane, string | Msg>> = {
  you: msg("Needs you"),
  ready: msg("Ready to start"),
  check: msg({ context: "a follow-up a date or an event settles" })`Check`,
  idea: msg("Idea"),
};

export const FOLLOW_UP_PRIORITY_LABELS: Readonly<Record<FollowUpPriority, string | Msg>> = {
  urgent: msg({ context: "follow-up priority" })`Urgent`,
  high: msg({ context: "follow-up priority" })`High`,
  medium: msg({ context: "follow-up priority" })`Medium`,
  low: msg({ context: "follow-up priority" })`Low`,
};

export function formatFollowUpDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** When it comes back: its date, else the moment it waits for. */
function followUpWhenLabel(followUp: FollowUp): string | null {
  if (followUp.dueAt !== null) return formatFollowUpDate(followUp.dueAt);
  return followUp.condition;
}

export function followUpActorLabel(
  actor: FollowUpActor,
  resolve: MessageResolver = mSource,
): string {
  return actor.kind === "user"
    ? resolve(msg({ context: "who changed a follow-up" })`You`)
    : actor.kind === "expiry"
      ? resolve(msg({ context: "who changed a follow-up" })`Expiry`)
      : actor.kind === "gardener"
        ? resolve(msg({ context: "who changed a follow-up" })`Gardener`)
        : resolve(msg({ context: "who changed a follow-up" })`Agent`);
}

/** The row's second line: type, tags, date or condition, and where it came from. */
export function followUpRowDescription(
  followUp: FollowUp,
  resolve: MessageResolver = mSource,
): string {
  const origin =
    followUp.origin !== null
      ? followUp.origin.threadTitle !== null
        ? resolve(msg`From ${{ title: followUp.origin.threadTitle }}`)
        : resolve(msg("From a thread"))
      : followUp.createdBy.kind === "user"
        ? resolve(msg("Added by you"))
        : followUp.createdBy.kind === "gardener"
          ? resolve(msg("Added by the gardener"))
          : resolve(msg("Added by an agent"));
  return [
    followUp.type,
    followUp.tags.length > 0 ? followUp.tags.map((tag) => `#${tag}`).join(" ") : null,
    followUpWhenLabel(followUp),
    origin,
  ]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");
}

export function followUpFieldValue(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}
