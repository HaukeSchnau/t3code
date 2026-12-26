import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  isProviderInstallActive,
  providerRuntimeState,
  vendorInstallerNote,
} from "@t3tools/client-runtime/provider-install";
import { isProviderSignInActive } from "@t3tools/client-runtime/provider-sign-in";
import { isProviderCheckPending } from "@t3tools/client-runtime/state/provider-instance-display";
import { providerVersionState } from "@t3tools/client-runtime/provider-update";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react";
import { Fragment, type ReactNode, useRef, useState } from "react";

import { useFinishedToast } from "../../hooks/useFinishedToast";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Meter } from "../ui/meter";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";
import {
  type SignInKeyChoice,
  ProviderAuthenticationSection,
} from "./ProviderAuthenticationSection";
import { textDirection } from "~/textDirection";
import { useFormattingLocale } from "~/i18n/I18nProvider";

interface ProviderSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly binaryPath?: string | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  // The name the user sees, such as "Antigravity" or "Claude Code".
  readonly displayName: string;
  // Antigravity can also download a runtime T3 Code manages, next to a CLI on PATH.
  readonly managedRuntime?: boolean;
}

/**
 * Install and sign-in for a provider that reports it can install itself, as Antigravity does. Rows
 * for a `SettingsSection`.
 */
export function ProviderSetupSection(
  props: ProviderSetupSectionProps & {
    readonly signInKey?: SignInKeyChoice | undefined;
    /** Shown in place of the account while a key is used instead. */
    readonly keyRow?: ReactNode;
    /** Rows for a settings page, or cards for a wizard. */
    readonly presentation?: "settings" | "inline" | undefined;
  },
) {
  const gt = useGT();
  const name = props.displayName;
  const canSetUp = !props.readOnly && props.provider?.setup !== undefined;
  const installPhase = useEnvironmentQuery(
    canSetUp
      ? serverEnvironment.providerInstallState({
          environmentId: props.environmentId,
          input: { instanceId: props.instanceId },
        })
      : null,
    useMessages(),
  ).data?.phase;
  if (props.readOnly) {
    return (
      <SettingsRow title={gt`Setup unavailable`} description={gt`Provider setup is read-only.`} />
    );
  }
  if (props.provider?.setup === undefined) {
    return (
      <SettingsRow
        title={gt`Update required`}
        description={gt`Update this environment to manage ${{ name }}.`}
      />
    );
  }
  const key = `${props.environmentId}:${props.instanceId}`;
  const installationRow = <ProviderInstallationRow {...props} provider={props.provider} />;
  const account = props.keyRow ?? (
    <ProviderAuthenticationSection
      environmentId={props.environmentId}
      environmentLabel={props.environmentLabel}
      instanceId={props.instanceId}
      provider={props.provider}
      readOnly={false}
      justInstalled={installPhase === "succeeded"}
      signInKey={props.signInKey}
      presentation={props.presentation}
    />
  );
  return props.presentation === "inline" ? (
    <div key={key} className="space-y-3">
      <SettingsGroup className="empty:hidden">{installationRow}</SettingsGroup>
      {account}
    </div>
  ) : (
    <Fragment key={key}>
      {installationRow}
      {account}
    </Fragment>
  );
}

/** The program a provider runs, and what T3 Code can do about it. */
function useProviderRuntime({
  environmentId,
  instanceId,
  provider,
  enabled,
  readOnly,
  binaryPath,
  displayName: name,
  managedRuntime = false,
}: Omit<ProviderSetupSectionProps, "environmentLabel">) {
  const m = useMessages();
  const megabytes = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const target = { environmentId, input: { instanceId } };
  const canSetUp = !readOnly && provider?.setup !== undefined;
  const auth = useEnvironmentQuery(
    canSetUp ? serverEnvironment.providerAuthState(target) : null,
    m,
  ).data;
  const query = useEnvironmentQuery(
    canSetUp ? serverEnvironment.providerInstallState(target) : null,
    m,
  );
  if (!canSetUp) return null;
  const installation = query.data;
  const customBinary = Boolean(binaryPath?.trim());
  const runtime = providerRuntimeState(
    provider,
    installation,
    { name, enabled, customBinary, managedRuntime },
    megabytes,
    m,
  );
  // A provider that is off isn't checked, so only what T3 Code downloaded itself is known. The
  // page's header offers version updates.
  const offer =
    runtime.install !== null &&
    installation !== null &&
    (enabled || runtime.installed) &&
    !(
      runtime.install.isUpdate &&
      providerVersionState(provider, { enabled, dispatching: false }, m).run !== null
    )
      ? runtime.install
      : null;
  return {
    query,
    installation,
    customBinary,
    runtime,
    offer,
    /** Replacing a program that works is no next step, so it waits in the provider's menu. */
    offerIsOptional: offer !== null && runtime.installed && !offer.isUpdate && !runtime.failed,
    locked: query.error !== null || isProviderSignInActive(auth),
  };
}

