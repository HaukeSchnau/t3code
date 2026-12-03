# Voice input

Dictate into the composer, citation comments, diff/file annotations, PR comments, and desktop browser annotations. Transcripts land in your draft for review—nothing is sent to an agent until you submit.

## Choose where audio goes

- **Web and desktop**: Nothing is recorded or sent until you choose a destination in **Settings → Voice → Transcribe with**:
  - **On this Mac (Apple Speech)** (macOS 26+ desktop): Transcribes locally on your Mac (silence filtering and filler removal unavailable; dictionary applies only with cleanup enabled).
  - **A connected environment**: Sends audio over your authenticated connection to transcribe locally on that host and discards the audio. Never silently fails over to another host.
  - **Cloud providers (OpenAI, Grok Voice Transcribe, OpenRouter, ElevenLabs)**: Configure an API key (or [secret reference](./secrets.md)) on an environment to forward recordings to that provider. For OpenRouter you can choose **Sign in with OpenRouter** instead of pasting a key. Dictation starts on a default OpenRouter model; each user can pick another from its live STT catalog in **Settings → Voice**, and T3 Code requests zero data retention.
- **Mobile (iOS and Android)**: Transcribes on-device by default (iOS 26+ or Android 12+ with compatible Google speech services; first use may download a speech model, then works offline). To transcribe on a paired environment or cloud provider instead, configure **Settings → Voice → Transcribe on**. Keep T3 Code open while dictating on Android.

## Set up a local transcription model

In **Settings → Voice → Transcription**, filter by language, download a model, and select **Use model** (reuses matching files from Handy or the Hugging Face cache, or link an existing file via **Use existing**—Core ML/ONNX/MLX builds aren't supported).

- **Advanced**: Configure GPU/CPU (**Auto** falls back to CPU once on GPU error), idle unload timeout, and **Streaming transcription** (disable if live preview lags).
- **Unload now** in **Advanced** frees the loaded model from memory while the engine is idle. The model stays downloaded and selected and loads again when you next transcribe.

## Dictate and shortcuts

- Press the microphone button or `mod+shift+d` to start (`Esc` discards; max recording length: **5 minutes**). While recording, the microphone shows live bars and Send becomes Stop; press the shortcut again, the bars, or Stop to finish.
- Configure tap vs. hold behavior in **Settings → Voice → Dictation shortcut** (**Auto**, **Hold**, or **Toggle**), or remap the chord in [Keybindings](./keybindings.md).
- Using your send shortcut (or Save/Comment/Submit in other editors) while recording finishes transcription and submits automatically.
- On web and desktop, if the connection to the transcribing environment drops while you speak, recording continues without live preview, and the whole recording is transcribed when you stop. If transcription fails, T3 Code keeps the recording: press the microphone or the shortcut again to retry without speaking again, or press `Esc` to discard it.

## Dictation key on Mac

In the macOS desktop app, **Settings → Voice → Dictation key** dictates with one
key, Fn by default. It follows the **Dictation shortcut** mode: with **Auto**, tap
Fn to start and again to finish, or hold it while you speak. Fn with another key,
such as Fn+Delete, still does what it always did, and `Esc` discards.

- Hold **Shift** too to save the transcript as a new draft thread without a
  project. It appears with your drafts in the sidebar and is not sent. Click the
  notice to open it.
- Hold **Control** too to speak an instruction instead of text. With a selection,
  it rewrites the selection ("make this more formal"); without one, it writes new
  text at the cursor. Commands use transcript cleanup, so turn that on first.

Turn on **Use the key in other apps** to dictate anywhere. Text lands where you
started: if that app is still in front when the transcript is ready, T3 Code
pastes it at the cursor and restores your clipboard; otherwise the text is copied
for you to paste. A recording you started in T3 always goes into that composer,
even if you switch apps while talking. A pill at the bottom of the screen shows
progress, also for a recording into T3 while you're in another app. This needs Accessibility permission, and T3 Code's window must stay
open, though it can be behind other windows.

**Read the text around the cursor** sends up to about 1 KB around your cursor in
the other app to transcript cleanup, so the result fits what you're writing. Mac
apps share it; most browsers and Electron apps don't, and password fields never do.

If macOS also reacts to the Globe key, set **System Settings → Keyboard → Press 🌐
key to** to **Do Nothing**. On a keyboard whose Fn key macOS can't see, choose
Right Option or Right Command instead.

## Improve recognition and cleanup

- **Language & translation**: Pick a language or **Auto** (plus **Translate to English** where supported).
- **Personal & project dictionaries**: Add custom terms and common misspelling aliases in **Settings → Voice** (device-level) or scoped to a project/environment (up to 100 combined entries; project entries take priority).
- **Silence filtering & filler removal**: Skip silence (on by default) and strip hesitation words.
- **Transcript cleanup** (off by default): Sends the finished transcript and surrounding draft text (never audio) to your [text generation model](./text-generation.md) (or a dedicated **Cleanup model**) to fix punctuation, numbers, and spoken self-corrections (optionally using a custom **Correction cue** like "scratch that"). Press **Skip** during cleanup to insert raw text.

## Microphones and testing

- **Microphone priority**: Rank built-in, wired, Bluetooth, and CarPlay (iOS) devices in **Settings → Voice**—T3 Code uses the first connected device in the list.
- **Test**: Use **Test microphone** (local 10-second loopback, no transcription) to verify input, and **Test model** to preview raw transcription without cleanup.
- Browser recording requires **HTTPS** or `localhost`—for plain-HTTP remote servers, use the desktop app.
