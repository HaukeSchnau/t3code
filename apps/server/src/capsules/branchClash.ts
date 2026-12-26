/**
 * A legacy world's branches are its host mirror's, so worldfs's import refuses a capsule bringing
 * one the target holds at another commit. The offer carries what the source's `carries` answers,
 * and the target runs import's check (`clashes`) before the thread stops (patches/capsules.md).
 */
import { CapsuleCarriedRepo } from "@t3tools/contracts/capsules";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { registeredThreadKey } from "../world/ThreadWorldLauncher.ts";
import { worldfsRequest, worldfsSocketPath } from "../world/WorldfsClient.ts";

// worldfs gives up on both reads after 10 s itself; these bound a daemon that stops answering.
const CARRIES_TIMEOUT_MS = 60_000;
const CLASHES_TIMEOUT_MS = 10_000;

const decodeCarried = Schema.decodeUnknownEffect(
  Schema.Struct({ repos: Schema.Array(CapsuleCarriedRepo) }),
);
const BranchClash = Schema.Struct({
  repo: Schema.String,
  branch: Schema.String,
  thread: Schema.String,
  // A daemon from before hereBranch reports only a branch of the same name.
  hereBranch: Schema.optional(Schema.String),
  here: Schema.String,
});
type BranchClash = typeof BranchClash.Type;
const decodeClashes = Schema.decodeUnknownEffect(
  Schema.Struct({ clashes: Schema.Array(BranchClash) }),
);

/**
 * What the thread world's capsule would carry, or undefined when its daemon can't say, such as one
 * from before `carries`. Then the target's import is the only check, as before.
 */
export const carriedBranches = Effect.fn("Capsules.carriedBranches")(
  function* (root: string) {
    const thread = yield* registeredThreadKey(root);
    if (thread === undefined) return undefined;
    const answer = yield* worldfsRequest(
      worldfsSocketPath(yield* HostProcess.Environment),
      { method: "carries", thread },
      CARRIES_TIMEOUT_MS,
    );
    return (yield* decodeCarried(answer)).repos;
  },
  (effect, root) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logInfo("The offer goes without the thread's branches", { root, cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
);

const short = (commit: string) => commit.slice(0, 12);

const SHOWN_CLASHES = 3;

const described = (clash: BranchClash) => {
  const hereBranch = clash.hereBranch ?? clash.branch;
  const here = `${hereBranch} of ${clash.repo} at ${short(clash.here)}`;
  return hereBranch === clash.branch
    ? `${here}, and this thread's is at ${short(clash.thread)}`
    : `${here}, which git can't keep beside this thread's ${clash.branch} at ${short(clash.thread)}`;
};

const clashReason = (label: string, clashes: ReadonlyArray<BranchClash>) => {
  if (clashes.length === 0) return undefined;
  const rule =
    "A thread in a legacy world can't move while one of its branches differs there or can't exist there.";
  const shown = clashes.slice(0, SHOWN_CLASHES).map(described);
  const more = clashes.length - shown.length;
  const listed = more > 0 ? [...shown, `and ${more} more`] : shown;
  return `${label} has ${clashes.length === 1 ? "branch" : "branches"} ${listed.join("; ")}. ${rule}`;
};

/**
 * Why this host refuses a legacy world thread's branches, or undefined. A daemon from before
 * `clashes`, or one that doesn't answer, leaves the refusal to import.
 */
export const branchClashRefusal = Effect.fn("Capsules.branchClashRefusal")(function* (input: {
  readonly world: string;
  readonly carried: ReadonlyArray<CapsuleCarriedRepo>;
  readonly label: string;
}) {
  const answer = yield* worldfsRequest(
    worldfsSocketPath(yield* HostProcess.Environment),
    { method: "clashes", world: input.world, repos: input.carried },
    CLASHES_TIMEOUT_MS,
  ).pipe(Effect.result);
  if (answer._tag === "Failure") {
    return answer.failure.code === "unknown-repo"
      ? `${input.label} can't take the thread: ${answer.failure.message}`
      : undefined;
  }
  const decoded = yield* decodeClashes(answer.success).pipe(Effect.option);
  return decoded._tag === "Some" ? clashReason(input.label, decoded.value.clashes) : undefined;
});
