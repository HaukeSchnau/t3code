import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { signInChoices } from "@t3tools/client-runtime/chatgpt-accounts";
import {
  isDiscoveringSignInMethods,
  isProviderSignedIn,
  isProviderSignInActive,
  plaintextStorageQuestion,
  providerAccountHasContent,
  providerAccountStatus,
  providerNames,
  providerSignOutBlocked,
  providerSignOutNote,
  providerUsesCredentials,
  signsInOutsideApp,
} from "@t3tools/client-runtime/provider-sign-in";
import { isProviderSnapshotHealthy } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderAuthInteraction,
  ProviderAuthMethod,
  ProviderAuthRespondInput,
  ProviderAuthResponse,
} from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg, T, useGT, useMessages } from "gt-react";
import { lazy, Suspense, useRef, useState, type ReactNode } from "react";
import { CheckIcon, ChevronDownIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useFinishedToast } from "../../hooks/useFinishedToast";
import { isWebUrl } from "@t3tools/shared/url";
import { ensureLocalApi } from "../../localApi";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { textDirection } from "../../textDirection";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Text } from "../ui/text";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { SettingsRow } from "./settingsLayout";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";

const ProviderAuthTerminal = lazy(() => import("./ProviderAuthTerminal"));

interface SignInDialogSession {
  readonly mode: "sign-in" | "change-account";
  readonly sawActive: boolean;
}

type AccountAction = "start" | "open" | "respond" | "callback" | "cancel" | "signOut";

/** A key the provider can use in place of a sign-in. */
export interface SignInKeyChoice {
  /** Such as "Use API key". */
  readonly action: string;
  /** Such as "Sign in, or use an API key." */
  readonly choice: string;
  readonly onUse: () => void;
}

/** Named before a sign-in so it isn't done on the wrong environment. Null with only one. */
export function useSignInPlace(environmentId: EnvironmentId): string | null {
  const { environments } = useEnvironments();
  if (environments.length < 2) return null;
  return environments.find((entry) => entry.environmentId === environmentId)?.label ?? null;
}

