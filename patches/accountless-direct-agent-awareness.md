# Accountless direct agent awareness

## Fork requirement

This single-user fork must not require a T3 Connect or Clerk account. Web, desktop, and mobile
clients connect only to explicitly paired T3 Code environments. Environment pairing remains the
authorization boundary and is intentionally not removed.

## Implementation

- Web keeps upstream's T3 Connect code in the tree and switched off. Fork builds set no Clerk or
  relay config, so `hasCloudPublicConfig()` is false: `main.tsx` never loads a Clerk shell, Settings
  and the welcome wizard show no T3 Connect sign-in or cloud environments, `/connect` redirects
  home, and the managed relay client gets the disabled `relay.invalid` URL.
- `routes/__root.tsx` lazy-loads `ConnectOnboardingDialog` only when `hasCloudPublicConfig()` is
  true. Upstream imports it statically, which puts `@clerk/react` in the startup graph of every
  build. Fork builds never use it, and the lazy import removes 154 KB (41 KB gzip) of startup
  JavaScript. Clerk code still loads, without effect, when Settings, `/welcome`, or `/connect`
  opens. Drop the gate once upstream lazy-loads the dialog.
- Desktop keeps upstream's Clerk bridge. It holds Electron's single-instance lock and routes
  deeplinks from a second launch, and it stays inert without a publishable key: the renderer never
  mounts Clerk. Passkeys stay off; see `desktop-distribution.md`.
- Pairing links in Connections settings always open the backend's own `/pair` page. The fork ships
  no hosted web app, and an `app.t3.codes` link would load upstream's client against this server.
- Mobile keeps upstream's T3 Connect code in the tree and switched off. Fork builds set no Clerk or
  relay config, so `hasCloudPublicConfig` is false: `CloudAuthProvider` mounts no `ClerkProvider`,
  Settings shows no account row, and the managed relay client gets the disabled `relay.invalid` URL.
- Fork builds must never set a Clerk or relay variable that `resolvePublicConfig` in
  `scripts/lib/public-config.ts` accepts: `T3CODE_CLERK_PUBLISHABLE_KEY`,
  `VITE_CLERK_PUBLISHABLE_KEY`, `EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY`, `T3CODE_CLERK_JWT_TEMPLATE`,
  `VITE_CLERK_JWT_TEMPLATE`, `EXPO_PUBLIC_CLERK_JWT_TEMPLATE`, `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`,
  `VITE_CLERK_CLI_OAUTH_CLIENT_ID`, `T3CODE_RELAY_URL`, or `VITE_T3CODE_RELAY_URL`. It reads them
  from the process environment and from the repository's root `.env` and `.env.local`. Together
  they turn account sign-in on in web, desktop and mobile. `scripts/mobile-update.ts` and
  `scripts/mobile-testflight.ts` refuse to ship when the public Expo config sets
  `extra.clerk.publishableKey`, `extra.clerk.jwtTemplate`, or `extra.relay.url`, so a stray
  variable on a runner cannot reach the phone.
- Mobile `app.config.ts` still omits the `@clerk/expo` config plugin, Sign in with Apple, and the
  Clerk associated domains. The fork's bundle identifiers and team cannot sign those entitlements.
  The package stays installed and autolinked, so importing its JavaScript is safe without the plugin.
- Upstream's mobile `CloudAuthProvider` attaches `cloudAccountService` and mounts Clerk with a key
  and relay URL even without the JWT template. The fork derives its module-level `publishableKey`
  from `hasCloudPublicConfig`, so partial config never loads Clerk. This is the only change to
  upstream's mobile cloud files.
- Drop legacy relay-managed mobile connections during migration; users pair those environments
  directly instead.
- Register an iOS device and its Live Activity update token over the authenticated environment RPC.
  The device registers the same way with every saved direct environment that is switched on, and
  sends each its Live Activity token, so each server alerts for its own threads; each server's
  `T3CODE_APP_ICON_BADGE` decides whether it sets the app icon count and drives the Live Activity
  ([needs you](needs-you.md)). Removing a saved
  environment or switching it off first asks it to forget the device, so it stops pushing to the
  phone. That request is
  best effort and bounded to five seconds, so an unreachable server cannot block removal.
- Mobile's Notifications settings always use this direct path and never ask for T3 Connect. The
  relay token hooks that upstream's `cloudAccountService.ts` calls in `remoteRegistration.ts` are
  no-ops.
- Persist device registrations in the paired server's secret store and publish that server's local
  aggregate directly to APNs (`agentAwareness/LocalAgentAwareness.ts`, `ApnsProvider.ts`). Rows
  come from one server's own threads. Only the count crosses servers: a server set to `sum` reads
  each linked environment's own thread ids that need the user over its link
  (`agentAwareness/LinkedNeedsYou.ts`) and counts each thread once with its own. The servers that
  set the count drive the card and the app icon's count while the app is closed, and the widget
  reads its snapshot from one of them first. While open, the app counts the threads in its own
  lists.
