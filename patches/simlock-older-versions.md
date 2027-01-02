# An older OS version from a Simlock pool

## Requirement

An app must be tried on the oldest OS versions it supports. Simlock can lend a model with any
version its worker has (`--os`), but T3 listed each model once, with its newest version, and passed
`--os` only for enrolled phones. So nobody could open an older one through `device_open`.

## Behavior

`SimlockDeviceHost` lists one more entry per version that no other entry runs: `simlock:<platform>-<version>:<model>`,
on the first phone model that has it. A pool offers about a hundred models, so an entry per model and
version would multiply the list agents read. The plain id still means the newest version, and `@`
still marks an enrolled phone.

The versions come from the workers' catalogs in `GET /v1/status`, not from `GET /v1/catalog`: the
gateway's merged catalog leaves out disconnected workers, while the status keeps what each last
reported. In the fleet only tower has the old Android versions, and it sleeps when idle. A
disconnected worker counts only when the host has a `wakeCommand`, which wakes it before the lease,
and until the gateway forgets it: a day after it left, or when the gateway restarts.

Opening such an entry passes `--os <version>` without `--physical`.

## Removal

Drop this when upstream's Simlock host lets a device be opened with an OS version.
