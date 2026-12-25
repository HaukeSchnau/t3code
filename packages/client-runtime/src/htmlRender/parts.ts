import {
  AskReplyContextRecord,
  HtmlRenderContextRecord,
  threadAskLine,
  type OrchestrationMessageContext,
  type ThreadAsk,
  type ThreadObjection,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  DECIDE_CHOICE_ID,
  pullRequestOfPart,
  type HtmlRenderAskPart,
  type HtmlRenderChangePart,
  type HtmlRenderDecisionPart,
  type HtmlRenderPartsState,
  type HtmlRenderPlacedParts,
  type HtmlRenderStatusPart,
} from "@t3tools/shared/htmlRenderParts";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";

import {
  askAnswerText,
  askChoices,
  askDraft,
  type AskDraft,
  type AskDrafts,
} from "../state/askAnswers.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import { isThreadRunWorking, threadNeedsYou } from "../state/threadInbox.ts";
import { resolveThreadListStatus } from "../state/threadStatus.ts";

const isAskReply = Schema.is(AskReplyContextRecord);
const isPageRecord = Schema.is(HtmlRenderContextRecord);

export interface PagePartsInput {
  readonly placed: HtmlRenderPlacedParts;
  readonly thread: EnvironmentThreadShell;
  /** The thread's asks from its detail, which thread lists shorten. Undefined until it loaded. */
  readonly asks: ReadonlyArray<ThreadAsk> | undefined;
  readonly objections: ReadonlyArray<ThreadObjection> | undefined;
  /** What this device still has to deliver to the thread. */
  readonly outgoing: ReadonlyArray<OrchestrationMessageContext | undefined>;
  readonly drafts: AskDrafts;
  /** Whether the state is current. Without a connection each part says that it is not. */
  readonly connected: boolean;
  /** The time, and the day unless it is today. */
  readonly time: (iso: string) => string;
  readonly resolve: M;
}

/** The answer that leaves an ask to its agent, as the user's words. */
export const decideText = (resolve: M) =>
  resolve(msg({ context: "the user's answer: the agent decides" })`You decide`);

/** What each part of a page shows now, in the user's language. */
export function pagePartsState(input: PagePartsInput): HtmlRenderPartsState {
  const { placed } = input;
  const shows = (askId: string) =>
    placed.asks.includes(askId) || placed.picks.some((pick) => pick.startsWith(`${askId}:`));
  return {
    status: statusPart(input),
    asks: Object.fromEntries(
      (input.asks ?? []).flatMap((ask) => (shows(ask.id) ? [[ask.id, askPart(input, ask)]] : [])),
    ),
    changes: Object.fromEntries(
      placed.changes.flatMap((id) => {
        const link = pullRequestOfPart(id, input.thread.pullRequests);
        return link === undefined ? [] : [[id, changePart(input, link)]];
      }),
    ),
    decisions: Object.fromEntries(
      placed.decisions.map((decision) => [decision, decisionPart(input, decision)]),
    ),
  };
}

function statusPart({ thread, connected, time, resolve }: PagePartsInput): HtmlRenderStatusPart {
  if (!connected) {
    return {
      tone: "quiet",
      text: resolve(msg`Offline · last update ${{ time: time(thread.updatedAt) }}`),
    };
  }
  const need = threadNeedsYou(thread);
  const working = isThreadRunWorking(thread);
  if (need !== null) {
    const since = need.since === null ? null : time(need.since);
    // An agent that asked and went on differs from one that does nothing until the user acts.
    if (working) {
      return {
        tone: "attention",
        text:
          since === null
            ? resolve(msg("Needs you"))
            : resolve(msg`Needs you · since ${{ time: since }}`),
      };
    }
    return {
      tone: "attention",
      text:
        since === null
          ? resolve(msg("The agent has stopped and needs you"))
          : resolve(msg`The agent has stopped and needs you · since ${{ time: since }}`),
    };
  }
  const run = thread.latestRun;
  // Its turn is over, and something it started or watches brings it back.
  if (resolveThreadListStatus(thread) === "waiting") {
    const since = time(run?.completedAt ?? run?.startedAt ?? thread.updatedAt);
    return { tone: "quiet", text: resolve(msg`Waiting · since ${{ time: since }}`) };
  }
  if (working) {
    const since = run?.startedAt ?? run?.requestedAt ?? null;
    return {
      tone: "good",
      text:
        since === null
          ? resolve(msg({ context: "the agent is at work" })`Working`)
          : resolve(msg`Working · since ${{ time: time(since) }}`),
    };
  }
  if (run === null) return { tone: "quiet", text: resolve(msg("Not started yet")) };
  const since = time(run.completedAt ?? thread.updatedAt);
  if (run.status === "failed") {
    return { tone: "bad", text: resolve(msg`Stopped with an error · since ${{ time: since }}`) };
  }
  return run.status === "completed"
    ? { tone: "good", text: resolve(msg`Done · since ${{ time: since }}`) }
    : { tone: "quiet", text: resolve(msg`Stopped · since ${{ time: since }}`) };
}

