import { memo, useEffect, useRef } from "react";
import { useMediaQuery } from "~/hooks/useMediaQuery";

const WAVEFORM_BAR_COUNT = 24;
const WAVEFORM_BAR_IDS = Array.from({ length: WAVEFORM_BAR_COUNT }, (_, index) => String(index));
const WAVEFORM_REST_SCALE = 0.2;

export const VoiceWaveform = memo(function VoiceWaveform(props: { level: number }) {
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const barsRef = useRef<Array<HTMLSpanElement | null>>([]);
  const levelsRef = useRef(Array<number>(WAVEFORM_BAR_COUNT).fill(0));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates native waveform bar styles when microphone levels arrive
  useEffect(() => {
    const levels = levelsRef.current;
    levels.copyWithin(0, 1);
    levels[levels.length - 1] = props.level;
    barsRef.current.forEach((bar, index) => {
      if (!bar) return;
      const level = levels[index] ?? 0;
      bar.style.opacity = String(0.3 + level * 0.55);
      bar.style.transform = `scaleY(${prefersReducedMotion ? 0.4 : Math.max(WAVEFORM_REST_SCALE, level)})`;
    });
  }, [prefersReducedMotion, props.level]);

  return (
    <div
      aria-hidden
      className="flex h-4 min-w-0 flex-1 items-center justify-end gap-0.5 overflow-hidden"
    >
      {WAVEFORM_BAR_IDS.map((id, index) => (
        <span
          key={id}
          ref={(bar) => {
            barsRef.current[index] = bar;
          }}
          className="h-full w-0.5 shrink-0 origin-center rounded-full bg-foreground opacity-35 transition-[transform,opacity] duration-100 ease-out motion-reduce:transition-none"
          style={{ transform: `scaleY(${prefersReducedMotion ? 0.4 : WAVEFORM_REST_SCALE})` }}
        />
      ))}
    </div>
  );
});

/**
 * The voice level capsule's surface, shared by the meter above the composer and the window-wide
 * indicator: an opaque tint of the text color over the background, a hairline edge and a soft
 * shadow, so it reads the same in every theme.
 */
export const VOICE_LEVEL_PILL_SURFACE =
  "bg-[color-mix(in_srgb,var(--foreground)_4.6%,var(--background))] text-foreground shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent),0_2px_8px_#0001]";

/**
 * The capsule's level row: bars that taper toward its round ends and fade out just before them,
 * growing in once when it appears. Pair with `fadeEdges="symmetric"` and a width.
 */
export const VOICE_LEVEL_PILL_METER =
  "h-[22px] shrink-0 [mask-image:linear-gradient(90deg,transparent,#000_15%,#000_85%,transparent)] motion-safe:animate-voice-level-in";
