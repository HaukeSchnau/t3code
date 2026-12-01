# Dictation survives a dropped voice stream

## Fork requirement

A dictation must never be lost because the live transcription socket (`/ws/voice`) closed. On
2026-12-01 a desktop recording of 2 minutes 20 seconds disappeared when the connection to the
transcribing environment dropped mid-sentence. Upstream ends the recording on any stream error,
discards the audio, and asks the user to record again. Upstream's batch retry
(`retryFailedRecording` in `packages/client-runtime/src/voice-input/controller.ts`) skips streaming
sessions.

## Behavior

`apps/web/src/speech/browserPcmCapture.ts` keeps every PCM chunk while it also feeds the stream, and
builds the recording blob on stop as batch mode does. When the stream fails while audio consent
still holds, `browserVoiceInput.ts` reports it to the capture (`streamFailed`) and does not interrupt
the recording. From then on the capture reports no streaming session, so:

- a failure while recording continues the recording, and the controller transcribes the whole blob
  in batch mode at stop;
- a failure while finishing falls back to batch transcription of the same blob;
- a failed batch transcription keeps the blob through the controller's existing retry, so the next
  press sends it again.

A stream that fails because consent was revoked still ends the recording right away. Batch upload
checks consent again. The controller and the mobile client are unchanged. Mobile does not stream
to an environment.

## Maintenance

Retire this patch if upstream keeps streamed audio after a stream error and transcribes or retries
it.