function askPart(input: PagePartsInput, ask: ThreadAsk): HtmlRenderAskPart {
  const { resolve, connected } = input;
  const decide = decideText(resolve);
  const draft = askDraft(input.drafts, ask);
  const labels = ({ choiceIds }: AskDraft) =>
    askChoices(ask).flatMap(({ id, label }) => (choiceIds?.includes(id) === true ? [label] : []));
  const closed = (answer: AskDraft, outcome: string): HtmlRenderAskPart => ({
    state: "closed",
    question: ask.text,
    picked: labels(answer),
    outcome,
  });
  if (ask.status === "open") {
    const sending = input.outgoing
      .flatMap((context) => context?.records.filter(isAskReply) ?? [])
      .find((record) => record.askId === ask.id && record.text === threadAskLine(ask.text));
    if (sending === undefined) return openAskPart(resolve, ask, draft, decide, labels(draft));
    const answer = askAnswerText(ask, { ...draft, ...sending }, decide) ?? "";
    return closed(
      sending,
      connected
        ? resolve(msg`You: ${{ answer }}. Sending…`)
        : resolve(msg`You: ${{ answer }}. It goes out once T3 is connected.`),
    );
  }
  if (ask.status === "answered") {
    // A written answer is known here only where it was written.
    const answer = askAnswerText(ask, ask.answer ?? { text: draft.text ?? "" }, decide);
    return closed(
      ask.answer ?? {},
      answer === null
        ? resolve(msg("You answered this."))
        : resolve(msg`You: ${{ answer }}. Sent to the agent.`),
    );
  }
  return closed(
    {},
    ask.status === "dismissed"
      ? resolve(msg("You said that no reply is needed."))
      : resolve(msg("The agent no longer needs an answer.")),
  );
}

function openAskPart(
  resolve: M,
  ask: ThreadAsk,
  draft: AskDraft,
  decide: string,
  picked: ReadonlyArray<string>,
): HtmlRenderAskPart {
  const choices = askChoices(ask);
  return {
    state: "open",
    question: ask.text,
    background: ask.why,
    multiple: ask.multiSelect === true,
    choices: [
      ...choices.map(({ id, label, description, recommended }) => ({
        id,
        label,
        description,
        recommended: recommended === true ? resolve(msg("Recommended")) : undefined,
        picked: draft.choiceIds?.includes(id) === true,
      })),
      {
        id: DECIDE_CHOICE_ID,
        label: decide,
        description: resolve(msg("The agent does what it thinks is best and tells you.")),
        picked: draft.decide === true,
      },
    ],
    field: choices.length === 0 ? resolve(msg("Your answer")) : undefined,
    text: draft.text ?? "",
    picked,
    sendLabel: resolve(msg({ context: "verb" })`Send`),
    ready: askAnswerText(ask, draft, decide) !== null,
  };
}

function changePart(
  { connected, time, resolve }: PagePartsInput,
  link: ThreadPullRequestLink,
): HtmlRenderChangePart {
  const { tone, text } = pullRequestState(link, time, resolve);
  return {
    url: link.url,
    title: link.snapshot === null ? `#${link.number}` : `#${link.number} ${link.snapshot.title}`,
    ...(connected
      ? { tone, text }
      : { tone: "quiet", text: resolve(msg`last known: ${{ state: text }}`) }),
  };
}

/**
 * What T3 knows of the checks. Some forges leave them out of a pull request's summary, but a watch
 * reads them. What an ended watch read counts until the pull request changes again.
 */
function knownChecks({ snapshot, watch, endedWatch }: ThreadPullRequestLink) {
  if (snapshot?.checksState != null) return snapshot.checksState;
  const read = watch ?? endedWatch;
  if (read === undefined) return null;
  const changedAt = snapshot?.updatedAt ?? null;
  if (
    watch === undefined &&
    changedAt !== null &&
    Date.parse(changedAt) > Date.parse(read.remarksThrough)
  ) {
    return null;
  }
  if (read.failedChecks.length > 0) return "failing";
  if (read.checksPending === true) return "pending";
  return read.passed ? "passing" : null;
}

/** The one thing about a pull request that decides what happens next. */
function pullRequestState(
  link: ThreadPullRequestLink,
  time: (iso: string) => string,
  resolve: M,
): HtmlRenderStatusPart {
  const { snapshot } = link;
  const checks = knownChecks(link);
  if (snapshot === null) return { tone: "quiet", text: resolve(msg("not read yet")) };
  if (snapshot.state === "merged") {
    return {
      tone: "good",
      text:
        snapshot.mergedAt == null
          ? resolve(msg({ context: "pull request state" })`merged`)
          : resolve(msg`merged ${{ time: time(snapshot.mergedAt) }}`),
    };
  }
  if (snapshot.state === "closed") {
    return { tone: "quiet", text: resolve(msg({ context: "pull request state" })`closed`) };
  }
  if (snapshot.mergeability === "conflicting") {
    return { tone: "bad", text: resolve(msg("has conflicts")) };
  }
  if (checks === "failing") {
    return { tone: "bad", text: resolve(msg("checks failed")) };
  }
  if (snapshot.reviewDecision === "changes-requested") {
    return { tone: "bad", text: resolve(msg("changes requested")) };
  }
  if (snapshot.isDraft) {
    return { tone: "quiet", text: resolve(msg({ context: "pull request state" })`draft`) };
  }
  if (checks === "pending") {
    return { tone: "attention", text: resolve(msg("checks running")) };
  }
  if (checks === "passing") {
    return {
      tone: "good",
      text:
        snapshot.reviewDecision === "approved"
          ? resolve(msg("ready to merge"))
          : resolve(msg("checks passed")),
    };
  }
  return { tone: "quiet", text: resolve(msg({ context: "pull request state" })`open`) };
}

function decisionPart(
  { objections, outgoing, connected, resolve }: PagePartsInput,
  decision: string,
): HtmlRenderDecisionPart {
  if (objections?.some((objection) => objection.decision === decision) === true) {
    return { objected: true, label: resolve(msg("Agent told")) };
  }
  const sending = outgoing.some((context) =>
    context?.records.some((record) => isPageRecord(record) && record.objectsTo === decision),
  );
  if (!sending) {
    return {
      objected: false,
      label: resolve(msg({ context: "verb: tell the agent it decided wrongly" })`Object`),
    };
  }
  return {
    objected: true,
    label: connected ? resolve(msg("Sending…")) : resolve(msg("Goes out once connected")),
  };
}
