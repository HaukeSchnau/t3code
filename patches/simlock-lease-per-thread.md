# A Simlock lease belongs to the thread that opened it

## Requirement

A Simlock lease has one agent-device session, and every agent that drives the leased device uses
it. Upstream lets any thread open a listed lease: `DeviceService.open` attaches to a booted device
without asking who holds it, and `device_open` without a device id picks a booted device first.
On a pool host every booted device is some thread's lease, so a thread asking only for a platform
got another thread's device and drove it through that thread's session.

On 12.12.2026 an agent refused by the lease cap called `device_open` with only `platform:
"android"`. It got a QA sweep's emulator, installed its own APK over the sweep's app, and then
returned the device with `device_close` and `shutdown: true`, which ended the sweep's lease.
Simlock saw one lease and one gateway principal throughout, so it could not tell the two apart.

## Behavior

`DeviceOpenContext` carries the opening thread, and `SimlockDeviceHost` records it on each lease.
Booting or attaching a lease from another thread fails with a `DeviceHostUnavailableError` that
names the pool model to open instead. Opening the model leases a new device, so two threads that
open one model end on two devices with two sessions. A thread that holds no session on a lease
cannot close or return it.

Since nobody else may use a lease, its thread's close returns it even without `shutdown`
(`DeviceOperations.closeReturnsDevice`). Archiving a thread closes its devices that way, and
otherwise its leases would hold the pool's slots until their maximum age.

`device_open` without a device id picks the device this thread already has open, then a booted
device nobody has open, then one that is not booted, and another thread's device only when
nothing else matches. On a pool host it skips the second step: a booted lease without a session
is one whose thread is still opening it, so the pick leases a new device instead.

The pick applies to every host. On a local or SSH host, a thread that names only a platform now
boots another simulator rather than joining one another thread drives. On an Expo host it starts
another billed session rather than joining the running one, and fails at the session limit.

## Removal

Drop this when upstream ties a pool lease to the thread that opened it, or gives each thread its
own agent-device session on a lease so agent-device's own `DEVICE_IN_USE` guard applies.
