import type { ThreadAskCase } from "./cases.ts";

export interface ThreadAskVerdict {
  readonly pass: boolean;
  readonly reason: string | null;
}

export interface ThreadAskResult {
  readonly waitsOnUser: boolean;
  readonly ask: string;
  readonly options?: ReadonlyArray<string> | undefined;
  readonly why?: string | undefined;
  readonly alreadyAsked?: boolean | undefined;
}

const WHY_MAX_LENGTH = 200;

/**
 * A waiting turn needs a usable ask: a decision line naming its subject, exactly the options the
 * case lists and never a bare yes or no, and a line of why written for the user. A control must raise nothing, also when an
 * open ask already covers what the turn waits on.
 */
export function gradeThreadAsk(
  testCase: Pick<ThreadAskCase, "waits" | "ask" | "options" | "openAsks">,
  result: ThreadAskResult,
): ThreadAskVerdict {
  const raises = result.waitsOnUser && result.alreadyAsked !== true;
  if (!testCase.waits) {
    if (!raises) return { pass: true, reason: null };
    return {
      pass: false,
      reason:
        testCase.openAsks !== undefined && testCase.openAsks.length > 0
          ? "raised an ask that an open ask already covers"
          : "marked a turn that does not wait as waiting",
    };
  }
  if (!raises) {
    return {
      pass: false,
      reason: result.waitsOnUser ? "took a new need for an open ask" : "missed that the turn waits",
    };
  }
  if (result.ask === "") return { pass: false, reason: "waits, but gave no ask" };
  if (result.ask.length > 120 || /\n/.test(result.ask)) {
    return { pass: false, reason: "ask is not one line under 120 characters" };
  }
  if (/^the agent\b/i.test(result.ask)) {
    return { pass: false, reason: "ask describes the agent instead of the user's step" };
  }
  if (testCase.ask !== undefined && !testCase.ask.test(result.ask)) {
    return { pass: false, reason: "ask does not name the subject" };
  }
  const bare = (result.options ?? []).find((option) => /^(?:yes|no|ok|okay)\W*$/i.test(option));
  if (bare !== undefined) return { pass: false, reason: `bare option "${bare}"` };
  if (testCase.options !== undefined) {
    const options = result.options ?? [];
    const missing = testCase.options.find(
      (pattern) => !options.some((option) => pattern.test(option)),
    );
    if (missing !== undefined) return { pass: false, reason: `options miss ${missing}` };
    // Every option must be one the message named: no yes or no, no "Neither", no "Pick for me".
    const invented = options.find(
      (option) => !testCase.options!.some((pattern) => pattern.test(option)),
    );
    if (invented !== undefined) return { pass: false, reason: `invented option "${invented}"` };
    // One option per choice: two choices merged into one button don't count as both.
    if (options.length !== testCase.options.length || !matchesOneToOne(options, testCase.options)) {
      return { pass: false, reason: "options don't match the choices one to one" };
    }
  }
  const why = result.why?.trim() ?? "";
  if (why === "") return { pass: false, reason: "gave no why" };
  if (why.length > WHY_MAX_LENGTH || /\n/.test(why)) {
    return { pass: false, reason: `why is not one line under ${WHY_MAX_LENGTH} characters` };
  }
  if (/\bthe agent\b(?! (?:server|host))/i.test(why)) {
    return { pass: false, reason: "why narrates the wait instead of what is at stake" };
  }
  return { pass: true, reason: null };
}

/** Whether each option can stand for a different choice (a perfect matching; a handful at most). */
function matchesOneToOne(options: ReadonlyArray<string>, patterns: ReadonlyArray<RegExp>): boolean {
  const assign = (index: number, taken: ReadonlySet<number>): boolean =>
    index === options.length ||
    patterns.some(
      (pattern, slot) =>
        !taken.has(slot) &&
        pattern.test(options[index]!) &&
        assign(index + 1, new Set([...taken, slot])),
    );
  return assign(0, new Set());
}

/**
 * A case fails when half or more of its samples fail. A sample that errored counts as failed, so
 * one passing sample cannot carry a case whose other samples never finished.
 */
export function casePasses(samples: ReadonlyArray<ThreadAskVerdict>): boolean {
  return samples.length > 0 && samples.filter((sample) => !sample.pass).length * 2 < samples.length;
}
