import { useAtomValue } from "@effect/atom-react";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type LimitPace,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  displayLimitWindows,
  type LimitAccount,
  type LimitProjection,
  measuredOverWindow,
  projectionPaces,
  projectLimitWindows,
  projectsLimitWindow,
} from "@t3tools/shared/usageLimits";
import {
  formatDuration,
  limitsNotice,
  cursorUsageWindowDetails,
} from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";
import { msg, part, plural, useGT, useMessages, T, Var } from "gt-react";
import { ChevronDownIcon, TrendingUpIcon } from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject, Fragment } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { AccountChip, accountInitials } from "../usage/UsageLimitsPooled";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_CHEVRON_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
  otherDriverPools,
} from "./ThreadDetailsUsage.logic";
import type { MessageResolver } from "../../i18n/messages";

const LegacyCollapsedLimitGroups = Schema.Array(Schema.String);
const isLegacyCollapsed = Schema.is(LegacyCollapsedLimitGroups);
const CollapsedLimitGroups = Schema.Union([
  LegacyCollapsedLimitGroups,
  Schema.Record(Schema.String, Schema.Boolean),
]);

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
}

export type UsageTone = "error" | "warning" | null;

function limitTone(left: number, ahead: boolean): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20 || ahead) return "warning";
  return null;
}

function openUsageLimits() {
  saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
}

