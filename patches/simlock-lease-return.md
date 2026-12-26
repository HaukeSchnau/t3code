# T3 returns every Simlock lease its session took

## Requirement

A lease that nobody returns keeps a pool device, its slot and about 5 GB on the worker until its
five minutes are over. Upstream ends a failed open, and a lease Simlock no longer knows, in ways
that leave one behind:

- When `open` fails after the grant, such as with "Device is already in use by session …",
  agent-device has no session to close. Its `close` fails, and the lease stays.
- An agent can run its bound `agent-device close` and go on with `open` or `snapshot`. The `close`
  ends T3's lease, and the next command takes another one in the same session. T3 noticed only
  that its own lease was gone and deleted the session's folder, which held the only record of the
  new one.

The second case blocked the pool on 25.12.2026. agent-device before 0.22 leaves the lease out of a
session that a `snapshot` starts, so the end of the lease did not end the session. Emulators get
the address of the one before them, and every later Android open on that worker was refused.

## Behavior

agent-device's connection record names the lease a session holds now, and loses it once `close`
ended that lease. `SimlockDeviceHost` therefore closes the session first, which also ends one that
names no lease, and then returns whatever lease the record still names over HTTP. It does so after
a failed open, on `device_close`, at the lease's maximum age, and when a renewal finds T3's lease
gone but the record names another. A failed open whose lease could not be returned says so. A lease
stays listed until T3 has tried to return it, so a close or a stopping host meanwhile finishes the
return. When Simlock refuses the return, T3 only logs it, and the lease ends at its TTL.

A renewal's 404 counts only when it stays one for 40 seconds: a gateway that just restarted knows no
lease until its workers reported in.

`DeviceService.open` returns the device too when it fails after the grant, such as when the catalog
can't be read again after a long boot. Without a session no `device_close` would find that lease, and
T3 would renew it up to its maximum age.

T3 does not adopt the lease an agent took this way. It is another device, wiped and often another
model, and the agent gets a clear failure on its next command.

## Removal

Drop this when upstream returns the recorded lease in these cases, or when agent-device's `open`
gives back a lease it took itself and its `close` keeps the lease for the next command.
