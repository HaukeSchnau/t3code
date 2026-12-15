# A busy Simlock pool says so

## Requirement

Agents lease simulators and emulators from the fleet's Simlock pool through `device_open`. When
the pool had no free device, agents read a network fault and went looking for one:

- A request beyond the pool's devices waits in Simlock's queue for up to 330 s. agent-device
  0.22.0, as 0.21.43 before it, gives its lease allocate the same 330 s (a 300 s allocation budget
  plus a 30 s margin) and starts it first, so it always gives up
  before Simlock answers, with "Daemon request timed out … Verify the remote daemon URL". Simlock's
  own "timed out waiting for a device" never arrives.
- m1 drains itself on the gateway while its builder slots are full, such as during a store build
  or with two simulators running. Simlock then refuses at once, and agent-device relays it as
  `INVALID_ARGS` "refused by simlock: No worker in the fleet can currently serve this request",
  with the hint "Fix the command arguments".

## Behavior

`SimlockDeviceHost` reads `GET /v1/status` every 10 s while agent-device's `open` runs. The gateway
lists only the token's own waiting requests, but names each by a lease id agent-device makes only
when it sends the request. So T3 claims a request as an open's only when it is the one request
for that device and the open is T3's one open of it, and then follows it by Simlock's request id.
A read during which any open started or settled claims nothing, since the request it lists may
be that open's. Two cases still pass for T3's one match: another client holding the same token,
and an open that settled just before the read while Simlock still lists its request.

The open fails with a `DeviceHostUnavailableError` that says the pool is busy when Simlock's own
queue times out, when Simlock refuses because no worker can serve the device, or when
agent-device's transport times out while T3's claimed request was queued. It says how long the
open waited, its last queue position, and why each worker could not serve it: full (by Simlock's
capacity reason), drained, offline, starting or without a free enrolled device. A refusal names
only the workers that can create the model, or for an enrolled device, the workers that hold it.
Any other timeout stays a boot failure, which notes when Simlock's queue held requests for the
same device that T3 could not tell apart.

The queue position reaches the agent only in that final result. MCP progress notifications could
carry it while the call runs, but they reach the client's UI, not the agent.

## Removal

Drop the status matching and the timeout rule when agent-device waits longer than Simlock's queue
and relays Simlock's errors as they are. Keep the no-worker wording until agent-device stops
calling the refusal an argument error.
