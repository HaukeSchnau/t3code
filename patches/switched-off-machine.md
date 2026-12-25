# Switched-off machine stays off

## Purpose

A pairing can run for a while: it exchanges a token with the host before it registers the route. The
person may switch the machine off in that window, for example while the app pairs with it in the
background. When the exchange returned, the pairing used to turn the machine back on, undoing the
switch-off.

## Behavior

- `registerPairingConnection` in `packages/client-runtime/src/connection/onboarding.ts` snapshots the
  saved environments before the exchange, then, once the pairing resolves to one, only turns it on if
  it was not already on. So pairing a machine that was off, or one never seen before, still switches
  it on, while a machine the person switches off mid-pairing stays off. This covers a pairing that
  names an expected environment and one that does not, such as the manual "Add the backend" confirm,
  alike.
- It builds on the saved-route-recovery guard (see
  [linked-environment-sign-in.md](linked-environment-sign-in.md)): a recovery pairing marked
  `savedRouteOnly` already left a switched-off machine alone; the was-on check now covers the rest.
- Out of scope: SSH provisioning (`registerSshConnection`) still enables the machine unconditionally
  after it provisions. A switch-off during provisioning is a narrower case, left for later.

## Coverage

The `switch-off-during-pairing` story in `packages/client-runtime/stories/Onboarding.story.ts` pairs a
machine, pairs it again with the expected environment while switching it off during the gated token
exchange, and checks it stays off; pairs it again while off from the start to check that still
switches it on; and repeats the switch-off for a pairing that names no environment.
