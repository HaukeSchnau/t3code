import type { ThreadAsk, ThreadAskAnswer } from "@t3tools/contracts/threadAsks";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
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
import { msg, type M } from "gt-i18n";
import type { EnvironmentThreadShell } from "../state/models.ts";
import {
  answerIn,
  askChoices,
  askDraft,
  decideText,
  objectLabel,
  outgoingAnswer,
  outgoingObjection,
  type OutgoingPageMessage,
  type PageThread,
} from "../state/pageSelections.ts";
import { isThreadRunWorking, threadNeedsYou } from "../state/threadInbox.ts";
import { resolveThreadListStatus } from "../state/threadStatus.ts";

export interface PagePartsInput extends PageThread {
  readonly placed: HtmlRenderPlacedParts;
  readonly thread: EnvironmentThreadShell;
  /** Whether the state is current. Without a connection each part says that it is not. */
  readonly connected: boolean;
  /** The time, and the day unless it is today. */
  readonly time: (iso: string) => string;
  readonly resolve: M;
}

/** What each part of a page shows now, in the user's language. */
export function pagePartsState(input: PagePartsInput): HtmlRenderPartsState {
  const { connected, placed, resolve, thread, time } = input;
  // The status part says it for the whole page. Without one, each part that may be out of date does.
  const offline =
    connected || placed.status
      ? undefined
      : resolve(msg`Offline · last update ${{ time: time(thread.updatedAt) }}`);
  const shows = (askId: string) =>
    placed.asks.includes(askId) || placed.picks.some((pick) => pick.startsWith(`${askId}:`));
  return {
    status: statusPart(input),
    asks: Object.fromEntries(
      (input.asks ?? []).flatMap((ask) =>
        shows(ask.id) ? [[ask.id, askPart(input, ask, offline)]] : [],
      ),
    ),
    changes: Object.fromEntries(
      placed.changes.flatMap((id) => {
        const link = pullRequestOfPart(id, input.thread.pullRequests);
        return link === undefined ? [] : [[id, changePart(input, link)]];
      }),
    ),
    decisions: Object.fromEntries(
      placed.decisions.map((decision) => [decision, { ...decisionPart(input, decision), offline }]),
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

function askPart(
  input: PagePartsInput,
  ask: ThreadAsk,
  offline: string | undefined,
): HtmlRenderAskPart {
  const { resolve, connected } = input;
  const labels = ({ choiceIds }: ThreadAskAnswer) =>
    askChoices(ask).flatMap(({ id, label }) => (choiceIds?.includes(id) === true ? [label] : []));
  const closed = (answer: ThreadAskAnswer, outcome: string): HtmlRenderAskPart => ({
    state: "closed",
    question: ask.text,
    picked: labels(answer),
    outcome,
  });
  if (ask.status === "open") {
    const sending = outgoingAnswer(input.outgoing, ask);
    if (sending === undefined) return openAskPart(input, ask, offline);
    const answer = sending.decide === true ? decideText(resolve) : sending.text;
    if (answer === "") return closed(sending, outgoingText(input, sending));
    if (sending.refused) return closed(sending, resolve(msg`You: ${{ answer }}. Not delivered.`));
    return closed(
      sending,
      connected
        ? resolve(msg`You: ${{ answer }}. Sending…`)
        : resolve(msg`You: ${{ answer }}. It goes out once T3 is connected.`),
    );
  }
  if (ask.status === "answered") {
    const message = input.messages?.find(({ id }) => id === ask.answeredBy);
    const picked = ask.answer ?? {};
    // Once the thread no longer holds the message, the labels are what is left of the answer.
    const answer =
      picked.decide === true
        ? decideText(resolve)
        : (message && answerIn(message, ask)?.text) || labels(picked).join(", ");
    return closed(
      picked,
      answer === ""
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

function outgoingText(
  { connected, resolve }: PagePartsInput,
  { refused }: Pick<OutgoingPageMessage, "refused">,
) {
  if (refused === true) return resolve(msg("Not delivered"));
  return connected ? resolve(msg("Sending…")) : resolve(msg("Goes out once connected"));
}

function openAskPart(
  input: PagePartsInput,
  ask: ThreadAsk,
  offline: string | undefined,
): HtmlRenderAskPart {
  const { resolve } = input;
  const draft = askDraft(input.selections, ask);
  const choices = askChoices(ask).map((choice) => ({
    ...choice,
    picked: draft.choiceIds?.includes(choice.id) === true,
  }));
  return {
    state: "open",
    question: ask.text,
    background: ask.why,
    offline,
    multiple: ask.multiSelect === true,
    choices: [
      ...choices.map(({ id, label, description, recommended, picked }) => ({
        id,
        label,
        description,
        recommended: recommended === true ? resolve(msg("Recommended")) : undefined,
        picked,
      })),
      {
        id: DECIDE_CHOICE_ID,
        label: decideText(resolve),
        description: resolve(msg("The agent does what it thinks is best and tells you.")),
        picked: draft.decide === true,
      },
    ],
    field: choices.length === 0 ? resolve(msg("Your answer")) : undefined,
    text: draft.text,
    picked: choices.flatMap(({ label, picked }) => (picked ? [label] : [])),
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

function decisionPart(input: PagePartsInput, decision: string): HtmlRenderDecisionPart {
  const { objections, outgoing, resolve, selections } = input;
  if (objections?.some((objection) => objection.decision === decision) === true) {
    return { label: resolve(msg("Agent told")) };
  }
  const sending = outgoingObjection(outgoing, decision);
  if (sending !== undefined) return { label: outgoingText(input, sending) };
  return {
    label: objectLabel(resolve),
    picked: selections.objections.has(decision),
  };
}
