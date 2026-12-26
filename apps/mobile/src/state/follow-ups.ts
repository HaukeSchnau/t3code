import {
  createFollowUpEnvironmentAtoms,
  createLinkedFollowUpAtomFamily,
  followUpHomes,
  type FollowUpHome,
  type LinkedFollowUp,
} from "@t3tools/client-runtime/state/follow-ups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { followUpLinkHrefs } from "@t3tools/shared/followUpLinks";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { connectionAtomRuntime } from "../connection/runtime";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { serverEnvironment } from "./server";

/** Fork: follow-ups (patches/follow-ups.md). */
export const followUpEnvironment = createFollowUpEnvironmentAtoms(connectionAtomRuntime);

/** One subscription per home serves the tab, the inbox and the detail page while nothing closed is shown. */
export function openFollowUpsAtom(environmentId: EnvironmentId) {
  return followUpEnvironment.snapshot({ environmentId, input: {} });
}

export function allFollowUpsAtom(environmentId: EnvironmentId) {
  return followUpEnvironment.snapshot({ environmentId, input: { includeClosed: true } });
}

const linkedFollowUpAtom = createLinkedFollowUpAtomFamily(
  followUpEnvironment.snapshot,
  connectedEnvironmentIdsAtom,
);

const NO_LINKED_FOLLOW_UPS = Atom.make<ReadonlyMap<string, LinkedFollowUp>>(new Map()).pipe(
  Atom.withLabel("mobile:linked-follow-ups:empty"),
);
// Keyed by the hrefs joined with spaces, which a follow-up link never contains.
const linkedFollowUpsAtom = Atom.family((key: string) => {
  const hrefs = key.split(" ");
  return Atom.make(
    (get): ReadonlyMap<string, LinkedFollowUp> =>
      new Map(hrefs.map((href) => [href, get(linkedFollowUpAtom(href))])),
  ).pipe(Atom.withLabel(`mobile:linked-follow-ups:${key}`));
});

/** The follow-ups a message links to, by href, for its chips. */
export function useLinkedFollowUps(markdown: string): ReadonlyMap<string, LinkedFollowUp> {
  const hrefs = followUpLinkHrefs(markdown);
  return useAtomValue(
    hrefs.length === 0 ? NO_LINKED_FOLLOW_UPS : linkedFollowUpsAtom(hrefs.join(" ")),
  );
}

/** The homes of the switched-on environments. A server without the feature advertises none. */
export const followUpHomesAtom = Atom.make((get) => {
  const next = followUpHomes(
    get(connectedEnvironmentIdsAtom).flatMap((environmentId) => {
      const followUpHome = get(serverEnvironment.configValueAtom(environmentId))?.followUpHome;
      return followUpHome === undefined ? [] : [{ environmentId, followUpHome }];
    }),
  );
  const previous = Option.getOrUndefined(get.self<ReadonlyArray<FollowUpHome>>());
  // Config pushes for unrelated settings must not resubscribe or rebuild the thread list.
  return previous?.length === next.length &&
    previous.every(
      (home, index) =>
        home.environmentId === next[index]!.environmentId &&
        home.connected === next[index]!.connected,
    )
    ? previous
    : next;
}).pipe(Atom.withLabel("mobile:follow-up-homes"));

/** The home that keeps an environment's follow-ups, or null when its server has none. */
export const environmentFollowUpHomeAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) => get(serverEnvironment.configValueAtom(environmentId))?.followUpHome ?? null,
  ).pipe(Atom.withLabel(`mobile:follow-up-home:${environmentId}`)),
);
