import { useAtomMount } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import type { IssueRef } from "@t3tools/contracts/issue";
import { useImperativeHandle, useRef, type Ref } from "react";
import { useIntentTarget } from "~/hooks/useIntentTarget";
import { useStableCallback } from "~/hooks/useStableCallback";
import { issueEnvironment } from "~/state/issues";
import type { IssueRowTarget } from "./IssueRow";

export function issuePanelReference(
  target: Omit<IssueRef, "host"> & { readonly host?: string | undefined },
): IssueRef {
  return {
    projectId: target.projectId,
    tracker: target.tracker,
    ...(target.host ? { host: target.host.toLowerCase() } : {}),
    scope: target.scope,
    key: target.key,
  };
}

const EMPTY_PREFETCH_ATOM = Atom.make(undefined);

type IntentTargetSetter = (target: IssueRowTarget | null) => void;

/** Like usePullRequestIntentPrefetch: the read lives in the returned element, not the list. */
export function useIssueIntentPrefetch(isListed: (target: IssueRowTarget) => boolean) {
  const setIntent = useRef<IntentTargetSetter | null>(null);
  const prefetch = useStableCallback((next: IssueRowTarget | null) => {
    setIntent.current?.(next);
  });
  return { prefetch, reads: <IssueIntentReads ref={setIntent} isListed={isListed} /> };
}

function IssueIntentReads({
  ref,
  isListed,
}: {
  ref: Ref<IntentTargetSetter>;
  isListed: (target: IssueRowTarget) => boolean;
}) {
  const [target, setIntent] = useIntentTarget(isListed);
  useImperativeHandle(ref, () => setIntent, [setIntent]);
  useAtomMount(
    target === null
      ? EMPTY_PREFETCH_ATOM
      : issueEnvironment.detail({
          environmentId: target.environmentId,
          input: issuePanelReference(target),
        }),
  );
  return null;
}
