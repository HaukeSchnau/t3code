# Linked environment sign-in

## Purpose

[OIDC sign-in](oidc-sign-in.md) lets a device sign in to one server without a code. The fleet links
every server to every other one, so a client connected to one server already learns the others
from its links. This patch signs the client in to those as well, so a new fleet host reaches the
MacBook and the iPhone without a tap.

## Behavior

- `packages/client-runtime/src/connection/peerFanOut.ts` asks every connected environment for its
  links (`peerLinks.list`; an environment without `access:read` adds nothing). It keeps live links to
  environments the client has not saved, skips the ones the platform tried in the last day, and
  keeps an address, from any environment's link, only when it offers sign-in and its sign-in origin
  answers as the linked environment. `runPeerFanOut` records each peer as tried, signs in through a
  platform hook and registers it with `ConnectionOnboarding.registerPairing` and the expected
  environment id. Recording before the sign-in covers the ones that fail, are dismissed or never
  come back. A cancelled sign-in, or a sheet that cannot open because the device has no browser,
  ends the run. A sign-in started while another sheet is up waits for it to close.
- Web (`apps/web/src/peerFanOut.ts`) signs in with `prompt=none` through top-level redirects, since
  a page cannot open a provider's page in the background. The queue lives in `sessionStorage`; each
  step returns to `/pair`, which pairs with the expected id and moves on, and the last step returns
  to where the fan-out started. A step pairs without upstream's "Add this backend?" confirmation,
  since the person started the fan-out by signing in. Tried peers are kept in `localStorage` for a
  day, so a browser the provider does not recognize silently does not bounce through it on every
  load; when that write fails, the fan-out does not start. The desktop renderer does not fan out.
- Mobile runs the fan-out whenever the connected environments change, with a silent ephemeral sheet
  per peer, and keeps tried peers in SecureStore for a day. **Add to this device** under a link in
  **Settings → Environments → (machine) → Linked environments** signs in to one linked environment
  interactively, at an address that answers as it.
- The desktop and the phone sign in again to saved environments that rejected their credential
  (`apps/web/src/desktopSignInRecovery.ts`, `installSignInRecovery` in
  `apps/mobile/src/features/connection/oidcSignIn.ts`). Whenever an environment's connection fails,
  `runSignInRecovery` picks the enabled ones blocked on authentication, resolves the sign-in of
  their direct routes the same way, and pairs each through a hidden `prompt=none` window with the
  expected environment id (a silent ephemeral sheet on the phone), which replaces the route's credential. Recovery signs in only at an
  origin the environment is saved at by the person (not a
  learned route), since the environment id a host reports is public. It pairs
  with `savedRouteOnly`, which the registry checks under the environment's lease: an environment
  removed, turned off or without that route by then stays as it is. After an attempt a host is left
  alone for an hour, in memory on the desktop and in SecureStore on the phone, so relaunching the
  app does not open the sheet again. A revoked session looks like an expired one to the client, so
  revoking a desktop or phone on the host does not keep it out while the provider recognizes it.
  iOS keeps the Keychain across a reinstall, so a reinstalled phone starts with the saved
  environments and their old, often expired, credentials; recovery is what brings them back.
  The desktop still does not fan out to linked environments it has never saved.
- A removed environment is added again while a connected one links to it. Turning it off keeps it
  saved, so the fan-out leaves it alone; that is the way to keep a linked environment off a device.

## Upstream touch points

- `packages/client-runtime/src/connection/index.ts` exports it. `EnvironmentRegistry.register`'s
  `savedRouteOnly` option and the matching `PairingConnectionInput` field exist for sign-in
  recovery.
- `apps/web/src/components/AppSidebarLayout.tsx` runs the fan-out and the desktop's sign-in
  recovery in the app shell, since workspace panes replace the chat route's outlet while a thread
  is open, and holds the fan-out during `/welcome`, which a step would leave.
  `PairingRouteSurface.tsx` continues it, and `apps/web/src/connection/onboarding.ts` has its
  command.
- `apps/mobile/src/App.tsx` installs the fan-out and sign-in recovery, `LinkedEnvironmentsSection.tsx` has the manual action, and
  `apps/mobile/src/connection/onboarding.ts` has the commands.

## Removal

Drop this with OIDC sign-in, or when upstream lets a client add the environments its environments
link to.

## Verification

`packages/client-runtime/src/connection/peerFanOut.test.ts` covers the set of peers offered (saved,
connected, expired and sign-in-less links left out, every linking environment's addresses tried,
an address that reaches another machine skipped), one registration per peer, and a tried peer
skipped on the next run. It also covers which rejected environments recovery signs in again: only enabled
ones blocked on authentication, at an address that offers sign-in and is still them, once.
