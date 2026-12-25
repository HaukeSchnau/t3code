# Idle energy

## Fork requirement

T3 must cost nothing while it sits in the background. macOS's power log ranked the desktop app the
MacBook's largest energy user over three days, mostly while nobody used it.

## macOS key watchers

Upstream's SnapShot modifier-pair shortcut (`apps/desktop/src/snapShot/MacModifierPairShortcutProcess.ts`)
polled `CGEventSourceFlagsState` from `osascript` every 50 ms for the app's whole lifetime: 15 ms/s
CPU and 168 wakeups/s on an M1. The fork's dictation key watcher (`patches/global-dictation.md`)
polled the same way. Both now run an `osascript` global `flagsChanged` monitor and sleep until a
modifier changes. The pair watcher keeps upstream's typing guard: it compares the key-down counter
with its value when the pair last left fully up. A late Left Shift callback can count the first
typed letter in that value, so the pair also does not fire while a non-modifier key is held. Each
watcher holds a pipe from T3 and exits when it closes instead of polling `getppid()`. The dictation
watcher uses stdin. The pair watcher uses fd 3, since upstream sends its script
(`modifierPair.jxa.js`) over stdin.

On macOS 27, a process with neither Input Monitoring nor Accessibility receives global
`flagsChanged` events, including the left/right device bits and Fn, even while another app holds
Secure Event Input. Global key-down monitors and `CGEventTap` key taps need a grant, so the watchers
stay on modifier events and read key state only while a press is underway.

## Looping animations

A running CSS animation makes Chromium produce a frame every vsync, `steps()` timing or not. Upstream
duty-cycled its status pulses (#3978) to avoid that, but one pulse dot in an unfocused Chrome window
on an M1 still cost the GPU process 18 ms/s and 81 wakeups/s. Upstream pauses its shimmer and
spinners only off screen or in a hidden tab, and never pauses the status pulses, so a visible T3
window behind another app keeps the GPU busy whenever an agent works.

`trackWindowAnimationState` (`apps/web/src/lib/visibleAnimation.ts`) sets `--window-animation-state`
on the root from `documentActivity`. The looping theme animations in `apps/web/src/index.css` read it
in their `animation` shorthand, and `observeVisibleAnimation` sets an on-screen element's
`--visible-animation-state` from the activity of the element's own window (a thread pop-out has its
own), so indicators freeze while that window is hidden or unfocused.

## Clients nobody uses

Tower suspends when idle, and an open T3 connection counted as use. The MacBook stays awake on AC, so
its T3 app stayed connected with nobody there. `GET /api/server/idle` (`t3 status idle --json`) now
carries `lastClientUseAt`, when a client last reported someone interacting with it, and fleet's
`hosts/tower/live-connections-busy.sh` ignores T3's connections 30 minutes after that. Focus doesn't
count, since a window keeps it on a computer nobody sits at. Typing in the terminal and working in a
thread pop-out count through `apps/web/src/lib/clientInteraction.ts`.

## Removal

Drop the SnapShot watcher part when upstream's modifier-pair shortcut stops polling, and the
animation part when upstream pauses looping animations in unfocused windows. Drop `lastClientUseAt`
when no host's sleep check reads it.