/** The account row of a provider's page. Null where `providerAccountHasContent` says so. */
export function ProviderAuthenticationSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
  justInstalled = false,
  signInKey,
  presentation = "settings",
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
  /** The program was installed, which the provider's own next check has yet to report. */
  readonly justInstalled?: boolean;
  readonly signInKey?: SignInKeyChoice | undefined;
  /** A settings row whose sign-in runs in a dialog, or the sign-in itself as cards in a wizard. */
  readonly presentation?: "settings" | "inline" | undefined;
}) {
  const m = useMessages();
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerAuthState(target), useMessages());
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, commands);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, commands);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<AccountAction | null>(null);
  const [dialogSession, setDialogSession] = useState<SignInDialogSession | null>(null);
  const pendingRef = useRef(false);
  const terminalQueue = useRef<ProviderAuthRespondInput[]>([]);
  const terminalSending = useRef(false);
  const auth = query.data;
  const interaction = auth?.interaction;
  const active = isProviderSignInActive(auth);
  if (dialogSession !== null && !dialogSession.sawActive && active) {
    setDialogSession({ ...dialogSession, sawActive: true });
  }
  const signedIn = isProviderSignedIn(provider, auth);
  const isDiscovering = !query.error && isDiscoveringSignInMethods(provider, auth);
  const needsExternalSetup = signsInOutsideApp(provider, auth);
  const usesCredentials = providerUsesCredentials(provider);
  const { name } = providerNames(provider);
  const signInPlace = useSignInPlace(environmentId);
  useFinishedToast(
    {
      running: active,
      // The dialog and the wizard say so themselves.
      succeeded:
        auth?.phase === "succeeded" && dialogSession === null && presentation === "settings",
    },
    gt`Signed in to ${{ provider: name }}`,
  );
  const canStart = provider.enabled && provider.installed;
  const methods = signInChoices(auth?.methods ?? []);
  const keyMethod = methods.length === 2 ? methods.find(({ id }) => id === "apiKey") : undefined;
  const keyText =
    keyMethod === undefined
      ? signInKey
      : { action: gt`Use API key`, choice: gt`Sign in, or use an API key.` };
  const signInMethods = methods.filter((method) => method !== keyMethod);
  const waitsForBrowser =
    active &&
    auth?.phase === "waiting" &&
    (auth.authorizationUrl !== null ||
      interaction?.type === "browser" ||
      interaction?.type === "deviceCode");
  // The environment works or the browser does; other steps wait for the user, right below.
  const showsProgress = active && (auth?.phase !== "waiting" || waitsForBrowser);
  const accountDescription = active
    ? auth?.phase === "starting"
      ? (auth.message ?? (usesCredentials ? gt`Connecting…` : gt`Starting sign-in…`))
      : waitsForBrowser
        ? gt`Waiting for you to finish in your browser…`
        : ((interaction ? null : auth?.message) ??
          (auth?.phase === "verifying"
            ? usesCredentials
              ? gt`Checking credentials and loading models…`
              : gt`Checking your account…`
            : interaction?.type === "terminal"
              ? gt`Complete sign-in in the terminal.`
              : interaction?.type === "credentials"
                ? gt`Enter your credentials to continue.`
                : gt`Choose how to save your sign-in.`))
    : canStart &&
        keyText &&
        provider.auth.status === "unauthenticated" &&
        (signInPlace === null || needsExternalSetup)
      ? keyText.choice
      : providerAccountStatus(
          provider,
          auth,
          {
            discovering: isDiscovering,
            checking: justInstalled && !provider.installed,
            environment: signInPlace,
          },
          m,
        );
  const problem = error ?? query.error ?? (auth?.phase === "failed" ? auth.message : null);
  const disabled = readOnly || pending !== null || query.error !== null || isDiscovering;
  const draftId = `${auth?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : auth?.authorizationUrl;

  async function run(
    action: AccountAction,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(action);
    setError(null);
    let succeeded = false;
    try {
      const result = await command();
      if (result._tag === "Success") succeeded = true;
      else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Provider sign-in failed. Try again.`,
        );
      }
    } catch {
      setError(gt`Provider sign-in failed. Try again.`);
    }
    pendingRef.current = false;
    setPending(null);
    return succeeded;
  }

  const signOutBlocked = providerSignOutBlocked(provider);
  const storageQuestion = m(plaintextStorageQuestion(name, environmentLabel));

  async function send(response: ProviderAuthResponse, action: AccountAction = "respond") {
    if (!auth?.flowId || !interaction) return false;
    return run(action, () =>
      respond({
        environmentId,
        input: { instanceId, flowId: auth.flowId!, interactionId: interaction.id, response },
      }),
    );
  }

  async function openBrowser() {
    if (!url || readOnly) return;
    if (!isWebUrl(url)) {
      setError(gt`This sign-in link is not a web address, so it was not opened.`);
      return;
    }
    const requiresConsent = interaction?.type === "browser" && interaction.requiresConsent;
    // Reserve tabs before awaiting consent; browsers block later opens.
    const pending = requiresConsent && !window.desktopBridge ? window.open("", "_blank") : null;
    if (pending) pending.opener = null;
    try {
      if (requiresConsent && !(await send({ type: "browser", action: "accept" }, "open"))) {
        pending?.close();
        return;
      }
      if (pending) pending.location.href = url;
      else await ensureLocalApi().shell.openExternal(url);
      setError(null);
    } catch {
      pending?.close();
      setError(gt`Could not open the sign-in page. Copy the link and open it in your browser.`);
    }
  }

  function updateDraft(name: string, value: string) {
    setDraft({ id: draftId, values: { ...values, [name]: value } });
  }

  function startSignIn(methodId?: string) {
    if (presentation === "settings") {
      setDialogSession({ mode: signedIn ? "change-account" : "sign-in", sawActive: false });
    }
    void run("start", () =>
      start({
        environmentId,
        input: {
          instanceId,
          callbackMode: readProviderAuthCallbackMode(environmentId),
          ...(methodId === undefined ? {} : { methodId }),
        },
      }),
    );
  }

  async function signOut() {
    const question = gt`Sign out of ${{ provider: name }} on ${{ environment: environmentLabel }}? This stops running threads that share this sign-in. Thread history is kept.`;
    const note = providerSignOutNote(provider, environmentLabel);
    const confirmed = await ensureLocalApi().dialogs.confirm(
      note === null ? question : `${question} ${m(note)}`,
    );
    if (confirmed && (await run("signOut", () => logout(target)))) {
      toastManager.add({ type: "success", title: gt`Signed out of ${{ provider: name }}` });
    }
  }

  // What went wrong with an action taken here stays, even once the row has nothing else to say.
  if (!providerAccountHasContent(provider, auth) && error === null && dialogSession === null) {
    return null;
  }

  const documentationUrl = needsExternalSetup ? provider.setup?.documentationUrl : undefined;
  const email = signedIn && !active ? provider.auth.email?.trim() : undefined;
  const signedInAs = email ? (
    <span className="flex min-w-0 items-baseline gap-1 whitespace-nowrap">
      <T>
        Signed in as <AccountEmail email={email} />
      </T>
    </span>
  ) : null;

  const docsButton = documentationUrl ? (
    <Button
      size="sm"
      variant="secondary"
      render={<a href={documentationUrl} target="_blank" rel="noreferrer" />}
    >
      <T>Open docs</T>
      <ExternalLinkIcon />
    </Button>
  ) : null;
  const retryQueryButton = query.error ? (
    <Button size="sm" variant="secondary" disabled={query.isPending} onClick={query.refresh}>
      {query.isPending ? <Spinner aria-hidden /> : null}
      <T>Retry</T>
    </Button>
  ) : null;
  const cancelButton = (label: ReactNode, onCancelled?: () => void) =>
    active && auth?.flowId ? (
      <Button
        size="sm"
        variant="ghost-muted"
        aria-label={gt`Cancel sign-in`}
        disabled={disabled}
        onClick={() =>
          void run("cancel", () =>
            cancel({ environmentId, input: { instanceId, flowId: auth.flowId! } }),
          ).then((cancelled) => {
            if (cancelled) onCancelled?.();
          })
        }
      >
        {pending === "cancel" ? <Spinner aria-hidden /> : null}
        {label}
      </Button>
    ) : null;
  const startButton = (label?: string) =>
    provider.setup?.canAuthenticate === false ? null : (
      <StartSignInButton
        label={
          label ??
          (auth?.phase === "failed"
            ? usesCredentials
              ? gt`Retry connection`
              : gt`Retry sign-in`
            : usesCredentials
              ? gt`Connect`
              : gt`Sign in`)
        }
        methods={signInMethods}
        // Only the next step stands out: not one that waits for another row, or may be done.
        primary={
          canStart &&
          (provider.auth.status === "unauthenticated" || !isProviderSnapshotHealthy(provider))
        }
        pending={pending === "start"}
        disabled={disabled || !canStart || !auth}
        onStart={startSignIn}
      />
    );
  // Everything the account offers while no sign-in runs.
  const accountControls = needsExternalSetup ? (
    docsButton
  ) : signedIn ? (
    <ProviderAccountMenu
      switchLabel={
        provider.setup?.canAuthenticate !== false && canStart
          ? usesCredentials
            ? gt`Reconnect`
            : gt`Switch account`
          : null
      }
      methods={methods}
      signInKey={signInKey}
      pending={pending === "start" || pending === "signOut"}
      disabled={disabled || !auth}
      onSwitch={startSignIn}
      onSignOut={
        (provider.auth.canLogout ?? provider.setup?.canAuthenticate) ? () => void signOut() : null
      }
      signOutBlocked={signOutBlocked && m(signOutBlocked)}
    />
  ) : provider.setup?.canAuthenticate !== false ? (
    <>
      {keyText ? (
        <Button
          size="sm"
          variant="secondary"
          // Signing in with a key needs the program, while saving one for it doesn't.
          disabled={readOnly || (keyMethod !== undefined && (disabled || !canStart))}
          onClick={() => (keyMethod ? startSignIn(keyMethod.id) : signInKey?.onUse())}
        >
          {keyText.action}
        </Button>
      ) : null}
      {startButton()}
    </>
  ) : null;

  const signInPageActions = url ? (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={disabled} onClick={() => void openBrowser()}>
        <T>Open sign-in page</T>
        {pending === "open" ? <Spinner aria-hidden /> : <ExternalLinkIcon />}
      </Button>
      <CopySignInLinkButton
        url={url}
        disabled={disabled}
        onCopy={() => {
          if (interaction?.type === "browser" && interaction.requiresConsent)
            void send({ type: "browser", action: "accept" });
        }}
        onError={() => setError(gt`Could not copy the sign-in link.`)}
      />
    </div>
  ) : null;
  const acceptsCallback =
    Boolean(url) &&
    (interaction?.type === "browser" ? Boolean(interaction.acceptsCallback) : !interaction);

  // A failed or cancelled account change leaves the old account signed in; it is not a success.
  const showsSignedIn =
    signedIn &&
    !active &&
    (dialogSession?.mode !== "change-account" ||
      (dialogSession.sawActive && auth?.phase !== "failed" && auth?.phase !== "cancelled"));

  const flowBody = (
    <div className="space-y-3">
      {showsSignedIn ? (
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-card surface-card p-4">
          <div className="flex min-w-0 items-start gap-3">
            <span
              aria-hidden
              className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-success-tint text-success-foreground"
            >
              <CheckIcon className="size-3.5" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <Text variant="label" tone="strong" render={<p role="status" />}>
                {gt`Signed in.`}
              </Text>
              {signedInAs ? (
                <div className="text-meta text-muted-foreground">{signedInAs}</div>
              ) : null}
            </div>
          </div>
          {presentation === "inline" ? accountControls : null}
        </div>
      ) : (pending === "start" && !active) ||
        auth?.phase === "starting" ||
        auth?.phase === "verifying" ? (
        <div role="status" className="flex items-center gap-3 rounded-card surface-card p-4">
          <Spinner size="sm" tone="muted" />
          <span className="min-w-0 text-label text-strong-foreground [overflow-wrap:anywhere]">
            {active
              ? accountDescription
              : usesCredentials
                ? gt`Connecting…`
                : gt`Starting sign-in…`}
          </span>
        </div>
      ) : active && interaction?.type === "terminal" ? (
        <div className="space-y-3 rounded-card surface-card p-4">
          <p role="status" className="text-meta text-muted-foreground">
            <T>Complete sign-in in the terminal below.</T>
          </p>
          {signInPageActions}
          <Suspense
            fallback={
              <p className="text-meta text-muted-foreground">
                <T>Loading sign-in terminal…</T>
              </p>
            }
          >
            <ProviderAuthTerminal
              key={`${auth?.flowId}:${interaction.id}`}
              output={interaction.output}
              outputOffset={interaction.outputOffset}
              onResponse={(response) => {
                if (readOnly || !auth?.flowId) return;
                for (let offset = 0; offset < Math.max(1, response.data.length); offset += 4_096) {
                  terminalQueue.current.push({
                    instanceId,
                    flowId: auth.flowId,
                    interactionId: interaction.id,
                    response: {
                      ...response,
                      data: response.data.slice(offset, offset + 4_096),
                    },
                  });
                }
                if (terminalSending.current) return;
                terminalSending.current = true;
                void (async () => {
                  while (terminalQueue.current.length > 0) {
                    const input = terminalQueue.current.shift()!;
                    const result = await respond({ environmentId, input });
                    if (result._tag !== "Success") {
                      terminalQueue.current = [];
                      if (!isAtomCommandInterrupted(result))
                        setError(gt`The provider sign-in terminal is no longer available.`);
                      break;
                    }
                  }
                })()
                  .catch(() => {
                    terminalQueue.current = [];
                    setError(gt`Could not send input to the provider sign-in terminal.`);
                  })
                  .finally(() => {
                    terminalSending.current = false;
                  });
              }}
            />
          </Suspense>
        </div>
      ) : active && interaction?.type === "credentials" ? (
        <div className="space-y-3 rounded-card surface-card p-4">
          <p role="status" className="text-meta text-muted-foreground [overflow-wrap:anywhere]">
            {auth?.message ?? accountDescription}
          </p>
          {signInPageActions}
          <div className={url ? "border-t border-divider pt-2" : undefined}>
            <ProviderAuthCredentialsForm
              key={draftId}
              fields={interaction.fields}
              disabled={disabled}
              afterLink={Boolean(url)}
              onSubmit={(credentials) => send({ type: "credentials", values: credentials })}
            />
          </div>
        </div>
      ) : active && interaction?.type === "plaintextStorage" ? (
        <div className="space-y-3 rounded-card surface-card p-4">
          <p dir={textDirection(storageQuestion)} className="text-body text-muted-foreground">
            {storageQuestion}
          </p>
          <ProviderAuthPlaintextChoice
            size="sm"
            disabled={disabled}
            onChoose={(allow) => send({ type: "plaintextStorage", allow })}
          />
        </div>
      ) : active && interaction?.type === "deviceCode" ? (
        <div className="space-y-4 rounded-card surface-card p-4">
          <p role="status" className="text-body text-muted-foreground">
            <T>Enter this code in your browser to finish signing in.</T>
          </p>
          <div className="flex items-center justify-between gap-3 rounded-control surface-well px-3.5 py-2.5">
            <code className="select-all font-mono text-title tracking-wider text-strong-foreground">
              {interaction.userCode}
            </code>
            <CopyUserCodeButton
              code={interaction.userCode}
              onError={() => setError(gt`Could not copy the sign-in code.`)}
            />
          </div>
          {signInPageActions}
        </div>
      ) : active && url ? (
        <div className="space-y-4 rounded-card surface-card p-4">
          <SignInStatus busy>{accountDescription}</SignInStatus>
          {signInPageActions}
          {acceptsCallback ? (
            <form
              className="grid gap-2 border-t border-divider pt-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!auth?.flowId || !values.callback?.trim()) return;
                void run("callback", () =>
                  complete({
                    environmentId,
                    input: { instanceId, flowId: auth.flowId!, callbackUrl: values.callback! },
                  }),
                ).then((sent) => {
                  if (sent) setDraft({ id: "", values: {} });
                });
              }}
            >
              <label
                htmlFor={`provider-callback-${instanceId}`}
                className="text-meta text-muted-foreground"
              >
                {/* Claude Code's remote sign-in ends on claude.ai's code page, not a localhost URL. */}
                {provider.driver === "claudeAgent" ? (
                  gt`Paste the code`
                ) : (
                  <T>If the final localhost page does not load, paste its full URL here.</T>
                )}
              </label>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Input
                  size="sm"
                  id={`provider-callback-${instanceId}`}
                  className="min-w-0 flex-1"
                  type={provider.driver === "claudeAgent" ? "password" : "url"}
                  autoComplete="off"
                  spellCheck={false}
                  value={values.callback ?? ""}
                  disabled={disabled}
                  maxLength={16_384}
                  onChange={(event) => updateDraft("callback", event.target.value)}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  disabled={disabled || !values.callback?.trim()}
                >
                  {pending === "callback" ? <Spinner aria-hidden /> : null}
                  <T>Continue</T>
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-card surface-card p-4">
          <div className="min-w-0 flex-1 space-y-0.5">
            <Text variant="label" tone="strong" render={<p />}>
              {gt`Account`}
            </Text>
            <p role="status" className="text-meta text-muted-foreground">
              {signedInAs ?? accountDescription}
            </p>
          </div>
          {presentation === "inline" ? (
            <div className="flex flex-wrap items-center gap-2">
              {retryQueryButton ?? accountControls}
            </div>
          ) : null}
        </div>
      )}

      {presentation === "inline" && active ? (
        <div className="flex justify-end">{cancelButton(<T>Cancel sign-in</T>)}</div>
      ) : null}

      {problem ? (
        <Alert variant="error">
          <AlertDescription>
            <span className="[overflow-wrap:anywhere]">{problem}</span>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );

  if (presentation === "inline") return flowBody;

  const closeDialog = () => setDialogSession(null);
  const dialogTitle = usesCredentials
    ? gt`Connect ${{ provider: name }}`
    : gt`Sign in to ${{ provider: name }}`;
  return (
    <>
      <SettingsRow
        title={gt`Account`}
        description={
          signedInAs ?? <SignInStatus busy={showsProgress}>{accountDescription}</SignInStatus>
        }
        status={
          dialogSession === null && problem ? (
            <p role="alert" className="text-destructive-foreground [overflow-wrap:anywhere]">
              {problem}
            </p>
          ) : undefined
        }
        control={
          retryQueryButton ??
          (active ? (
            <>
              <Button
                size="sm"
                variant="secondary"
                disabled={disabled}
                onClick={() => {
                  setError(null);
                  // Resuming keeps the account-change context, so a later failure offers a retry.
                  setDialogSession({
                    mode: signedIn ? "change-account" : "sign-in",
                    sawActive: true,
                  });
                }}
              >
                <T>Continue sign-in</T>
              </Button>
              {cancelButton(<T>Cancel</T>)}
            </>
          ) : (
            (accountControls ?? undefined)
          ))
        }
      />

      {dialogSession !== null ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) closeDialog();
          }}
        >
          <WizardPopup size={interaction?.type === "terminal" ? "wide" : "default"}>
            <WizardHeader
              title={
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="inline-flex size-5 shrink-0 items-center justify-center">
                    <ProviderInstanceIcon
                      driverKind={provider.driver}
                      displayName={name}
                      iconClassName="size-4"
                    />
                  </span>
                  <span className="truncate">{dialogTitle}</span>
                </span>
              }
              description={
                signInPlace === null
                  ? undefined
                  : usesCredentials
                    ? gt`Connect on ${{ environment: signInPlace }} to load models.`
                    : gt`Sign in on ${{ environment: signInPlace }}.`
              }
            />
            <WizardPanel>{flowBody}</WizardPanel>
            <WizardFooter leading={cancelButton(<T>Cancel sign-in</T>, closeDialog)}>
              {showsSignedIn ? (
                <Button size="sm" onClick={closeDialog}>
                  <T>Done</T>
                </Button>
              ) : (
                <>
                  <Button size="sm" variant="secondary" onClick={closeDialog}>
                    <T>Close</T>
                  </Button>
                  {active
                    ? null
                    : (retryQueryButton ??
                      (needsExternalSetup
                        ? docsButton
                        : startButton(
                            signedIn && auth?.phase !== "failed" ? gt`Switch account` : undefined,
                          )))}
                </>
              )}
            </WizardFooter>
          </WizardPopup>
        </Dialog>
      ) : null}
    </>
  );
}

