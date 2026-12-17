// oxlint-disable effecttsgo/node-builtin-import -- pasta netns lifecycle manages host network helpers.
/** Lazy Linux `pasta` netns spec for Task Worlds (127.<a.b.c>, 15m idle teardown; macOS uses agent-service). */
import * as NodeCrypto from "node:crypto";

export const TASK_WORLD_NETNS_IDLE_MS = 15 * 60 * 1000;

/**
 * Deterministic host-routable loopback address in `127.64.0.0/10` for a Task World slug,
 * avoiding `127.0.0.1` and legacy `agent-exec` `127.96+` allocations while remaining stable
 * across restarts on the same host.
 */
export function taskWorldLoopbackAddress(slug: string): string {
  const hash = NodeCrypto.createHash("sha256").update(`task-world:${slug}`).digest();
  const second = 64 + (hash[0]! % 32); // 127.64.x.x .. 127.95.x.x
  const third = hash[1]!;
  const fourth = 1 + (hash[2]! % 254); // 1..254
  return `127.${second}.${third}.${fourth}`;
}

export interface LazyPastaSpec {
  readonly slug: string;
  readonly address: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/**
 * Builds the `pasta` invocation for wrapping a Task World server command on Linux with an
 * isolated loopback/network namespace bound to `taskWorldLoopbackAddress(slug)`.
 * Returns undefined on non-Linux platforms (macOS uses native dynamic ports via `agent-service`).
 */
export function buildLazyPastaSpec(input: {
  readonly platform: NodeJS.Platform;
  readonly slug: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}): LazyPastaSpec | undefined {
  if (input.platform !== "linux") return undefined;
  const address = taskWorldLoopbackAddress(input.slug);
  return {
    slug: input.slug,
    address,
    command: "pasta",
    args: [
      "--config-net",
      "--quiet",
      "--tcp-ports",
      "auto",
      "--udp-ports",
      "auto",
      "--address",
      address,
      "--",
      input.command,
      ...input.args,
    ],
  };
}
