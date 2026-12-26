import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import { MOBILE_VOICE_INPUT_BEHAVIOR } from "@t3tools/client-runtime/voice-input";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useSubmitThroughSession } from "./useSubmitThroughSession";
import { createVoiceInputTarget, VoiceInputSession } from "./voiceInputSession";

function createSession(transcribe: () => Promise<string>) {
  const transcriber: VoiceTranscriber = {
    prepare: async () => ({ locale: "en-US", transcribe }),
  };
  return new VoiceInputSession({
    recorder: {
      uri: "file:///voice.m4a",
      prepareToRecordAsync: async () => {},
      record: () => {},
      stop: async () => {},
    },
    canStart: () => true,
    getTranscriber: () => transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    sampleRecording: () => ({ durationMillis: 1_000, metering: -20 }),
    publishAudioLevels: () => {},
    keepAwake: () => () => {},
    behavior: { ...MOBILE_VOICE_INPUT_BEHAVIOR, minimumRecordingDurationMs: 0 },
  });
}

it.each([
  { outcome: "lands", sent: ["Typed and spoken"], text: "Typed and spoken" },
  { outcome: "fails", sent: [], text: "Typed" },
])(
  "a submit pressed while recording sends $sent when the transcript $outcome",
  async ({ outcome, sent, text }) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const transcript = Promise.withResolvers<string>();
    const session = createSession(() => transcript.promise);
    const submitted: string[] = [];
    let field!: {
      readonly text: string;
      readonly write: (text: string) => void;
      readonly submit: () => void;
      readonly canSubmit: (ready: boolean) => boolean;
    };
    function Field() {
      const [draft, setDraft] = useState("Typed");
      const submission = useSubmitThroughSession<void>(session, ["draft"], () => {
        submitted.push(draft);
      });
      field = { text: draft, write: setDraft, ...submission };
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Field />));
    await act(() =>
      session.start(
        createVoiceInputTarget(
          "draft",
          () => field.text,
          (next) => field.write(next),
          { start: 5, end: 5 },
        ),
      ),
    );

    act(() => field.submit());
    expect(field.canSubmit(true)).toBe(false);
    expect(submitted).toEqual([]);
    await act(async () => {
      if (outcome === "lands") transcript.resolve("and spoken");
      else transcript.reject(new Error("offline"));
      await vi.waitFor(() =>
        expect(session.getSnapshot().state.phase).toBe(outcome === "lands" ? "idle" : "error"),
      );
    });

    expect(submitted).toEqual(sent);
    expect(field.text).toBe(text);
    act(() => root.unmount());
    session.dispose();
  },
);
