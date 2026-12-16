# Start a voice thread from the iPhone Action Button

Upstream mobile requires opening a draft and tapping the microphone. Assign **New Voice Thread**
as a Shortcut or Control to start recording in the last-used project. Choose a project in the
action to pin it. Press again to send once the draft receives the transcript or audio. If the
composer blocks sending, the press only stops recording.

The Expo plugin copies the App Intent into the app and widget targets and adds the Control to
the generated widget bundle. Personal-team builds keep the Shortcut without the extension.
During upstream syncs, check the Expo app delegate and widget templates, the native controls
event bridge, app startup, and the thread composer's focus and dictation send guards.

Remove this patch when upstream offers the same project selection and two-press recording
flow through iOS Shortcuts and Controls, including cold launches.
