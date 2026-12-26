import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  codexOverloadRetry,
  codexOverloadRetryNotice,
  codexResumableRunId,
  isCodexRunActive,
} from "@t3tools/shared/codexTurnContinuation";
import { useCallback, useMemo, useRef } from "react";
import { uuidv4 } from "../../lib/uuid";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadStructureValue } from "../../state/use-thread-detail";

const selectContinuation = (structure: ThreadStructure | null) =>
  structure === null
    ? { canPause: false, resumableRunId: null, retryNotice: null }
    : {
        canPause: isCodexRunActive(structure),
        resumableRunId: codexResumableRunId(structure),
        retryNotice: codexOverloadRetryNotice(codexOverloadRetry(structure)),
      };

/**
 * Pause and message-free Resume for Codex threads. Other providers keep Stop
 * and get neither control. Values are primitives so memoized hosts can skip
 * renders while the projection streams.
 */
export function useCodexTurnContinuation(
  thread: EnvironmentThreadShell | null,
  threadRef: ScopedThreadRef | null,
) {
  const startTurn = useAtomCommand(threadEnvironment.startTurn, "resume thread");
  const { canPause, resumableRunId, retryNotice } = useThreadStructureValue(
    threadRef,
    selectContinuation,
  );
  const environmentId = thread?.environmentId ?? null;
  const threadId = thread?.id ?? null;
  const runtimeMode = thread?.runtimeMode ?? null;
  const interactionMode = thread?.interactionMode ?? null;
  const resumingRef = useRef(false);
  const resume = useCallback(() => {
    if (
      resumingRef.current ||
      environmentId === null ||
      threadId === null ||
      runtimeMode === null ||
      interactionMode === null ||
      resumableRunId === null
    )
      return;
    resumingRef.current = true;
    void startTurn({
      environmentId,
      input: {
        threadId,
        creationSource: "mobile",
        manualContinuationOfRunId: resumableRunId,
        message: { messageId: MessageId.make(uuidv4()), role: "user", text: "", attachments: [] },
        runtimeMode,
        interactionMode,
        dispatchMode: "start",
      },
    }).finally(() => {
      resumingRef.current = false;
    });
  }, [environmentId, interactionMode, resumableRunId, runtimeMode, startTurn, threadId]);
  return useMemo(
    () => ({ canPause, resume: resumableRunId === null ? null : resume, retryNotice }),
    [canPause, resumableRunId, resume, retryNotice],
  );
}
