# Device host wake

Hauke's `tower` runs Android emulators and suspends when idle. An agent that called `device_list`
while it slept saw "Could not connect to this host over SSH" and gave up. The fleet now serves
tower's emulators through a Simlock pool, whose gateway lists only connected workers, so Android
leases went to other workers while tower slept.

SSH and Simlock device hosts may carry `wakeCommand` (`packages/contracts/src/device.ts`), an argv
the server runs through `wakeDeviceHost` (`apps/server/src/device/deviceHostWake.ts`):

- An SSH host runs it before it connects to a host it has no connection to (`ensureReady` in
  `SshDeviceHost.ts`), so listing or opening its devices wakes it. The reconnect loop never runs
  it, so a host that went to sleep stays asleep until someone asks for its devices.
- A Simlock host runs it before each lease request, with the lease's platform (`ios` or
  `android`) appended (`openLease` in `SimlockDeviceHost.ts`), so the fleet's script wakes only the
  workers that platform needs. Listing never wakes anything, because the Device panel lists often.
  A model that only a sleeping worker offers is missing from the list until that worker wakes.

The command exits once the host or its workers serve, or fails with the reason on stderr. Clients
and agents see the `summary` of the `WakeCommandError` (`wakeFailureReason`), while its message
keeps a bounded stderr tail for logs.

infra sets the field in `settings.json` (`legacy/lib/t3-settings.nix` in `schnau/fleet`); the
settings UI keeps it when a host is edited but has no control for it.

Remove this when upstream can wake a sleeping device host or pool worker before using it.
