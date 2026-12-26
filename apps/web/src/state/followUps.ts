import {
  createFollowUpEnvironmentAtoms,
  createLinkedFollowUpAtomFamily,
  type FollowUpHome,
  followUpHomes,
} from "@t3tools/client-runtime/state/follow-ups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FollowUpsSubscribeInput } from "@t3tools/contracts/followUps";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList } from "./environmentAtomList";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";

/** Follow-ups (patches/follow-ups.md). */
export const followUpEnvironment = createFollowUpEnvironmentAtoms(connectionAtomRuntime);

/** A chat's link to a follow-up, by href. */
export const linkedFollowUpAtom = createLinkedFollowUpAtomFamily(
  followUpEnvironment.snapshot,
  environmentSummaries.connectedEnvironmentIdsAtom,
);

// The page and the follow-up link chips read the same open-only subscription.
const OPEN_FOLLOW_UPS: FollowUpsSubscribeInput = {};
const ALL_FOLLOW_UPS: FollowUpsSubscribeInput = { includeClosed: true };

export const openFollowUpSnapshotsAtom = environmentAtomList(
  "web-follow-ups-open",
  (environmentId) => followUpEnvironment.snapshot({ environmentId, input: OPEN_FOLLOW_UPS }),
);

export const allFollowUpSnapshotsAtom = environmentAtomList("web-follow-ups-all", (environmentId) =>
  followUpEnvironment.snapshot({ environmentId, input: ALL_FOLLOW_UPS }),
);

/** The stores the connected environments use, so the active environment mode picks them. */
export const followUpHomesAtom = Atom.make((get) => {
  const next = followUpHomes(
    get(environmentSummaries.connectedEnvironmentIdsAtom).flatMap((environmentId) => {
      // Servers without follow-ups name no home.
      const followUpHome = get(serverEnvironment.configValueAtom(environmentId))?.followUpHome;
      return followUpHome === undefined ? [] : [{ environmentId, followUpHome }];
    }),
  );
  const previous = Option.getOrNull(get.self<ReadonlyArray<FollowUpHome>>());
  return previous !== null &&
    previous.length === next.length &&
    next.every(
      (home, index) =>
        home.environmentId === previous[index]!.environmentId &&
        home.connected === previous[index]!.connected,
    )
    ? previous
    : next;
}).pipe(Atom.withLabel("web-follow-up-homes"));

/** Where a thread's environment saves follow-ups: the home it names, else itself. */
export const followUpHomeOfAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get): EnvironmentId =>
      get(serverEnvironment.configValueAtom(environmentId))?.followUpHome ?? environmentId,
  ).pipe(Atom.withLabel(`web-follow-up-home-of:${environmentId}`)),
);
