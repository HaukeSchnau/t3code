# Mobile notifications

The iPhone app can alert you when a thread needs you or an agent fails, and when a turn you started
finishes, and can follow ongoing work in a Live Activity. Your paired T3 Code server sends both directly through
Apple's push service. No account is involved, and the app does not need to stay connected.

## Set up

1. Pair the iPhone with your T3 Code server in **Settings → Environments**.
2. Give that server an Apple Push Notification service key from the Apple team that signs the app.
   With several servers, give each one the key, so each can reach the phone. Start the server
   with:

   ```text
   T3CODE_APNS_TEAM_ID=<10-character Apple team ID>
   T3CODE_APNS_KEY_ID=<key ID>
   T3CODE_APNS_PRIVATE_KEY_FILE=/absolute/path/to/AuthKey_<key-id>.p8
   ```

   You can pass the key itself in `T3CODE_APNS_PRIVATE_KEY` instead of the file, but not both.
   The key stays on the server.

   With several servers, pick one that stays on to set the app icon's number for all of them,
   and start it with `T3CODE_APP_ICON_BADGE=sum`. It needs a
   [link](./remote-access.md#link-another-environment) to each of the others. Start the others
   with `T3CODE_APP_ICON_BADGE=none`.

3. On the iPhone, open **Settings → Notifications** and turn on **Device Notifications**. Turn on
   **Live Activity Updates** to follow work from the Lock Screen and Dynamic Island.

If a switch will not stay on, the server could not accept the phone. Check its APNs settings.

## What to expect

You hear about a thread when it starts needing you: an approval, a question, a guest's message, or
something an agent asks you while it keeps working. Failures alert too, even while a question waits.
A finished turn alerts only when you started it with a message of your own. Turns that a wake, a
watcher, another agent or a scheduled task started end without an alert.

An agent's question alerts as soon as it asks. The notification says what to decide, the choices the
agent offered and why it matters, so you can answer from it without opening the thread. If the
question still waits when the turn ends, you get no separate "Done". If that question had already
ended when your answer arrives, for example because the agent withdrew it, the answer still goes
out, the agent is told which question it answers, and the phone tells you it went to an older
question. A thread has one notification. When more happens in it, that notification changes and says how much
more waits there. When you settle what it shows, the rest stays in **Needs you** and in the badge. Each thing alerts once, also
when the server restarts or you use several devices, and choosing **Skip** never brings
back the "Done".

If a question, a guest's message or an agent's ask still waits an hour after it started, you get one
reminder for it, also when the server was restarting at that moment. After 7 days it no longer
alerts. When an agent changes what a question or a page asks, that is a new question: it alerts and
reminds again, and its 7 days start over. A snoozed thread reminds an hour after its
snooze ends, or an hour after you wake it.

### Quiet hours

From 22:00 to 08:00 the phone gets no alerts at all, also not for an approval an agent is stopped
on. If something came up in the night and still waits at 08:00, one notification from that server says
what waits for you there. It names the five newest things, one line each, and counts the rest, older
questions too: "and 2 more". After a night that brought nothing new, no notification comes, and older
questions stay in **Needs you** and in the app icon's number. If the server or the phone's
connection is down at that moment, it comes as soon as both are back. Whatever was settled in the
night is not in it, and neither are turns that only finished. When everything waits in one thread, a
tap opens it. Otherwise a tap opens **Needs you** with all that waits, also what a filter hides from
the list. If you switch quiet hours off before they end, it comes then.

With several servers you get a notification from each one that has something for you, and its title
starts with the server's name. A server that sleeps at 08:00 sends its own once it is awake.

Switch quiet hours off in **Settings → Notifications**. They follow the
phone's clock, also when you travel: open the app once in the new time zone. A server that is offline then
keeps the old time zone until the app next connects to it. An app version without
the setting is quiet from 22:00 to 08:00 on the server's clock.

If the server stops being able to alert you, for example because it cannot read what its agents
did, it tells you once with an **Alerts are stuck** notification after about ten minutes, and again
if that lasts for hours. During quiet hours it waits until they end. Until it recovers, the app and the web sidebar show which machine's alerts
stopped and since when, while they are connected to that machine; they drop the warning when it
disconnects. Check its threads yourself meanwhile.

The app icon's badge shows how many threads need you, counting subagents' requests on their
threads. A server set to `sum` also counts the threads of the servers it links to, each thread
once, and remembers the threads of one that sleeps or is offline, so the number covers all of them.
A thread that moved counts once. If the server it left goes to sleep within half a minute of the
move, the badge can stay one too high after you answer that thread, until that server wakes.
Within about half a minute of a change on another server, the badge catches up. A server without
the setting counts only its own threads. With several servers and no `sum` server, each one sets
its own count, so the number switches between them. While the app is open, it counts the threads
that need you on every paired server itself, and it clears the badge when you remove your last
server.

Tap a notification to open its thread. Finished results stay in the Live Activity for up to 15
minutes. Alerts stay quiet while the app is open, but the Live Activity keeps updating. Viewing a
thread on another device does not silence the phone.

You can also add the **Agent Activity** widget to the Home Screen or Lock Screen. It shows the
same work as the Live Activity, refreshes when you open T3 Code, and marks unfinished work out of
date after 10 minutes. Both show how many threads need you, beyond the rows they have room for. The
widget keeps showing the number when no row is left. The watch's **Needs you** counts the same
threads as the badge.

A question has an **Answer** action, and finished or failed work has **Reply**. Both work from the
Lock Screen and from an Apple Watch without opening the app. To answer a question, name one of its
options or answer in your own words. A reply to finished or failed work becomes the agent's next
message. A reply never answers a question that came up after its notification. Approvals, questions with several parts and requests for a secret still open the app. If a reply doesn't arrive,
a **Reply not delivered** notification says why and offers **Retry** when it can help.

Questions and approvals are Time Sensitive, so they reach you during a Focus. To stop that, turn
off **Time Sensitive Notifications** for T3 Code in the iPhone's Settings app under
**Notifications**.

With several paired environments, every switched-on server with an APNs key alerts for its own
threads. A server that was asleep or offline when the phone registered gets the phone once it
connects. The Live Activity comes from the servers that set the badge, and the widget prefers
them. Their count covers every server a `sum` server links to; their rows show that server's own
work, so work on another server doesn't keep a Live Activity open.

A server that runs an older version of T3 Code sets its own count on every alert until you update
it.

Removing an environment or switching it off asks only that server to forget the phone; the others
keep alerting. If the server is offline at that moment, it may keep notifying the phone; add it
again once it is reachable, then remove it.

Notification permission is controlled in the iPhone's Settings app.

Android devices do not receive agent notifications from a paired server.