export function ThreadDetailsUsage({
  environmentId,
  providerInstanceId,
  model,
  sources,
  cwd,
}: Omit<ThreadDetailsUsageInput, "contextWindow"> & {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const providers = resolveProvidersForCwd(
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
    cwd,
  );
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const limitsRef = useRef<HTMLDivElement>(null);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  const quotas = resolveThreadHttpQuotas(providerInstanceId, sources);

  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const activeDriver = resolved ? (provider?.driver ?? null) : null;
  const others = otherDriverPools(activeDriver, providers, sources, now);
  const limits = resolved?.kind === "instance" ? resolved.limits : undefined;
  const notice = limits && limitsNotice(limits, m);
  const windows =
    resolved?.kind === "pool" ? resolved.windows : notice ? [] : (limits?.windows ?? []);
  const rows = [
    ...windows.map((window) => ({
      key: `${window.kind}:${window.id}`,
      window,
      accountLabel: undefined,
      driver: "members" in window ? window.members[0]?.account.driver : provider?.driver,
    })),
    ...quotas.map((quota) => ({ ...quota, driver: provider?.driver })),
    ...others.flatMap((other) =>
      displayLimitWindows(other).map((window) => ({
        key: `${other.driver}:${window.kind}:${window.id}`,
        window: {
          ...window,
          label:
            (other.driver === "cursor"
              ? cursorUsageWindowDetails(window.id, other, m)?.label
              : null) ?? window.label,
        },
        accountLabel: undefined,
        driver: other.driver,
      })),
    ),
  ];
  const groups = Object.entries(
    Arr.groupBy(rows, ({ driver, accountLabel }) => JSON.stringify([driver, accountLabel])),
  ).map(([key, group]) => {
    const { driver, accountLabel } = group[0];
    const limits = group.map(({ key, window }) => ({
      key,
      reading: limitReading(window, now, showUsed, driver),
    }));
    // Only native Claude windows use seven_day to distinguish the general allowance.
    const weeklyLimits = limits.filter(
      ({ reading }) =>
        reading.window.kind === "weekly" &&
        (accountLabel !== undefined ||
          driver !== "claudeAgent" ||
          reading.window.id === "seven_day"),
    );
    return { key, group, limits, weeklyLimits };
  });
  const [saved, setCollapsed] = useLocalStorage(
    `t3code:thread-details:collapsed-limits:${JSON.stringify([environmentId, providerInstanceId])}`,
    {},
    CollapsedLimitGroups,
  );
  function collapsedGroups(value: typeof saved) {
    if (!isLegacyCollapsed(value)) return value;
    // The old array implicitly marked every other visible group as open.
    return Object.fromEntries([
      ...groups.map(({ key }) => [key, false] as const),
      ...value.map((key) => [key, true] as const),
    ]);
  }
  const collapsed = collapsedGroups(saved);
  if (!resolved && quotas.length === 0 && others.length === 0) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt`Usage limits`}
      showHeading={false}
      data-thread-details-compact-rows={
        limits?.needsUsageAccess || rows.length === 0 ? true : undefined
      }
    >
      <div
        ref={limitsRef}
        className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 gap-y-1 text-xs"
      >
        {limits?.needsUsageAccess && providerInstanceId !== null ? (
          <UsageAccessRow
            environmentId={environmentId}
            instanceId={providerInstanceId}
            providers={providers}
          />
        ) : notice && quotas.length === 0 ? (
          <UsageRow
            label={gt({ context: "usage limits row label" })`Limits`}
            fill={null}
            tone={null}
            value={gt`Unavailable`}
            description={[notice]}
            tooltip={<span className="text-foreground">{notice}</span>}
            opensUsage
          />
        ) : null}
        {groups.map(({ key, group, limits, weeklyLimits }) => {
          const { driver, accountLabel, window: first } = group[0];
          const pool = "members" in first ? first : null;
          const label =
            (driver === provider?.driver && !pool && provider?.displayName?.trim()) ||
            (driver ? (providerClients.get(driver)?.label ?? driver) : gt`Usage limits`);
          const count = pool?.columns.length ?? 1;
          const [weekly] = weeklyLimits;
          const summary = weekly ? [weekly] : limits.length > 3 ? limits.slice(0, 2) : limits;
          const overflow = (weekly ? weeklyLimits : limits).length - summary.length;
          return (
            <Collapsible
              key={key}
              open={!(collapsed[key] ?? Boolean(weekly))}
              onOpenChange={(open) =>
                setCollapsed((current) => ({ ...collapsedGroups(current), [key]: !open }))
              }
              className="col-span-3 min-w-0"
            >
              <CollapsibleTrigger render={<ThreadDetailsControl />} className="group/limits">
                {driver ? (
                  <ProviderInstanceIcon
                    driverKind={driver}
                    displayName={label}
                    iconClassName="size-4"
                  />
                ) : null}
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className="truncate">{label}</span>
                  {weekly ? (
                    <span className="truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:hidden">
                      {weekly.reading.window.label}
                    </span>
                  ) : null}
                  {accountLabel ? (
                    <span className="truncate text-xs font-normal text-muted-foreground">
                      {accountLabel}
                    </span>
                  ) : count > 1 ? (
                    <span className="hidden truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:inline">
                      {m(
                        msg`${plural(
                          { count },
                          {
                            one: part`${{ count }} account`,
                            other: part`${{ count }} accounts`,
                          },
                        )}`,
                      )}
                    </span>
                  ) : null}
                </span>
                <span className="ms-auto flex shrink-0 items-center gap-2">
                  <span
                    className={cn(
                      "flex items-center text-xs tabular-nums group-aria-expanded/limits:hidden",
                      weekly ? "gap-1.5" : "gap-3",
                    )}
                  >
                    {summary.map(({ key, reading: { window, displayed, tone } }) => (
                      <span key={key} className={limitValueColor(tone)}>
                        {!weekly && <span className="sr-only">{window.label} </span>}
                        {displayed}%
                      </span>
                    ))}
                    {overflow > 0 ? (
                      <span className="text-muted-foreground">+{overflow}</span>
                    ) : null}
                  </span>
                  <span className="sr-only group-aria-expanded/limits:hidden">
                    {showUsed
                      ? gt({ context: "consumed usage" })`Used`
                      : gt({ context: "remaining usage" })`Left`}
                  </span>
                  <ChevronDownIcon
                    aria-hidden
                    className={cn(
                      THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                      "-rotate-90 transition-transform group-aria-expanded/limits:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/limits:rotate-90",
                    )}
                  />
                </span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="mx-px flex flex-wrap gap-x-3 gap-y-1 px-2.5 pt-0.5">
                  {limits.flatMap(({ key, reading }) => {
                    const { weeklyMembers } = reading;
                    const props = { anchor: limitsRef, now, showUsed, accountLabel };
                    if (!weeklyMembers) {
                      return <LimitRow key={key} {...props} reading={reading} />;
                    }
                    // The pool's forecast spans its accounts, so it gets a row above theirs.
                    return [
                      ...(reading.projects
                        ? [<LimitRow key={key} {...props} reading={reading} />]
                        : []),
                      ...weeklyMembers.map((member) => (
                        <LimitRow
                          key={JSON.stringify([key, member.account.key])}
                          {...props}
                          member={member}
                          reading={limitReading(member.window, now, showUsed)}
                        />
                      )),
                    ];
                  })}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          );
        })}
      </div>
    </ThreadDetailsSection>
  );
}

