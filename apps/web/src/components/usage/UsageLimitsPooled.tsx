import { useAtomValue } from "@effect/atom-react";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  formatResetsIn,
} from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ExternalLinkIcon, GaugeIcon } from "lucide-react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { ensureLocalApi } from "../../localApi";
import { useClientSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { InlineCodeText } from "../InlineCodeText";
import { Alert, AlertTitle } from "../ui/alert";
import { Empty, EmptyHeader, EmptyTitle } from "../ui/empty";
import { UsageAccessQuestion, type UsageAccessPrompt } from "./UsageAccessDialog";
import { UsageLimitLedger } from "./UsageLimitLedger";

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

function ExternalUsageMessage({ link }: { readonly link: ExternalUsageLink }) {
  return link.url === CHATGPT_USAGE_URL ? (
    <T>
      T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex
      CLI subscription login to see limits here.
    </T>
  ) : (
    (link.message ?? null)
  );
}

function ManageUsageButton({ link }: { readonly link: ExternalUsageLink }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
    >
      {gt`Manage usage`}
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

export function UsageLimitsSection({
  now: refreshedAt,
  accessPrompts,
}: {
  readonly now: number;
  readonly accessPrompts: readonly UsageAccessPrompt[];
}) {
  const now = Math.max(refreshedAt, Date.parse(`${useNowMinute()}:00Z`));
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();

  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const quotaSources = collectHttpQuotaSources(presentations);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const hasBalances =
    pools.length > 0 ||
    quotaSources.some((source) =>
      source.quotaAccounts?.some((account) => account.windows.length > 0),
    );
  const prompts = hasBalances ? [] : accessPrompts;
  const notices = collectLimitNotices(presentations, now, m, false, prompts);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {pools.map((pool) => (
        <UsageLimitLedger
          key={pool.driver}
          pool={pool}
          now={now}
          showMachine={presentations.size > 1}
        />
      ))}
      {quotaSources.map((source) => (
        <section
          key={source.key}
          className="space-y-3 rounded-card border border-transparent surface-card-settings p-4"
        >
          <h2 className="text-label text-foreground">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1">
              <h3 className="text-label text-foreground">{account.label}</h3>
              {account.windows.map((window) => {
                const remaining = remainingPercent(window);
                const reset = formatResetsIn(window, now, m);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-body text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span className="inline-flex items-baseline gap-2">
                      <span>
                        {showUsed
                          ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
                          : gt`${{ remaining }}% left`}
                      </span>
                      {reset ? <span>{reset}</span> : null}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}
      {externalLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-transparent surface-card-settings p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-label">{link.label}</h2>
              <p className="text-caption break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-meta text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}
      {prompts.length > 0 ? (
        <UsageAccessQuestion prompts={prompts} />
      ) : !hasBalances && externalLinks.length === 0 && notices.length === 0 ? (
        <Empty size="compact">
          <GaugeIcon aria-hidden className="size-5.5 text-dim-foreground" />
          <EmptyHeader>
            <EmptyTitle>{gt`No limits reported.`}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : null}
      <LimitNotices notices={notices} />
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          <InlineCodeText text={notice} />
        </AlertTitle>
      ))}
    </Alert>
  );
}
