import { useGT } from "gt-react";

import { textDirection } from "~/textDirection";
import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import {
  useRetainedVoiceInputSession,
  useVoiceInputSessionSnapshot,
  useVoiceOwnerPresented,
} from "../../speech/voiceInputSession";
import { Button } from "../ui/button";
import { ComposerSpeechButton } from "./ComposerSpeechButton";

/**
 * Keeps the chosen destination's dictation alive across navigation and, while the draft it
 * records into is off screen, shows it so it can be finished, cancelled, or returned to.
 */
export function GlobalVoiceInputIndicator({ hidden = false }: { hidden?: boolean }) {
  const gt = useGT();
  const { session } = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const { state, target } = useVoiceInputSessionSnapshot(session);
  const presented = useVoiceOwnerPresented(target?.ownerKey ?? null);
  if (hidden || !session || !target || state.phase === "idle" || presented) return null;
  const threadLabel = target.label ?? gt`Untitled thread`;

  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-100 flex justify-center px-4">
      <div className="pointer-events-auto flex max-w-full items-center gap-1 rounded-full bg-popover p-0.5 shadow-lg/5 [-webkit-app-region:no-drag]">
        <Button
          type="button"
          size="sm-pill"
          variant="ghost"
          disabled={!target.open}
          onClick={() => target.open?.()}
          className="min-w-0 shrink"
        >
          <span className="truncate" dir={textDirection(threadLabel)}>
            {threadLabel}
          </span>
        </Button>
        <ComposerSpeechButton
          state={state}
          rawAudio={Boolean(target.attachRecording)}
          onStart={() => void session.start(target)}
          dictation={{
            // The button subscribes to the level itself, so this indicator does not re-render per level.
            ownerKey: target.ownerKey,
            onStop: () => void session.stop(),
            onCancel: () => session.cancel(),
            onSkipPostProcessing: () => session.skipPostProcessing(),
          }}
        />
      </div>
    </div>
  );
}