/** Limits that need T3 to read the agent's sign-in, which the user has not allowed yet. */
function UsageAccessRow({
  environmentId,
  instanceId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider === undefined) return null;
  return (
    <>
      <div className="col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5">
        <span className="text-muted-foreground">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        <span className="col-span-2 text-end">
          {canAnswer ? (
            <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
              {gt({ context: "allow reading an agent's usage limits" })`Set up`}
            </Button>
          ) : (
            <span className="text-muted-foreground">{gt`Unavailable`}</span>
          )}
        </span>
      </div>
      {open ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId,
              driver: provider.driver,
            },
          ]}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  );
}

/** The thread's context window. The bar fills as context is used; the tick marks auto-compaction. */
export function ThreadDetailsContext({ usage }: { readonly usage: ContextWindowSnapshot }) {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const { inputTokens = null, cachedInputTokens = null, outputTokens = null } = usage;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const usedTokens = formatContextWindowTokens(usage.usedTokens, locale);
  // NVDA splits browse mode lines at 100 characters, so the spoken details stay shorter than the tooltip.
  const description = [
    maxTokens !== null
      ? gt`${{ used: usedTokens }} of ${{ max: formatContextWindowTokens(maxTokens, locale) }} tokens`
      : null,
    inputTokens !== null
      ? gt`Input: ${{ tokens: formatContextWindowTokens(inputTokens, locale) }}`
      : null,
    inputTokens !== null && cachedInputTokens !== null && cachedInputTokens > 0
      ? gt({
          context: "input tokens read from the cache",
        })`Cached: ${{ tokens: formatContextWindowTokens(cachedInputTokens, locale) }}`
      : null,
    outputTokens !== null
      ? gt`Output: ${{ tokens: formatContextWindowTokens(outputTokens, locale) }}`
      : null,
    threshold !== null && threshold > 0
      ? gt({
          context: "token count at which the context is compacted automatically",
        })`Compacts at ${{ tokens: formatContextWindowTokens(threshold, locale) }}`
      : null,
  ].filter((detail) => detail !== null);
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "context window row label" })`Context`}
          fill={used}
          tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
          tick={tick}
          muted
          value={
            maxTokens !== null
              ? `${usedTokens} / ${formatContextWindowTokens(maxTokens, locale)}`
              : usedTokens
          }
          ariaValue={used !== null ? gt`${{ used }}% used` : gt`${{ usedTokens }} tokens used`}
          description={description}
          tooltip={
            <>
              <span className="text-foreground">
                {used !== null
                  ? gt`Context: ${{ used }}% used`
                  : gt`Context: ${{ usedTokens }} tokens used`}
              </span>
              {maxTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`${{ used: usage.usedTokens.toLocaleString(locale) }} of ${{ max: maxTokens.toLocaleString(locale) }} tokens`}
                </span>
              ) : null}
              {inputTokens !== null ? (
                <span className="text-muted-foreground">
                  {cachedInputTokens !== null && cachedInputTokens > 0
                    ? gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}, ${{ cached: cachedInputTokens.toLocaleString(locale) }} cached`
                    : gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}`}
                </span>
              ) : null}
              {outputTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`Output: ${{ tokens: outputTokens.toLocaleString(locale) }}`}
                </span>
              ) : null}
              {threshold !== null && threshold > 0 ? (
                <span className="text-muted-foreground">
                  {formatContextWindowCompactionMessage(threshold, m, locale)}
                </span>
              ) : null}
            </>
          }
        />
      </div>
    </ThreadDetailsSection>
  );
}

function limitReading(
  window: ServerProviderUsageWindow | LimitPoolWindow,
  now: number,
  showUsed: boolean,
  driver?: ProviderDriverKind,
) {
  const pool = "members" in window ? window : null;
  const weeklyMembers =
    pool?.kind === "weekly" && pool.columns.length > 1
      ? pool.columns.filter((column) => column.window !== null)
      : null;
  let left = pool ? pool.remainingPercent : remainingPercent(window);
  if (weeklyMembers) {
    // The Usage page weights some plans by capacity. Here each reporting account counts once.
    const used = weeklyMembers.reduce((sum, member) => sum + member.window.usedPercent, 0);
    left = Math.round(100 - used / weeklyMembers.length);
  }
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = pool ? pool.pace : paceOf(window, now);
  const timeLeft = pool ? pool.paceRemainingPercent : paceRemainingPercent(window, now);
  const next = pool && nextPoolReset(pool, now);
  // A pooled limit can be ahead on average but refill before it runs out.
  const untilReset = pool ? next && paceRemainingPercent(next.member.window, now) : timeLeft;
  const projects = driver !== undefined && projectsLimitWindow(driver, window.id);
  const projected = "members" in window ? window.members.map((member) => member.window) : [window];
  const projection = projects ? projectLimitWindows(projected, now) : null;
  // A forecast says whether the room runs out before a refill, which settles what pace guesses.
  const ahead = projection
    ? projection.dry.length > 0
    : pace === "ahead" && left > 0 && untilReset !== null && left < untilReset && untilReset < 100;
  const tone = limitTone(left, ahead);
  return {
    window,
    pool,
    weeklyMembers,
    left,
    displayed,
    pace,
    timeLeft,
    next,
    ahead,
    tone,
    projects,
    projected,
    projection,
  };
}

