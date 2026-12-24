// oxlint-disable effecttsgo/node-builtin-import -- reads /proc, which only the host has.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { runWorkspaceCommandOrFail } from "../workspace/WorkspaceCommand.ts";

export class WorldProcessesError extends Schema.TaggedError<WorldProcessesError>()(
  "WorldProcessesError",
  { message: Schema.String },
) {}

const within = (root: string, path: string) => path === root || path.startsWith(`${root}/`);

/** Whether a command line names `root` or a path below it, not a sibling such as `<root>-2`. */
function commandNames(root: string, command: string): boolean {
  for (let at = command.indexOf(root); at !== -1; at = command.indexOf(root, at + 1)) {
    const next = command[at + root.length];
    if (next === undefined || !/[\w.-]/.test(next)) return true;
  }
  return false;
}

const readLink = (path: string) => {
  try {
    return NodeFS.readlinkSync(path);
  } catch {
    return "";
  }
};

/** This user's processes that work in `root`, by directory, open file or command line. */
function linuxProcesses(root: string, proc: string): ReadonlyArray<string> {
  const uid = process.getuid?.();
  const found: Array<string> = [];
  for (const pid of NodeFS.readdirSync(proc)) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    const dir = `${proc}/${pid}`;
    try {
      if (uid !== undefined && NodeFS.statSync(dir).uid !== uid) continue;
      const command = NodeFS.readFileSync(`${dir}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      // A process that hides its links, such as ssh-agent, still shows its command line.
      const openFiles = (() => {
        try {
          return NodeFS.readdirSync(`${dir}/fd`).map((fd) => readLink(`${dir}/fd/${fd}`));
        } catch {
          return [];
        }
      })();
      if (
        commandNames(root, command) ||
        [readLink(`${dir}/cwd`), readLink(`${dir}/exe`), ...openFiles].some((path) =>
          within(root, path),
        )
      ) {
        found.push(command.slice(0, 80));
      }
    } catch {
      // It ended while it was read.
    }
  }
  return found;
}

/** Fails when the host can't tell, so a caller about to remove the world keeps it. */
export const processesIn = Effect.fn("worldProcesses.processesIn")(function* (
  root: string,
  platform: NodeJS.Platform,
  proc = "/proc",
) {
  if (platform === "linux") {
    return yield* Effect.try({
      try: () => linuxProcesses(root, proc),
      catch: (cause) =>
        new WorldProcessesError({ message: `Could not read the host's processes: ${cause}` }),
    });
  }
  const output = yield* runWorkspaceCommandOrFail({
    operation: "worldProcesses.lsof",
    command: "lsof",
    args: ["-nP", "-u", String(process.getuid?.() ?? ""), "-Fpcn"],
    timeout: "30 seconds",
  }).pipe(
    Effect.mapError(
      (error) =>
        new WorldProcessesError({
          message: `Could not read the host's processes: ${error.message}`,
        }),
    ),
  );
  const found = new Set<string>();
  let pid = "";
  let command = "";
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1);
    else if (line.startsWith("c")) command = line.slice(1);
    else if (line.startsWith("n") && within(root, line.slice(1)) && Number(pid) !== process.pid) {
      found.add(command);
    }
  }
  return [...found];
});
