// oxlint-disable effecttsgo/node-builtin-import -- reads /proc, which only the host has.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class WorldProcessesError extends Schema.TaggedError<WorldProcessesError>()(
  "WorldProcessesError",
  { message: Schema.String },
) {}

/** Processes of the user that hide where they work, and never work in a world. */
const HIDDEN_HELPERS = /^(passt|pasta|systemd|\(sd-pam\)|sshd|sshd-session|ssh-agent|gpg-agent)/;

/** How often a process that hides is looked at again, a second apart. */
const HIDDEN_LOOKS = 10;

const within = (root: string, path: string) => path === root || path.startsWith(`${root}/`);

/** Whether a command line names `root` or a path below it, not a sibling such as `<root>-2`. */
function commandNames(root: string, command: string): boolean {
  for (let at = command.indexOf(root); at !== -1; at = command.indexOf(root, at + 1)) {
    const next = command[at + root.length];
    if (next === undefined || !/[\w.-]/.test(next)) return true;
  }
  return false;
}

/** Undefined for a process that ended or, like a kernel thread, has no such file. */
const orGone = <A>(read: () => A): A | undefined => {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return undefined;
    throw error;
  }
};

/** Adds to `found` what works in `roots`, and returns the processes that hide it, by pid. */
function scan(
  roots: ReadonlyArray<string>,
  proc: string,
  pids: Iterable<string>,
  found: Set<string>,
): ReadonlyMap<string, string> {
  const uid = process.getuid?.();
  const hidden = new Map<string, string>();
  for (const pid of pids) {
    const dir = `${proc}/${pid}`;
    const read = (file: string) => orGone(() => NodeFS.readFileSync(`${dir}/${file}`, "utf8"));
    const owner = orGone(() => NodeFS.statSync(dir).uid);
    const command = read("cmdline")?.replaceAll("\0", " ").trim();
    const comm = read("comm")?.trim();
    if (owner === undefined || command === undefined || comm === undefined) continue;
    // Its arguments may hold a secret, and callers log what they get.
    const name = `${comm} (${pid})`;
    if (roots.some((root) => commandNames(root, command))) found.add(name);
    try {
      const links = [
        orGone(() => NodeFS.readlinkSync(`${dir}/cwd`)),
        orGone(() => NodeFS.readlinkSync(`${dir}/exe`)),
        ...(orGone(() => NodeFS.readdirSync(`${dir}/fd`)) ?? []).map((fd) =>
          orGone(() => NodeFS.readlinkSync(`${dir}/fd/${fd}`)),
        ),
      ];
      const maps = read("maps") ?? "";
      if (
        roots.some(
          (root) =>
            links.some((path) => path !== undefined && within(root, path)) ||
            maps.includes(` ${root}/`),
        )
      ) {
        found.add(name);
      }
    } catch {
      // Another user's links may be theirs to see. `world verify` finds what they could still write.
      if (uid !== undefined && owner !== uid) continue;
      // A zombie whose last thread ended holds nothing, however long nobody collects it.
      const status = read("status") ?? "";
      if (/^State:\s+[ZX]/m.test(status) && /^Threads:\s+[01]$/m.test(status)) continue;
      if (HIDDEN_HELPERS.test(comm)) continue;
      hidden.set(pid, comm);
    }
  }
  return hidden;
}

/**
 * The processes that work in any of `roots`, by directory, program, open file, mapping or command
 * line. Fails when the host can't tell, so a caller about to remove a world keeps it.
 */
export const processesIn = Effect.fn("worldProcesses.processesIn")(function* (
  roots: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  proc = "/proc",
) {
  if (platform !== "linux") {
    return yield* new WorldProcessesError({
      message: "only a Linux host can tell that nothing uses the world",
    });
  }
  const attempt = <A>(read: () => A) =>
    Effect.try({
      try: read,
      catch: (cause) =>
        new WorldProcessesError({
          message: `the host's processes can't be read: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
  const found = new Set<string>();
  const everyPid = () =>
    NodeFS.readdirSync(proc).filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid);
  // A process hides for the moment it ends or its sandbox starts, and a busy host often has one.
  // Only those are looked at again until none hides. Then every process is, since one that hid may
  // have started another in the world. Nothing works there only once such a full look found nothing.
  let hidden = yield* attempt(() => scan(roots, proc, everyPid(), found));
  for (let looks = 0; found.size === 0 && hidden.size > 0; looks++) {
    const [comm] = hidden.values();
    if (looks === HIDDEN_LOOKS) {
      return yield* new WorldProcessesError({ message: `${comm} hides where it works` });
    }
    yield* Effect.sleep("1 second");
    const pids = hidden.keys();
    hidden = yield* attempt(() => {
      const still = scan(roots, proc, pids, found);
      return still.size > 0 ? still : scan(roots, proc, everyPid(), found);
    });
  }
  return [...found];
});