function limitValueColor(tone: UsageTone) {
  return tone === "error"
    ? "text-error-foreground"
    : tone === "warning"
      ? "text-warning-foreground"
      : "text-foreground";
}

function LimitRow({
  anchor,
  reading,
  member,
  now,
  accountLabel,
  showUsed,
}: {
  readonly anchor: RefObject<HTMLDivElement | null>;
  readonly reading: ReturnType<typeof limitReading>;
  readonly member?: LimitPoolMember;
  readonly now: number;
  readonly accountLabel: string | undefined;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { window, pool, left, displayed, pace, timeLeft, next, ahead, tone } = reading;
  const { projects, projected, projection } = reading;
  const accounts = pool?.members.length ?? 1;
  const measuring = !projection && projects && accounts > 1 ? measuringNote(projected, m) : null;
  // The forecast's bar reads in room left, so the used view keeps the plain fill and pace tick.
  const drawn = showUsed ? null : projection;
  const need = drawn ? Math.min(100, drawn.usePercent + drawn.shortPercent) : null;
  const from = member ? poolSources({ members: [member] }) : pool && poolSources(pool);
  const name = member?.account.displayName ?? member?.account.email;
  const chip = name?.includes("@") ? name : null;
  const identity = chip ? gt`Account ${{ initials: accountInitials(chip) }}` : name;
  const sourceLabels = from
    ? [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])]
    : [];
  const tick = need ?? (timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed));
  const resetsAt = "members" in window ? next?.member.window.resetsAt : window.resetsAt;
  const resetAt = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const reset =
    resetsAt && resetAt > now
      ? {
          duration: formatDuration(resetAt - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  const timing = [
    projection
      ? null
      : (measuring ??
        (pace && timeLeft !== null
          ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
          : null)),
    reset
      ? accounts > 1 && next
        ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
        : gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
      : null,
    sourceLabels.length > 0 ? gt`From ${{ sources: sourceLabels.join(", ") }}` : null,
  ].filter((detail) => detail !== null);
  const account = identity || accountLabel;
  const details = account ? [account, ...timing] : timing;
  const title = showUsed
    ? accounts > 1
      ? gt`${{ label: window.label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`
      : gt`${{ label: window.label }}: ${{ used: displayed }}% used`
    : accounts > 1
      ? gt`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`
      : gt`${{ label: window.label }}: ${{ left }}% left`;
  const ariaValue = showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`;
  const wide =
    member !== undefined ||
    reading.weeklyMembers !== null ||
    window.label.length > 9 ||
    window.label.includes("·");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            onClick={openUsageLimits}
            // A description is only read on focus, so NVDA browse mode would skip these details.
            aria-label={[
              accounts > 1 ? title : gt`${{ label: window.label }}: ${{ value: ariaValue }}`,
              ...timing,
              ...(account ? [account] : []),
            ].join(". ")}
            className={cn(
              "relative isolate flex min-h-8 min-w-[min(7rem,100%)] grow items-center justify-between gap-1 rounded-md px-2 py-1 text-foreground/80 outline-none hover:text-foreground hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-black/[0.06] data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:active:bg-white/[0.12] dark:data-popup-open:bg-white/[0.08]",
              wide ? "basis-full" : "basis-[45%]",
            )}
          />
        }
      >
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit] bg-foreground/[0.035] dark:bg-foreground/[0.055]"
        >
          <span
            className={cn(
              "absolute inset-y-0 start-0",
              tone === "error"
                ? "bg-error/15"
                : tone === "warning"
                  ? "bg-warning/15"
                  : "bg-foreground/10",
            )}
            style={{ width: `${drawn ? drawn.usePercent : displayed}%` }}
          />
          {drawn && drawn.expiresPercent > 0 ? (
            <span
              className="absolute inset-y-0 text-foreground/15"
              style={{
                insetInlineStart: `${drawn.usePercent}%`,
                width: `${drawn.expiresPercent}%`,
                backgroundImage:
                  "repeating-linear-gradient(90deg, currentColor 0 3px, transparent 3px 5px)",
              }}
            />
          ) : null}
          {drawn && need !== null && need > drawn.usePercent ? (
            <span
              className="absolute inset-y-0 bg-warning/30"
              style={{
                insetInlineStart: `${drawn.usePercent}%`,
                width: `${need - drawn.usePercent}%`,
              }}
            />
          ) : null}
          {tick !== null ? (
            <span
              className="absolute inset-y-0 w-px border-y-5 border-foreground/50"
              style={{ insetInlineStart: `clamp(3px, ${tick}%, calc(100% - 4px))` }}
            />
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 wrap-anywhere">
          {window.label}
          {chip ? (
            <AccountChip email={chip} />
          ) : name ? (
            <span className="truncate text-muted-foreground">{name}</span>
          ) : null}
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5 font-medium tabular-nums",
            limitValueColor(tone),
            tone && "light:brightness-85",
          )}
        >
          {ahead ? <TrendingUpIcon className="size-3" aria-hidden /> : null}
          {displayed}%
        </span>
      </TooltipTrigger>
      <TooltipPopup anchor={anchor} side="left" sideOffset={16} describesTrigger={false}>
        <div className="flex flex-col gap-0.5 text-muted-foreground">
          <span className="text-foreground">{title}</span>
          {details.map((detail) => (
            <span key={detail}>{detail}</span>
          ))}
          {projection ? (
            <ProjectionLines
              windows={projected}
              projection={projection}
              now={now}
              {...(pool && accounts > 1
                ? { accounts: pool.members.map((entry) => entry.account) }
                : {})}
            />
          ) : null}
          {pool && accounts > 1 ? (
            <span className="mt-1 grid grid-cols-[auto_auto_1fr] items-center gap-x-2 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
              {pool.members.map((entry) => {
                const memberResetsAt = entry.window.resetsAt
                  ? Date.parse(entry.window.resetsAt)
                  : null;
                return (
                  <Fragment key={entry.account.key}>
                    <AccountMark account={entry.account} />
                    <span className="text-end text-foreground">
                      {remainingPercent(entry.window)}%
                    </span>
                    <span>
                      {memberResetsAt !== null && memberResetsAt > now
                        ? gt`refills in ${{ duration: formatDuration(memberResetsAt - now, m) }}`
                        : ""}
                    </span>
                  </Fragment>
                );
              })}
            </span>
          ) : null}
          <span>{gt`Open usage`}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

/** How much of its pace a pool has measured, while that is short of forecasting and a day or longer. */
function measuringNote(
  windows: readonly ServerProviderUsageWindow[],
  resolve: MessageResolver,
): string | null {
  if (windows.every(measuredOverWindow)) return null;
  const windowDays = Math.max(...windows.map((window) => window.windowDurationMins ?? 0)) / 1440;
  if (windowDays < 1) return null;
  const days = Math.min(...windows.map((window) => window.recentSpend?.hours ?? 0)) / 24;
  return resolve(
    msg`Measuring the pool's pace before forecasting: ${{ days: Math.floor(days) }} of ${{ windowDays: Math.round(windowDays) }} days read`,
  );
}

