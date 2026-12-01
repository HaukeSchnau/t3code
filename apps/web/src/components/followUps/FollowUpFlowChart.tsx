import type { FollowUpAgeBucket } from "@t3tools/client-runtime/state/follow-up-board";
import type { FollowUpFlowWeek } from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";

import { Text } from "../ui/text";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const AGE_LABELS: Readonly<Record<FollowUpAgeBucket, string>> = {
  week: msg("This week", { $context: "follow-ups younger than a week" }),
  month: msg("This month", { $context: "follow-ups between a week and a month old" }),
  quarter: msg("1 to 3 months"),
  older: msg("Older", { $context: "follow-ups older than three months" }),
};

/**
 * Follow-ups written against those closed per week, and how long the open ones have waited, so
 * the user sees whether the list grows.
 */
export function FollowUpFlowChart(props: {
  readonly flow: ReadonlyArray<FollowUpFlowWeek>;
  readonly ages: ReadonlyArray<{ readonly bucket: FollowUpAgeBucket; readonly count: number }>;
  readonly open: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const current = props.flow.at(-1);
  const peak = Math.max(
    1,
    ...props.flow.map((week) => Math.max(week.written, week.done + week.dropped)),
  );
  const share = (count: number) => (count / peak) * 100;
  const oldest = props.ages.reduce((sum, age) => sum + age.count, 0);
  return (
    <section
      aria-label={gt("Flow")}
      className="flex min-w-0 grow basis-72 flex-col gap-2 rounded-card surface-card p-3"
    >
      <div className="flex items-baseline justify-between gap-2">
        <Text variant="label" render={<h3 />}>
          <T>
            <Var>{props.open}</Var> open
          </T>
        </Text>
        {current !== undefined ? (
          <Text variant="caption" tone="muted" numeric>
            <T>
              This week <Var>{current.written}</Var> written,{" "}
              <Var>{current.done + current.dropped}</Var> closed
            </T>
          </Text>
        ) : null}
      </div>
      {props.flow.length > 0 ? (
        <div
          role="img"
          aria-label={gt("Written and closed per week over the last {weeks} weeks", {
            weeks: props.flow.length,
          })}
          className="flex h-12 items-end gap-1"
        >
          {props.flow.map((week) => (
            <Tooltip key={week.start}>
              <TooltipTrigger
                render={<div />}
                className="flex h-full min-w-0 flex-1 items-end justify-center gap-px"
              >
                <span
                  className="block w-1/2 max-w-2 bg-muted-foreground/45"
                  style={{ height: `${share(week.written)}%` }}
                />
                <span className="flex h-full w-1/2 max-w-2 flex-col justify-end">
                  <span
                    className="block w-full bg-muted-foreground/20"
                    style={{ height: `${share(week.dropped)}%` }}
                  />
                  <span
                    className="block w-full bg-success"
                    style={{ height: `${share(week.done)}%` }}
                  />
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top">
                <T>
                  Week of <Var>{week.start}</Var>: <Var>{week.written}</Var> written,{" "}
                  <Var>{week.done}</Var> done, <Var>{week.dropped}</Var> dropped
                </T>
              </TooltipPopup>
            </Tooltip>
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <Legend className="bg-muted-foreground/45" label={gt("Written")} />
        <Legend className="bg-success" label={gt("Done", { $context: "follow-up status" })} />
        <Legend
          className="bg-muted-foreground/20"
          label={gt("Dropped", { $context: "follow-up status" })}
        />
      </div>
      {oldest > 0 ? (
        <div className="flex flex-col gap-1">
          <Text variant="caption" tone="muted">
            <T>How long the open ones have waited</T>
          </Text>
          <div aria-hidden className="flex h-1.5 w-full gap-px overflow-hidden rounded-full">
            {props.ages.map((age, index) =>
              age.count === 0 ? null : (
                <span
                  key={age.bucket}
                  className={AGE_TONES[index]}
                  style={{ flexGrow: age.count }}
                />
              ),
            )}
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {props.ages.map((age, index) => (
              <Legend
                key={age.bucket}
                className={AGE_TONES[index]!}
                label={`${m(AGE_LABELS[age.bucket])} ${age.count}`}
              />
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

// Older waits read warmer.
const AGE_TONES = ["bg-success", "bg-primary", "bg-warning", "bg-destructive"];

function Legend(props: { readonly className: string; readonly label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span aria-hidden className={`block size-2 rounded-full ${props.className}`} />
      <Text variant="caption" tone="muted" numeric>
        {props.label}
      </Text>
    </span>
  );
}
