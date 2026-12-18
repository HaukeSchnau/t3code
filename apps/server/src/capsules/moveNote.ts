import type { OrchestrationV2Run, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { CapsuleResidue, KeptBranch } from "../world/ThreadWorldLauncher.ts";

const MAX_ENTRIES = 10;

/** What ran, as the agent reads it: the command, where it ran and its ports. */
export function residueLabel(entry: CapsuleResidue): string {
  if (entry.kind === "service") {
    const where = entry.url ? ` (was ${entry.url})` : entry.port ? ` (port ${entry.port})` : "";
    return `service \`${entry.name}\`${where}`;
  }
  const ports = entry.ports && entry.ports.length > 0 ? ` (port ${entry.ports.join(", ")})` : "";
  const cwd = entry.cwd ? ` in ${entry.cwd}` : "";
  return `\`${entry.command}\`${cwd}${ports}`;
}

/**
 * What the agent reads first on the new host (patches/capsules.md): where it runs now, that its
 * files came along, and what was stopped and stayed behind.
 */
export function moveNoteText(input: {
  readonly from: string;
  readonly to: string;
  readonly at: DateTime.Utc;
  readonly reason: string | undefined;
  readonly residue: ReadonlyArray<CapsuleResidue>;
  readonly closedTerminals: number;
  readonly kept: ReadonlyArray<KeptBranch>;
}): string {
  const time = DateTime.formatIso(input.at).slice(11, 16);
  const lines = [
    `Note: this thread moved from ${input.from} to ${input.to} at ${time} UTC${input.reason ? ` (${input.reason})` : ""}. Your files, commits, jj changes and home changes are at the same paths. node_modules and build output stayed behind, so install again before you build. \`jj undo\` stops at the move. Don't \`jj op restore\` an operation from before it: jj would set the branches ${input.to}'s threads share to how they were on ${input.from}.`,
  ];
  const stopped = input.residue.slice(0, MAX_ENTRIES).map((entry) => `- ${residueLabel(entry)}`);
  if (input.residue.length > MAX_ENTRIES) {
    stopped.push(`- and ${input.residue.length - MAX_ENTRIES} more`);
  }
  if (input.closedTerminals > 0) {
    stopped.push("- the thread's terminals, one of them with a command still running");
  }
  if (stopped.length > 0) {
    lines.push(
      `These were stopped and did not move; start again what you still need:\n${stopped.join("\n")}`,
    );
  }
  if (input.kept.length > 0) {
    // All of them: any could be the thread's own work, and only this note says where it went.
    const kept = input.kept.map(
      (branch) =>
        `- \`${branch.name}\` in ${branch.repo}: yours is ${branch.commit.slice(0, 12)} at ${branch.ref}, ${input.to}'s is ${branch.here.slice(0, 12)}`,
    );
    lines.push(
      `Other threads on ${input.to} already use these branches at other commits, so they stay at ${input.to}'s commits and so do your jj bookmarks of the same name. Your commits stay at the refs below and in \`jj log\`. To go on with one, give it a new name instead of moving the shared branch:\n${kept.join("\n")}`,
    );
  }
  lines.push(
    `Anything you changed outside your files and home (Docker, system services, other hosts) is still on ${input.from} or wherever you changed it.`,
  );
  return lines.join("\n\n");
}

/** The move note for this run: only the first run that starts after the thread arrived reads it. */
export function pendingMoveNote(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  run: Pick<OrchestrationV2Run, "id">,
): string {
  const move = projection.thread.move;
  if (move?.state !== "arrived" || move.note === undefined) return "";
  const arrivedMs = Date.parse(move.at);
  const told = projection.runs.some(
    (other) =>
      other.id !== run.id &&
      other.startedAt !== null &&
      DateTime.toEpochMillis(other.startedAt) > arrivedMs,
  );
  return told ? "" : move.note;
}
