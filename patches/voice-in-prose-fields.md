# Voice input in every prose field

## Fork requirement

Hauke gives most input by voice. Any field that takes prose (an answer, a reply, a comment, a
prompt, a commit message) offers dictation on every client. Upstream has it in the composer and a
few comment editors; on mobile a question from an agent could only be typed.

Secrets, codes, URLs, names, search, script editors, settings instructions and guest pages stay
typed.

## Behavior to keep in a sync

- Each client has one field that owns the wiring: `DictationField` (`apps/mobile`),
  `DictationInput` (`apps/mobile-nitro`), `useDictatedField` with `DictatedTextarea` (`apps/web`).
  When upstream adds a prose field, give it that field instead of new wiring.
- A recording belongs to one draft (`ownerKey`), not to a screen. A draft held by a screen discards
  its recording when the screen goes; a stored draft still receives it.
- Spoken words are never dropped or sent unseen. If a question closes while its answer is dictated,
  the transcript goes to the thread's draft, as typed answers do. In triage, `needsYouDraftTakes`
  also keeps it out of a draft started for a newer ask.
- Submit during a recording stops it, waits for the transcript and then runs the field's own
  submit. Options are locked meanwhile, because a transcript replaces them. A multi-select question
  with ticked options holds Submit, so the cleared ticks are seen first.
- On web, Esc during a recording only discards the recording, also in a dialog over another one.
- The mobile question answer is a multiline input that owns its native text (`NativeOwnedTextInput`).
  iOS does not scroll a focused multiline input into view, so `PendingUserInputCard` does.

## Removal

Drop a client's part when upstream's own fields meet the behavior above there.