function CopyUserCodeButton({
  code,
  onError,
}: {
  readonly code: string;
  readonly onError: () => void;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "Sign-in code",
      unavailableMessage: msg("Clipboard API is unavailable while copying Sign-in code."),
      failureMessage: msg("Failed to copy Sign-in code to the clipboard."),
    },
    onError,
  });
  return (
    <Button size="xs" variant="secondary" onClick={() => copyToClipboard(code, undefined)}>
      {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
      {isCopied ? <T>Copied</T> : <T>Copy code</T>}
    </Button>
  );
}

/** An account's address, blurred until it is clicked. */
export function AccountEmail({ email }: { readonly email: string }) {
  const gt = useGT();
  return (
    <RedactedSensitiveText
      key={email}
      value={email}
      ariaLabel={gt`Toggle account email visibility`}
      revealTooltip={gt`Click to reveal email`}
      hideTooltip={gt`Click to hide email`}
      className="max-w-full truncate"
    />
  );
}

/** What a sign-in is doing, with a spinner while it waits on the environment or the browser. */
export function SignInStatus({
  busy,
  children,
}: {
  readonly busy: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span role="status" className="flex items-start gap-1.5">
      {busy ? <Spinner size="xs" aria-hidden className="mt-0.75 shrink-0" /> : null}
      <span className="min-w-0">{children}</span>
    </span>
  );
}