function AccountMark({ account }: { readonly account: LimitAccount }) {
  if (account.email) return <AccountChip email={account.email} />;
  return (
    <span className="text-foreground">
      {account.displayName ?? providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

/** What the projection means, in words. Mounts only while the tooltip is open. */
function ProjectionLines({
  windows,
  projection,
  now,
  accounts,
}: {
  readonly windows: readonly ServerProviderUsageWindow[];
  readonly projection: LimitProjection;
  readonly now: number;
  /** A pool's accounts, in window order; a single window has none. */
  readonly accounts?: readonly LimitAccount[];
}) {
  const gt = useGT();
  const m = useMessages();
  const paces = projectionPaces(windows, now);
  const [dry] = projection.dry;
  const dryTotal = projection.dry.reduce((sum, stretch) => sum + stretch.until - stretch.from, 0);
  const expiring = projection.expiring.toSorted((a, b) => b.percent - a.percent).slice(0, 2);
  const safe = Math.floor(paces.safe * 10) / 10;
  const measuredHours = windows.every(measuredOverWindow)
    ? Math.min(...windows.map((window) => window.recentSpend!.hours))
    : null;
  const measuredDays = measuredHours === null ? null : Math.round(measuredHours / 24);
  const pooledAccounts = accounts !== undefined && accounts.length > 1;
  return (
    <>
      {dry ? (
        <span className="text-warning-foreground">
          {accounts ? (
            <T>
              Runs out in <Var>{formatDuration(dry.from - now, m)}</Var>,{" "}
              <Var>{formatDuration(dry.until - dry.from, m)}</Var> before{" "}
              <Var>
                <AccountMark account={accounts[dry.refill]!} />
              </Var>{" "}
              refills
            </T>
          ) : (
            <T>
              Runs out in <Var>{formatDuration(dry.from - now, m)}</Var>,{" "}
              <Var>{formatDuration(dry.until - dry.from, m)}</Var> before it resets
            </T>
          )}
          {projection.dry.length > 1 ? (
            <>
              {". "}
              <T>
                <Var>{formatDuration(dryTotal, m)}</Var> with no room in all
              </T>
            </>
          ) : null}
        </span>
      ) : null}
      {expiring.map((entry) => (
        <span key={entry.member} className="text-foreground">
          {accounts ? (
            <T>
              <Var>{Math.round(entry.percent)}</Var>% of{" "}
              <Var>
                <AccountMark account={accounts[entry.member]!} />
              </Var>{" "}
              resets unused in <Var>{formatDuration(entry.at - now, m)}</Var>
            </T>
          ) : (
            <T>
              <Var>{Math.round(entry.percent)}</Var>% resets unused in{" "}
              <Var>{formatDuration(entry.at - now, m)}</Var>
            </T>
          )}
        </span>
      ))}
      {!dry && expiring.length === 0 ? (
        <span className="text-foreground">
          {accounts ? (
            <T>Lasts until the refills, with nothing left over</T>
          ) : (
            <T>Lasts until the reset, with nothing left over</T>
          )}
        </span>
      ) : null}
      <span className="text-muted-foreground">
        {dry
          ? safe > 0
            ? gt`Slowing to ${{ safe }}× this pace keeps you covered`
            : gt`Even a crawl runs dry first`
          : paces.safe >= 3
            ? gt`Covered even at 3× this pace`
            : gt`Covered up to ${{ safe }}× this pace`}
      </span>
      {measuredHours !== null && measuredDays !== null ? (
        <span className="text-muted-foreground">
          {measuredHours < 24
            ? pooledAccounts
              ? gt`This pace is what the accounts spent over the last ${{ duration: formatDuration(measuredHours * 3_600_000, m) }}`
              : gt`This pace is what the account spent over the last ${{ duration: formatDuration(measuredHours * 3_600_000, m) }}`
            : pooledAccounts
              ? gt`${plural(
                  { days: measuredDays },
                  {
                    "=1": "This pace is what the accounts spent over the last day",
                    other: part`This pace is what the accounts spent over the last ${{ days: measuredDays }} days`,
                  },
                )}`
              : gt`${plural(
                  { days: measuredDays },
                  {
                    "=1": "This pace is what the account spent over the last day",
                    other: part`This pace is what the account spent over the last ${{ days: measuredDays }} days`,
                  },
                )}`}
        </span>
      ) : null}
      {paces.usesAll !== null ? (
        <span className="text-muted-foreground">
          {gt`At ${{ pace: Math.ceil(paces.usesAll * 10) / 10 }}× this pace, nothing resets unused`}
        </span>
      ) : null}
    </>
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page. */
export function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  description = [],
  tooltip,
  muted = false,
  opensUsage = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  /** Tooltip details a screen reader reads after the value, as part of the row's name. */
  readonly description?: readonly string[];
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
  readonly opensUsage?: boolean;
}) {
  const gt = useGT();
  // A description is only read on focus, so NVDA browse mode would skip these details.
  const rowProps = {
    "aria-label": [gt`${{ label }}: ${{ value: ariaValue }}`, ...description].join(". "),
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      opensUsage
        ? "group cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.12]"
        : "cursor-default",
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opensUsage ? (
            <Link to="/usage" onClick={openUsageLimits} {...rowProps} />
          ) : (
            // Without a role, NVDA browse mode ignores the label and reads the visible text.
            <div role="img" tabIndex={0} {...rowProps} />
          )
        }
      >
        <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
          {label}
        </span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20 forced-colors:outline">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  "forced-colors:bg-[Highlight]",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium whitespace-nowrap tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16} describesTrigger={description.length === 0}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt`Open usage`}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