export interface ProviderMenuAction {
  readonly label: string;
  readonly destructive?: boolean;
  readonly disabled: boolean;
  readonly run: () => void;
}

/** What can be done to a program that already works, for the provider's own menu. */
export function useProviderProgramActions(
  props: ProviderSetupSectionProps,
): ReadonlyArray<ProviderMenuAction> {
  const m = useMessages();
  const gt = useGT();
  const { environmentId, environmentLabel, instanceId, displayName: name } = props;
  const target = { environmentId, input: { instanceId } };
  const options = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, options);
  const removeInstall = useAtomCommand(serverEnvironment.removeProviderInstallation, options);
  const [pending, setPending] = useState(false);
  const program = useProviderRuntime(props);
  if (program === null) return [];

  async function run<A, E>(request: () => Promise<AtomCommandResult<A, E>>, failed: string) {
    setPending(true);
    const settled = await settlePromise(request);
    setPending(false);
    if (settled._tag === "Success" && settled.value._tag === "Success") return true;
    if (settled._tag === "Success" && isAtomCommandInterrupted(settled.value)) return false;
    const failure =
      settled._tag === "Success" && settled.value._tag === "Failure"
        ? squashAtomCommandFailure(settled.value)
        : undefined;
    toastManager.add({
      type: "error",
      title: failed,
      description: thrownErrorMessage(failure, m) ?? gt`Provider setup failed. Try again.`,
    });
    return false;
  }

  const disabled = pending || program.locked;
  return [
    ...(program.offer !== null && program.offerIsOptional
      ? [
          {
            label: program.offer.label,
            disabled,
            // The page shows the install once it runs.
            run: () => void run(() => startInstall(target), gt`Could not install ${{ name }}`),
          },
        ]
      : []),
    ...(program.runtime.canRemove
      ? [
          {
            label: gt`Remove downloaded runtime`,
            destructive: true,
            disabled,
            run: () =>
              void (async () => {
                const confirmed = await ensureLocalApi().dialogs.confirm(
                  gt`Remove the downloaded Antigravity runtime from ${{ environment: environmentLabel }}? Google sign-in and thread history are kept.`,
                  { variant: "destructive" },
                );
                if (
                  confirmed &&
                  (await run(
                    () => removeInstall(target),
                    gt`Could not remove the downloaded runtime`,
                  ))
                ) {
                  toastManager.add({
                    type: "success",
                    title: gt`Removed the downloaded runtime`,
                  });
                }
              })(),
          },
        ]
      : []),
  ];
}

type InstallAction = "install" | "cancel";