/** For a browser other than the one "Open sign-in page" would use. */
export function CopySignInLinkButton({
  url,
  disabled = false,
  onCopy,
  onError,
}: {
  readonly url: string;
  readonly disabled?: boolean;
  readonly onCopy?: () => void;
  readonly onError: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "Provider sign-in link",
      unavailableMessage: msg("Clipboard API is unavailable while copying Provider sign-in link."),
      failureMessage: msg("Failed to copy Provider sign-in link to the clipboard."),
    },
    onCopy: () => onCopy?.(),
    onError,
  });
  const label = isCopied ? gt`Copied` : gt`Copy sign-in link`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          size="icon-sm"
          variant="ghost-muted"
          disabled={disabled}
          // Copy during the click to retain clipboard activation; consent must still be
          // recorded before use.
          onClick={() => copyToClipboard(url, undefined)}
        >
          {isCopied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      }
      label={label}
    />
  );
}

/** Starts a sign-in, asking how first when the provider offers several ways. */
function StartSignInButton({
  label,
  methods,
  primary,
  pending,
  disabled,
  onStart,
}: {
  readonly label: string;
  readonly methods: ReadonlyArray<ProviderAuthMethod>;
  readonly primary: boolean;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly onStart: (methodId?: string) => void;
}) {
  const gt = useGT();
  const variant = primary ? "default" : "secondary";
  if (methods.length <= 1) {
    return (
      <Button size="sm" variant={variant} disabled={disabled} onClick={() => onStart()}>
        {pending ? <Spinner aria-hidden /> : null}
        {label}
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger disabled={disabled} render={<Button size="sm" variant={variant} />}>
        {label}
        {pending ? <Spinner aria-hidden /> : <ChevronDownIcon />}
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-72">
        <SignInMethodItems label={gt`Sign in with`} methods={methods} onStart={onStart} />
      </MenuPopup>
    </Menu>
  );
}

function SignInMethodItems({
  label,
  methods,
  onStart,
}: {
  readonly label: string;
  readonly methods: ReadonlyArray<ProviderAuthMethod>;
  readonly onStart: (methodId: string) => void;
}) {
  return (
    <MenuGroup>
      <MenuGroupLabel>{label}</MenuGroupLabel>
      {methods.map((method) => (
        <MenuItem key={method.id} onClick={() => onStart(method.id)}>
          <span className="min-w-0">
            {method.name}
            {method.description ? (
              <span className="block text-meta text-pretty text-muted-foreground">
                {method.description}
              </span>
            ) : null}
          </span>
        </MenuItem>
      ))}
    </MenuGroup>
  );
}

/** Switches or signs out of the account that is signed in. */
export function ProviderAccountMenu({
  switchLabel,
  methods = [],
  signInKey,
  pending,
  disabled,
  signOutDisabled = disabled,
  onSwitch,
  onSignOut,
  signOutBlocked = null,
}: {
  /** Null where another account can't be chosen. */
  readonly switchLabel: string | null;
  readonly methods?: ReadonlyArray<ProviderAuthMethod>;
  readonly signInKey?: SignInKeyChoice | undefined;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly signOutDisabled?: boolean;
  readonly onSwitch: (methodId?: string) => void;
  readonly onSignOut: (() => void) | null;
  /** Why a sign-out that is missing here is, which shows it disabled. */
  readonly signOutBlocked?: string | null;
}) {
  const gt = useGT();
  if (switchLabel === null && onSignOut === null) return null;
  if (
    switchLabel === null ||
    (onSignOut === null && signOutBlocked === null && methods.length <= 1 && !signInKey)
  ) {
    return (
      <Button
        size="sm"
        variant="secondary"
        disabled={switchLabel === null ? signOutDisabled : disabled}
        onClick={() => (switchLabel === null ? onSignOut?.() : onSwitch())}
      >
        {pending ? <Spinner aria-hidden /> : null}
        {switchLabel ?? gt`Sign out`}
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger
        disabled={disabled && signOutDisabled}
        render={<Button size="sm" variant="secondary" aria-label={gt`Manage account`} />}
      >
        {gt({ context: "button, opens a menu for the signed-in account" })`Manage`}
        {pending ? <Spinner aria-hidden /> : <ChevronDownIcon />}
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-72">
        {methods.length > 1 ? (
          <SignInMethodItems label={switchLabel} methods={methods} onStart={onSwitch} />
        ) : (
          <MenuItem disabled={disabled} onClick={() => onSwitch()}>
            {switchLabel}
          </MenuItem>
        )}
        {signInKey ? <MenuItem onClick={signInKey.onUse}>{signInKey.action}</MenuItem> : null}
        {onSignOut ? (
          <>
            <MenuSeparator />
            <MenuItem variant="destructive" disabled={signOutDisabled} onClick={onSignOut}>
              {gt`Sign out`}
            </MenuItem>
          </>
        ) : signOutBlocked ? (
          <>
            <MenuSeparator />
            <SharedTooltipTrigger
              label={signOutBlocked}
              side="bottom"
              disabled={false}
              render={
                <MenuItem
                  variant="destructive"
                  className="data-disabled:pointer-events-auto"
                  disabled
                >
                  {gt`Sign out`}
                </MenuItem>
              }
            />
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

/** Whether the provider may save the sign-in in a file without encryption. */
export function ProviderAuthPlaintextChoice({
  size,
  disabled,
  onChoose,
}: {
  readonly size: "xs" | "sm";
  readonly disabled: boolean;
  // The clicked button shows progress until the promise it returns settles.
  readonly onChoose: (allow: boolean) => unknown;
}) {
  const [choosing, setChoosing] = useState<boolean | null>(null);
  const choose = async (allow: boolean) => {
    setChoosing(allow);
    await onChoose(allow);
    setChoosing(null);
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size={size} variant="secondary" disabled={disabled} onClick={() => void choose(true)}>
        {choosing === true ? <Spinner aria-hidden /> : null}
        <T>Save without encryption</T>
      </Button>
      <Button size={size} variant="ghost" disabled={disabled} onClick={() => void choose(false)}>
        {choosing === false ? <Spinner aria-hidden /> : null}
        <T>Don't save</T>
      </Button>
    </div>
  );
}

type CredentialsInteraction = Extract<ProviderAuthInteraction, { type: "credentials" }>;

/**
 * The fields a provider asks for to sign in, such as an API key. Mount it with a key per
 * interaction so a new request starts empty. `onSubmit` resolves true once the provider took
 * the values, which clears the form.
 */
export function ProviderAuthCredentialsForm({
  fields,
  disabled,
  submitLabel,
  afterLink = false,
  onSubmit,
}: {
  readonly fields: CredentialsInteraction["fields"];
  readonly disabled: boolean;
  // Defaults to Connect.
  readonly submitLabel?: string;
  // Opening a page comes first, so the button stands out only once something is typed.
  readonly afterLink?: boolean;
  readonly onSubmit: (values: Record<string, string>) => Promise<boolean>;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  return (
    <form
      className="grid gap-2 py-2 text-body leading-normal"
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitting(true);
        void onSubmit(values).then((sent) => {
          setSubmitting(false);
          if (sent) setValues({});
        });
      }}
    >
      {fields.map((field) => (
        <label key={field.name} className="grid gap-1.5 text-label text-foreground">
          {field.label}
          <Input
            size="sm"
            type={field.secret ? "password" : "text"}
            autoComplete="off"
            value={values[field.name] ?? ""}
            disabled={disabled}
            maxLength={16_384}
            onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
          />
        </label>
      ))}
      <Button
        type="submit"
        size="sm"
        variant={
          afterLink && !Object.values(values).some((value) => value.trim())
            ? "secondary"
            : "default"
        }
        className="w-fit"
        disabled={disabled}
      >
        {submitting ? <Spinner aria-hidden /> : null}
        {submitLabel ?? <T>Connect</T>}
      </Button>
    </form>
  );
}
