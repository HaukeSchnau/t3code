import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DeviceHost from "./DeviceHost.ts";

const WAKE_STDERR_TAIL_CHARS = 4096;
const WAKE_STEP = "waking host";

/** `summary` is safe to show to clients; the stderr tail stays in the message for logs. */
export class WakeCommandError extends Schema.TaggedError<WakeCommandError>()("WakeCommandError", {
  summary: Schema.String,
  stderrTail: Schema.String,
}) {
  override get message(): string {
    return this.stderrTail ? `${this.summary} ${this.stderrTail}` : this.summary;
  }
}

const isWakeCommandError = Schema.is(WakeCommandError);

/** The client text for a failed wake, or undefined when the error is not one. */
export const wakeFailureReason = (error: DeviceHost.DeviceHostError) =>
  error.step === WAKE_STEP
    ? `Could not wake this host. ${
        isWakeCommandError(error.cause) ? error.cause.summary : "The wake command failed."
      }`
    : undefined;

const wakeFailed = (hostId: string, summary: string, detail = "") =>
  new DeviceHost.DeviceHostError({
    hostId,
    step: WAKE_STEP,
    cause: new WakeCommandError({ summary, stderrTail: detail }),
  });

/** Runs a device host's `wakeCommand`, which exits once the host can serve devices. */
export const wakeDeviceHost = Effect.fn("DeviceHost.wake")(
  function* (hostId: string, [command, ...args]: readonly [string, ...string[]]) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, { stdin: "ignore", stdout: "ignore", stderr: "pipe" }),
    );
    const [stderr, exitCode] = yield* Effect.all(
      [
        child.stderr.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (tail, chunk) => (tail + chunk).slice(-WAKE_STDERR_TAIL_CHARS),
          ),
        ),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0)
      return yield* wakeFailed(hostId, `The wake command exited with ${exitCode}.`, stderr.trim());
  },
  Effect.scoped,
  (effect, hostId) =>
    effect.pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(wakeFailed(hostId, "The wake command could not start.", String(cause))),
      }),
      Effect.timeoutOrElse({
        duration: "3 minutes",
        orElse: () =>
          Effect.fail(wakeFailed(hostId, "The wake command did not finish within 3 minutes.")),
      }),
    ),
);
