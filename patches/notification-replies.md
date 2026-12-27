# Notification replies

## Fork requirement

Answer an agent's question, or tell it what to do next, straight from an iPhone notification,
including one mirrored to an Apple Watch, without opening the app. Upstream notifications only
open the thread.

## Implementation

- `AgentReplyHandler.swift` posts `{ replyId, text, askId?, askText? }` to
  `POST /api/orchestration/threads/:threadId/reply` and reads `{ outcome, reason?, olderAsk? }`.
  `outcome` is `answered`, `sent`, `already_delivered` or `rejected`, and a rejection gives
  `approval_pending`, `question_needs_client` or `no_matching_option`. The server decides what the
  text means, in `apps/server/src/threadControl/ThreadControl.ts`. Every alert names itself in `askId` (`alert:<subject id>`, read by
  `alertReplyTarget`; the installed app sends the field back as it came), and an ask's alert also
  carries `askText` (patches/needs-you.md).
- **A reply answers what its notification was about, and nothing else.** From an ask's alert or
  reminder it goes to that ask, from a question's to that question, also one a side chat asks through
  its parent. From a Done, a failure or a guest's message it is the thread's next message. When the
  ask or question has ended, the text still goes out, as a message that quotes what it answers and is
  stamped as ended (`olderAsk`), and the phone posts "Sent as the answer to an older ask". A question
  lost with its run lives on as an ask, which then takes the reply. `askText` is the whole question:
  the reply answers the ask only while it still asks that. `olderAsk` is read from the status stamped
  on the sent message, so a retry reports it too.
- The command id derives from `replyId` and `askId`. The phone's `replyId` is its notification's
  identifier, which is the APNs collapse id and so the same for all of a thread's alerts: without
  `askId`, a second reply in a thread would read as a retry of the first and be dropped. For the
  same reason the JS tap router tells taps apart by when their notification arrived. The router reads a direct push's fields from expo's
  `trigger.payload`, because on iOS expo fills `data` from Expo's own push format only. The service looks up its v2 command receipt before
  anything else. An accepted receipt answers `already_delivered`, because on a retry the answered
  question is gone and planning again would turn the answer into a message.
- A reply that names no alert comes from the watch app's thread view, which shows the current
  question, or from a notification an older server sent. It is read against what the thread waits on:
  a pending approval rejects it, and a pending question with exactly one part takes the text as its
  answer through `runtime-request.respond`, matched against its options. A reply to a question's
  alert is matched the same way, against that question alone. A message goes out as
  `message.dispatch` with `queue_after_active`, which starts an idle thread or queues behind the
  running turn, also while a question or an approval waits. The shell only names the request, so the
  questions come from its `user_input_request` turn item.
- The reply, stop and glance routes are their own `threadControl` HTTP group. They take the
  connection's bearer token without the orchestration protocol header, which the native code
  doesn't send, and require the same `orchestration:operate` (writes) and `orchestration:read`
  scopes as the rest of orchestration.
- The server sends question, completion and failure alerts as regular APNs notifications with a
  category (`AGENT_INPUT`, `AGENT_DONE`) and a per-thread `thread-id`. A device with a Live
  Activity gets that update without its own alert. Live Activity alerts can't carry actions, and
  the phone should buzz once per transition. Approvals keep no category and open the app.
- Questions and approvals go out with `interruption-level: time-sensitive`, so a blocked agent
  breaks through Focus. The app carries the time-sensitive entitlement; personal-team builds drop
  it along with push.
- `apps/mobile/modules/t3-agent-notifications/ios` registers the categories at launch and handles
  the actions natively, so React never starts for a reply. It reads the saved connection catalog
  from the keychain and posts inside a background task. When that fails it posts a "Reply not
  delivered" notification, with Retry when retrying can help.
- iOS secure storage lives in the keychain service `t3code.background` with `AFTER_FIRST_UNLOCK`,
  so the handler can read connections while the phone is locked. Items from earlier builds move
  there on first read, because expo-secure-store can't change an existing item's protection class
  in place.

## Upstream maintenance

Keep the keychain service and catalog key in `mobile-secure-storage.ts`, `catalog-store.ts` and
`EnvironmentConnections.swift` in agreement, and the action ids in `AgentReplyHandler.swift` and
`notificationPayload.ts`. Drop this patch if upstream ships notification actions backed by a
server-side reply path. The [Apple Watch](apple-watch.md) app reuses the reply endpoint.
