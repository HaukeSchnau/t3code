#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone jj and tangled CLI.

import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const usage = `Usage: pnpm fork:backport <revision>

Backports a pull request that landed on redesign to main: duplicates its commit onto
main@origin, pushes it to backport/<number> with jj-push, and opens a pull request into main.
After resolving a conflicted backport, run it again with the backport's revision.`;

interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly head: string;
  readonly base: string;
}

// Gitea's squash merges wrapped the title at 80 columns, so its "(#<number>)" can sit on the second line.
function commitTitle(description: string): string {
  const [title = ""] = description.trim().split(/\n\s*\n/);
  return title.replace(/\s*\n\s*/g, " ");
}

export function pullRequestNumber(title: string): number | undefined {
  const match = /\((?:backport )?#(\d+)\)$/.exec(title);
  return match ? Number(match[1]) : undefined;
}

export function backportDescription(description: string): string {
  const [, ...body] = description.trim().split(/\n\s*\n/);
  const title = commitTitle(description).replace(/\s*\(#(\d+)\)$/, " (backport #$1)");
  return [title, ...body].join("\n\n");
}

function run(command: string, args: ReadonlyArray<string>) {
  const result = NodeChildProcess.spawnSync(command, [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw new Error(`Could not run ${command}.`, { cause: result.error });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed:\n${result.stderr.trim()}`);
  }
  return result;
}

// jj reports what it did on stderr.
const jj = (...args: ReadonlyArray<string>) => {
  const { stdout, stderr } = run("jj", ["--color=never", ...args]);
  return stdout + stderr;
};
const commits = (revset: string, template = "commit_id") =>
  jj("log", "--no-graph", "-r", revset, "-T", `${template} ++ "\\n"`).split("\n").filter(Boolean);
const isEmpty = (revset: string) => commits(revset).length === 0;
const description = (revision: string) =>
  jj("log", "--no-graph", "-r", revision, "-T", "description");

const pr = (...args: ReadonlyArray<string>) => run("tangled", ["pr", ...args]).stdout;

function openBackport(number: number): PullRequest | undefined {
  const open = JSON.parse(
    pr("list", "--state", "open", "--json", "number,title,url,head,base"),
  ) as ReadonlyArray<PullRequest>;
  return open.find((pull) => pull.base === "main" && pullRequestNumber(pull.title) === number);
}

function main(args: ReadonlyArray<string>): number {
  const revision = args.find((arg) => arg !== "--");
  if (revision === undefined || revision === "-h" || revision === "--help") {
    console.log(usage);
    return revision === undefined ? 64 : 0;
  }

  jj("git", "fetch", "--remote", "origin");
  const [source, extra] = commits(revision);
  if (source === undefined || extra !== undefined) {
    console.error(`${revision} is not one revision.`);
    return 1;
  }
  if (!isEmpty(`${source} & ::main@origin`)) {
    console.log(`main@origin already has ${revision}.`);
    return 0;
  }
  if (!isEmpty(`${source} & merges()`)) {
    console.error(
      `${revision} is a merge commit, and its duplicate would carry none of its changes. Pass the commit a pull request squashed into redesign, or backport this one's commits by hand.`,
    );
    return 1;
  }

  const landed = !isEmpty(`${source} & ::redesign@origin`);
  const resuming = !landed && isEmpty(`(::${source} & ::redesign@origin) ~ ::main@origin`);
  if (!landed && !resuming) {
    console.error(
      `${revision} is not on redesign@origin. Merge its pull request first, then pass the commit it landed as.`,
    );
    return 1;
  }
  const landedTitle = commitTitle(description(source));
  const number = pullRequestNumber(landedTitle);
  if (number === undefined) {
    console.error(
      `"${landedTitle}" names no pull request, such as (#324), so it didn't land through one.`,
    );
    return 1;
  }

  const existing = openBackport(number);
  if (landed && existing !== undefined) {
    console.log(`#${number} already has a backport: ${existing.url}`);
    return 0;
  }

  let change = commits(source, "change_id")[0] ?? source;
  if (landed) {
    const output = jj("duplicate", source, "--onto", "main@origin");
    const duplicated = /^Duplicated \S+ as (\S+) /m.exec(output)?.[1];
    if (duplicated === undefined) throw new Error(`Unexpected jj duplicate output:\n${output}`);
    change = duplicated;
    jj("describe", change, "-m", backportDescription(description(change)));
  }

  if (commits(change, "empty")[0] === "true") {
    jj("abandon", change);
    console.log(`main@origin already has the changes of #${number}.`);
    return 0;
  }
  if (commits(change, "conflict")[0] === "true") {
    console.error(
      [
        `The backport ${change} conflicts with main@origin.`,
        `Resolve it (jj new ${change}, fix, jj squash), then run: pnpm fork:backport ${change}`,
        `If the commit only fits the redesigned UI, jj abandon ${change} and list it under`,
        `"Redesign-only work" in patches/redesign-integration.md.`,
      ].join("\n"),
    );
    return 1;
  }

  const bookmark = existing?.head ?? `backport/${number}`;
  NodeChildProcess.execFileSync("jj-push", [bookmark, change], { stdio: "inherit" });
  if (existing !== undefined) {
    console.log(`Updated ${existing.url}`);
    return 0;
  }

  const { body } = JSON.parse(pr("view", String(number), "--json", "body")) as {
    readonly body: string;
  };
  const title = commitTitle(description(change));
  const text = [`Backport of #${number} to \`main\`.`, body.trim()].filter(Boolean).join("\n\n");
  const opened = pr(
    "create",
    "--base",
    "main",
    "--head",
    bookmark,
    "--title",
    title,
    "--body",
    text,
  );
  console.log(`Opened ${opened.trim()}`);
  return 0;
}

function isMainModule(): boolean {
  return (
    process.argv[1] !== undefined &&
    NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
  );
}

if (isMainModule()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
