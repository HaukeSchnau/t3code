import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import type { VoiceInputSession, VoiceInputSnapshot } from "./voiceInputSession";

function dictatingOwner(snapshot: VoiceInputSnapshot, ownerKeys: ReadonlyArray<string>) {
  return snapshot.ownerKey !== null &&
    ownerKeys.includes(snapshot.ownerKey) &&
    voiceInputBlocksSubmission(snapshot.state)
    ? snapshot.ownerKey
    : null;
}

/**
 * Submits drafts that may still be waiting for a transcript. A submit pressed while one of
 * `ownerKeys` is dictated stops the recording and runs `submit` once the transcript has rendered,
 * so `submit` checks and sends the text it became. A failed or abandoned dictation submits nothing.
 */
export function useSubmitThroughSession<Choice>(
  session: VoiceInputSession,
  ownerKeys: ReadonlyArray<string>,
  submit: (choice: Choice) => void,
) {
  const owner = useSyncExternalStore(session.subscribe, () =>
    dictatingOwner(session.getSnapshot(), ownerKeys),
  );
  const canQueue = useSyncExternalStore(session.subscribe, () => {
    const { pendingSendOwnerKey, state } = session.getSnapshot();
    return state.phase !== "preparing" && pendingSendOwnerKey === null;
  });
  const [landed, setLanded] = useState<{
    readonly owner: string;
    readonly choice: Choice;
  } | null>(null);
  const submitLanded = useEffectEvent((next: NonNullable<typeof landed>) => {
    // The question a transcript was for can be replaced by the next one before this runs.
    if (ownerKeys.includes(next.owner)) submit(next.choice);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the recorder lands a transcript outside React, and only the render after it holds the text to submit
  useEffect(() => {
    if (landed !== null) submitLanded(landed);
  }, [landed]);
  return {
    /** The draft being dictated, from the mic's press until its transcript is in. */
    dictating: owner,
    /** Whether a submit press does something now. While dictating, `ready` waits for the transcript. */
    canSubmit: (ready: boolean) => (owner === null ? ready : canQueue),
    /** Finishes the recording without submitting. */
    stop: () => {
      if (owner !== null) void session.controller.stop();
    },
    submit: (choice: Choice) => {
      if (owner === null) submit(choice);
      else session.queueSend(owner, () => setLanded({ owner, choice }));
    },
  };
}