- `agentAwareness/LocalAgentAwarenessPublisher.ts` feeds that aggregate from orchestration v2 thread
  events. It reuses the helpers in upstream's `relay/AgentAwarenessRelay.ts`. A row changes as soon
  as the thread does, and a finished row appears only for work that finished after the server
  started. Rows never alert: the phone's alerts come from `NeedsYouNotifications.ts`, decided per
  subject and delivered per device through a ledger (see [needs you](needs-you.md)), so the
  relay's five-second completion confirmation is not needed here.
- `ws.ts` serves the four `agentAwareness.*` RPCs that mobile calls: register device, unregister
  device, register Live Activity, and get snapshot. Upstream's v2 server has none of them.
  `auth/RpcAuthorization.ts` gives the three writes the operate scope and the snapshot the read
  scope.
- Alerts go out as regular notifications so they can carry Reply actions; see
  [notification replies](notification-replies.md). A device without a push token gets no alerts;
  the Live Activity only displays.

## APNs server configuration

Configure every server that should alert the iPhone with:

```text
T3CODE_APNS_TEAM_ID=<10-character Apple team ID>
T3CODE_APNS_KEY_ID=<APNs provider key ID>
T3CODE_APNS_PRIVATE_KEY_FILE=/absolute/path/to/AuthKey_<key-id>.p8
```

`T3CODE_APNS_PRIVATE_KEY` may be used instead of the file setting, but never configure both. The
private key is server-only and must not be committed or embedded in a mobile build. Development and
locally signed Release apps register sandbox tokens; distribution builds register production tokens.

`T3CODE_APP_ICON_BADGE` sets the count a server's pushes carry: `sum` on one server that stays on,
`none` on the others, unset counts the server's own threads. A `none` server also leaves the Live
Activity to the others. Release hosts set it through the `appIconBadge` project parameter.

## Upstream maintenance

Prefer upstream direct-pairing and direct-push implementations if they become available.

The server deltas live in upstream-owned files: the RPC definitions in
`packages/contracts/src/rpc.ts`, their handlers in `ws.ts`, their scopes in
`auth/RpcAuthorization.ts`, their trace aggregate in `observability/RpcInstrumentation.ts`, and
the publisher layers in `server.ts`. `relay/AgentAwarenessRelay.ts` only gains an `export` on
`shouldPublishAgentAwarenessEvent`; the local publisher reuses that event filter and
`projectThreadAwarenessV2`, so relay fixes such as removing settled threads from the Live
Activity apply to both.

Take upstream's web cloud files as they are during syncs. The web deltas left here are the `/pair`
link (`resolveAdvertisedEndpointPairingUrl` in `settings/ConnectionsSettings.logic.ts` and the
per-link fallback in `settings/AuthorizedClientsSettings.tsx`) and the lazy
`ConnectOnboardingDialog` in `routes/__root.tsx`.

Take upstream's mobile cloud files as they are during syncs, keeping the `CloudAuthProvider` gate.
The other mobile deltas live in upstream-owned files, so check each one survives a merge:

- `features/connection/useConnectionController.ts`: `removeEnvironment` asks the environment to
  forget the device before removing it. The rest of the file is upstream's, so this is the easiest
  delta to lose.
- `features/agent-awareness/remoteRegistration.ts` and `registrationPayload.ts`: rewritten to
  register over the environment RPC instead of the relay. `remoteRegistration.ts` also keeps the
  relay token hooks as no-ops. Where upstream ended local Live Activities on T3 Connect sign-out,
  `AccountlessAgentAwarenessProvider` ends them once no paired environment remains, since no server
  can update or end them after that. Remounts and environment list changes only release the
  transport (`releaseAgentAwarenessEnvironmentTransport`), as upstream's relay token release does.
  Keep upstream's Android notification-permission handling and typed errors in these files, and
  feed upstream's home-screen widget from the environment snapshot
  (see `mobile-agent-activity-widget.md`).
- `features/agent-awareness/liveActivityPreferences.ts`: toggling Live Activities updates the
  registration without linking environments to T3 Connect. Upstream's `canConfigureEnvironment`
  gate (#9786) and per-environment link results only serve the T3 Connect link it replaces, so
  the fork keeps only the registration update, plus upstream's `saveLocalPreference` step (#38913)
  that restores the registration when the phone cannot save the setting.
- `features/settings/SettingsNotificationsRouteScreen.tsx`: the direct APNs path. Upstream's
  `canLinkEnvironmentToConnect` managed-policy gate (#27197) and its sign-in and relay-link flows
  only guard T3 Connect, so the screen keeps the fork's flow. Upstream's translations and its
  notifications-ready check (#26557), which needs a push token as well as a registration, still
  apply. So does its "Only when a thread needs you" switch (#53147): the direct registration sends
  it as `notifyOnCompletion`, which `LocalAgentAwareness.ts` honours. Its failure notice names a
  paired server instead of T3 Connect.
- `features/settings/SettingsRouteScreen.tsx`: the Notifications row in `LocalSettingsRouteScreen`'s
  connections list.
- `connection/migration.ts`: drops legacy relay-managed connections.
- `App.tsx`: mounts the fork-only `AccountlessAgentAwarenessProvider` inside `CloudAuthProvider`.
- `app.config.ts`: the signing removals above.