/** The provider's program, only while it is missing, on its way, outdated or broken. */
function ProviderInstallationRow(
  props: ProviderSetupSectionProps & { readonly provider: ServerProvider },
) {
  const { environmentId, instanceId, provider, enabled, displayName: name } = props;
  const m = useMessages();
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const [pending, setPending] = useState<InstallAction | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const program = useProviderRuntime(props);
  const installation = program?.installation;
  useFinishedToast(
    {
      running: isProviderInstallActive(installation),
      succeeded: installation?.phase === "succeeded",
    },
    gt`Installed ${{ name }}`,
  );
  if (program === null) return null;
  const { query: installQuery, runtime } = program;
  const offer = program.offerIsOptional ? null : program.offer;
  const failure = runtime.failed ? runtime.message : null;
  const problem = error ?? installQuery.error ?? failure;
  if (
    // The account row says when a check is still running.
    (runtime.installed || !enabled || isProviderCheckPending(provider)) &&
    runtime.running === null &&
    offer === null &&
    problem === null
  ) {
    return null;
  }

  const installerNote = offer === null ? null : vendorInstallerNote(provider, program.installation);
  const note =
    runtime.running !== null || !enabled || runtime.installed
      ? null
      : program.customBinary
        ? gt`Check the command below.`
        : provider.setup?.canInstall !== true
          ? gt`T3 Code can't install it here. Install it yourself or set its command below.`
          : installerNote === null
            ? null
            : m(installerNote);
  const message =
    failure === null && runtime.message !== runtime.status && runtime.message !== note
      ? runtime.message
      : null;
  const hasControl =
    installQuery.error !== null || Boolean(runtime.running?.operationId) || offer !== null;
  const disabled = pending !== null || program.locked;

  async function runCommand<A, E>(
    action: InstallAction,
    request: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<boolean> {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(action);
    setError(null);
    const settled = await settlePromise(request);
    pendingRef.current = false;
    setPending(null);
    if (settled._tag === "Failure") {
      setError(gt`Provider setup failed. Try again.`);
      return false;
    }
    const result = settled.value;
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Provider setup failed.`,
        );
      }
      return false;
    }
    return true;
  }

  const install = () => void runCommand("install", () => startInstall(target));

  return (
    <SettingsRow
      title={gt`Installation`}
      description={
        // A status region, so a finished install is announced once its progress is gone.
        <span role="status">
          {runtime.running === null
            ? runtime.status
            : gt`Installing on ${{ environment: props.environmentLabel }}…`}
        </span>
      }
      status={
        note || message || problem ? (
          <div className="space-y-1">
            {note ? <p dir={textDirection(note)}>{note}</p> : null}
            {message ? <p className="[overflow-wrap:anywhere]">{message}</p> : null}
            {problem ? (
              <p role="alert" className="text-destructive-foreground [overflow-wrap:anywhere]">
                {problem}
              </p>
            ) : null}
          </div>
        ) : undefined
      }
      control={
        hasControl ? (
          <>
            {installQuery.error ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={installQuery.isPending}
                onClick={installQuery.refresh}
              >
                {installQuery.isPending ? <Spinner aria-hidden /> : null}
                <T>Retry</T>
              </Button>
            ) : runtime.running?.operationId ? (
              <Button
                size="sm"
                variant="secondary"
                aria-label={gt`Cancel installation`}
                disabled={pending !== null}
                onClick={() => {
                  const operationId = runtime.running?.operationId;
                  if (!operationId) return;
                  void runCommand("cancel", () =>
                    cancelInstall({ environmentId, input: { instanceId, operationId } }),
                  );
                }}
              >
                {pending === "cancel" ? <Spinner aria-hidden /> : null}
                <T>Cancel</T>
              </Button>
            ) : offer ? (
              <Button
                size="sm"
                variant={runtime.installed ? "secondary" : "default"}
                disabled={disabled}
                onClick={install}
              >
                {pending === "install" ? <Spinner aria-hidden /> : null}
                {offer.label}
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    >
      {runtime.running !== null && installation ? (
        <div className="py-2.5">
          <ProviderInstallProgressPanel installation={installation} name={name} />
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** What a running install is doing, step by step, with a meter while the size is known. */
function ProviderInstallProgressPanel({
  installation,
  name,
}: {
  readonly installation: ProviderInstallState;
  readonly name: string;
}) {
  const gt = useGT();
  const megabytes = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const formatMegabytes = (bytes: number) => megabytes.format(bytes / 1_000_000);
  const { phase, downloadedBytes, totalBytes } = installation;
  const isDownloading = phase === "downloading";
  const total = isDownloading && totalBytes !== null && totalBytes > 0 ? totalBytes : null;
  const percent =
    total === null ? null : Math.min(100, Math.round((downloadedBytes / total) * 100));
  return (
    <div className="space-y-2 rounded-control border border-divider surface-card-fill p-3">
      <div className="flex items-baseline justify-between gap-3">
        <span role="status" className="flex min-w-0 items-center gap-2 text-label text-foreground">
          <Spinner size="xs" tone="muted" />
          <span className="truncate">
            {isDownloading
              ? gt`Downloading ${{ name }}`
              : phase === "extracting"
                ? gt`Extracting ${{ name }}`
                : gt`Verifying runtime`}
          </span>
        </span>
        <div className="flex shrink-0 items-baseline gap-2 font-mono text-meta tabular-nums">
          <span className="text-muted-foreground">
            {!isDownloading
              ? phase === "extracting"
                ? gt`Step 2 of 3`
                : gt`Step 3 of 3`
              : total === null
                ? gt`${{ downloaded: formatMegabytes(downloadedBytes) }} MB`
                : gt`${{ downloaded: formatMegabytes(downloadedBytes) }} / ${{ total: formatMegabytes(total) }} MB`}
          </span>
          {percent === null ? null : <span className="text-foreground">{`${percent}%`}</span>}
        </div>
      </div>
      <Meter
        role="progressbar"
        size="sm"
        aria-label={gt`${{ name }} download`}
        value={isDownloading ? (total === null ? 0 : downloadedBytes) : 100}
        max={total ?? 100}
      />
    </div>
  );
}

export function DownloadProgress({
  label,
  percent,
}: {
  readonly label: string;
  readonly percent: number;
}) {
  return (
    <span className="block w-full max-w-80">
      <Meter role="progressbar" aria-label={label} value={percent} max={100} />
    </span>
  );
}
