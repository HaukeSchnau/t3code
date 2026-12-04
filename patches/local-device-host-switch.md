# Local device host switch

Hauke's fleet takes every simulator and emulator from its Simlock pool, whose leases end on their
own and whose devices shut down when idle. Upstream always offers the T3 server's own machine as
"This machine" whenever it finds Xcode or the Android SDK, and devices booted there run until
someone stops them. The pool's workers, `tower` and `m1`, also run T3 servers, and one forgotten
emulator on tower ran for 20 hours and kept the machine from suspending. The SDK lookup also falls
back to standard paths and `adb` on `PATH`, so the environment can't hide it.

`localDeviceHostEnabled` (`packages/contracts/src/settings.ts`, default on) turns the local host
off. `DeviceService.make` then leaves it out of its host map, and `reconcile` removes it, stops its
helpers and adds it back at the front when the setting changes. With no local host, nothing lists
it, readies it or starts its hub or agent daemon. The web switch is on the "Local simulators" row
of Settings → Devices → Device sources. The fleet sets the key in `legacy/lib/t3-settings.nix`.

Remove this when upstream can turn off the local device host.
