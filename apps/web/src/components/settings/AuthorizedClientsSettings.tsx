import {
  type AccessPairingLink,
  accessScopeCountLabel,
  isHostedAppPairingUrl,
  isTailscaleHttpsEndpoint,
  pairingScopePreset,
  pairingScopeWarning,
  pairingShareOptions,
  resolveAdvertisedEndpointPairingUrl,
  resolveCurrentOriginPairingUrl,
  resolveDirectPairingUrl,
  resolveHostedPairingUrl,
  selectedPairingScopes,
  selectPairingEndpoint,
  selectPairingShareOption,
  togglePairingScopeSelection,
} from "@t3tools/client-runtime/environment-access";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { AUTH_SCOPE_OPTIONS as PAIRING_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import { CheckIcon, QrCodeIcon, ChevronRightIcon, CopyIcon, PlusIcon } from "lucide-react";
import { memo, useId, useRef, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
  type AuthGrantScope,
  type AuthPairingCredentialResult,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { configuredHostedAppUrl } from "../../hostedPairing";
import { useNowSecond } from "../../hooks/useNowSecond";
import { Input } from "../ui/input";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { QRCodeSvg } from "../ui/qr-code";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { authEnvironment } from "~/state/auth";
import { readEnvironmentScope } from "~/state/session";
import { useManagedPolicy, usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { useAtomCommand } from "~/state/use-atom-command";
import { ManagedControl } from "../ManagedPolicy";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow } from "./settingsLayout";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { StatusDot } from "../ui/status-dot";

/** The server stamps expiry and connection times, so they are read against its clock. */
function useServerNowSecond(environmentId: EnvironmentId | null): number {
  const nowMs = useNowSecond();
  return environmentId === null ? nowMs : toServerClock(environmentId, nowMs);
}

export function AccessScopeSummary({
  scopes,
  label,
}: {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly label: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const scopeCountLabel = accessScopeCountLabel(scopes, m);

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={250}
        closeDelay={100}
        render={
          <button
            type="button"
            aria-label={gt`${{ label }}: show ${{ scopes: scopeCountLabel }}`}
            className="cursor-help underline decoration-border underline-offset-2 focus-visible:outline-hidden hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        {scopeCountLabel}
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="start"
        tooltipStyle
        className="w-max max-w-80 whitespace-normal"
      >
        <p className="mb-1 font-medium">
          <T>Granted scopes</T>
        </p>
        <div className="flex flex-col gap-0.5">
          {scopes.map((scope) => (
            <code key={scope} className="font-mono text-foreground/85">
              {scope}
            </code>
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function endpointRowClassName(isAvailable: boolean) {
  return cn(
    "relative first:rounded-t-card-inner last:rounded-b-card-inner px-3 py-3 sm:px-4",
    !isAvailable && "bg-muted/15",
  );
}

type PairingLinkListRowProps = {
  environmentId: EnvironmentId | null;
  pairingLink: AccessPairingLink;
  /** The environment isn't answering, so the link may have ended since it was listed. */
  mayBeUsed?: boolean;
  credential: string | undefined;
  defaultShareOpen: boolean;
  /** Whether this page is served by the environment the link pairs with. */
  servedByEnvironment: boolean;
  endpointUrl: string | null | undefined;
  endpoints: ReadonlyArray<AdvertisedEndpoint>;
  defaultEndpointKey: string | null;
  canEnableNetworkAccess: boolean;
  revokingPairingLinkId: string | null;
  onRevoke: (id: string) => void;
  canRevoke: boolean;
};

export const PairingLinkListRow = memo(function PairingLinkListRow({
  environmentId,
  pairingLink,
  mayBeUsed = false,
  credential,
  defaultShareOpen,
  servedByEnvironment,
  endpointUrl,
  endpoints,
  defaultEndpointKey,
  canEnableNetworkAccess,
  revokingPairingLinkId,
  onRevoke,
  canRevoke,
}: PairingLinkListRowProps) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useServerNowSecond(environmentId);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const expiresAtMs = new Date(pairingLink.expiresAt).getTime();
  const [isRevealDialogOpen, setIsRevealDialogOpen] = useState(false);
  const [isQrPanelOpen, setIsQrPanelOpen] = useState(defaultShareOpen);
  // The new link's row can mount before it is marked as the one just created.
  const [prevDefaultShareOpen, setPrevDefaultShareOpen] = useState(defaultShareOpen);
  if (defaultShareOpen !== prevDefaultShareOpen) {
    setPrevDefaultShareOpen(defaultShareOpen);
    if (defaultShareOpen) setIsQrPanelOpen(true);
  }
  const [qrEndpointId, setQrEndpointId] = useState<string | null>(null);
  const qrPanelId = useId();

  const hostedAppUrl = configuredHostedAppUrl();
  const currentOriginPairingUrl = credential
    ? resolveCurrentOriginPairingUrl(credential, window.location.href)
    : null;
  const hostedPairingUrl =
    credential && endpointUrl != null && endpointUrl !== ""
      ? resolveHostedPairingUrl(endpointUrl, credential, hostedAppUrl)
      : null;
  const endpointPairingUrl = (() => {
    const endpoint = selectPairingEndpoint(endpoints, defaultEndpointKey);
    return endpoint && credential
      ? resolveAdvertisedEndpointPairingUrl(endpoint, credential, hostedAppUrl)
      : null;
  })();
  const endpointCopyOptions = credential
    ? pairingShareOptions({ endpoints, credential, hostedAppUrl }, m)
    : [];
  const shareablePairingUrl =
    endpointPairingUrl ??
    (credential && endpointUrl != null && endpointUrl !== ""
      ? (hostedPairingUrl ?? resolveDirectPairingUrl(endpointUrl, credential))
      : servedByEnvironment
        ? currentOriginPairingUrl
        : null);
  const [failedCopyValue, setFailedCopyValue] = useState<string | null>(null);
  const revealValue = failedCopyValue ?? shareablePairingUrl ?? credential ?? "";
  const isRevealValueUrl = revealValue !== credential;
  const isRevealValueHostedAppPairingUrl = isRevealValueUrl && isHostedAppPairingUrl(revealValue);
  const isRevealValueQrShareable =
    endpointCopyOptions.find((option) => option.url === revealValue)?.qrShareable ?? true;
  const canCopyToClipboard =
    typeof window !== "undefined" &&
    window.isSecureContext &&
    navigator.clipboard?.writeText != null;

  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<{
    value: string;
    kind: "code" | "hosted-link" | "link";
  }>({
    onCopy: ({ value }) => setCopiedValue(value),
    onError: (error, { value, kind }) => {
      // Captured per attempt so concurrent copies cannot make the dialog
      // reveal a different value than the one that failed.
      setFailedCopyValue(value);
      setIsRevealDialogOpen(true);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: canCopyToClipboard
            ? kind === "hosted-link"
              ? gt`Could not copy hosted app link`
              : kind === "link"
                ? gt`Could not copy pairing URL`
                : gt`Could not copy pairing code`
            : gt`Clipboard copy unavailable`,
          description: canCopyToClipboard
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Showing the full value instead.`,
        }),
      );
    },
  });

  const copyPairingValue = (value: string, kind: "code" | "hosted-link" | "link") => {
    copyToClipboard(value, { value, kind });
  };

  const copyKindForUrl = (url: string): "hosted-link" | "link" =>
    isHostedAppPairingUrl(url) ? "hosted-link" : "link";

  const handleCopyCode = () => {
    if (credential) copyPairingValue(credential, "code");
  };
  const isCodeCopied = isCopied && copiedValue === credential;

  const expiresAbsolute = formatAccessTimestamp(pairingLink.expiresAt, timestampFormat);

  const primaryLabel = pairingLink.label ?? gt`Pairing link`;
  const selectedQrOption = selectPairingShareOption(
    endpointCopyOptions,
    qrEndpointId,
    defaultEndpointKey,
  );
  const qrPairingUrl = selectedQrOption?.url ?? shareablePairingUrl;
  const isLinkCopied = isCopied && copiedValue === qrPairingUrl;
  const canRenderQrForSelection = selectedQrOption?.qrShareable ?? true;
  if (expiresAtMs <= nowMs) {
    return null;
  }

  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <StatusDot
              size="md"
              tone="warning"
              label={gt`Link created at ${{ time: formatAccessTimestamp(pairingLink.createdAt, timestampFormat) }}`}
            />
            <h3 data-broadcast-private className="text-label text-strong-foreground">
              {primaryLabel}
            </h3>
          </div>
          <p className="grid justify-items-start gap-1 text-meta text-muted-foreground">
            <SharedTooltipTrigger render={<span />} label={expiresAbsolute}>
              {formatExpiresInLabel(pairingLink.expiresAt, nowMs, m)}
            </SharedTooltipTrigger>
            <AccessScopeSummary scopes={pairingLink.scopes} label={gt`Pairing link scopes`} />
          </p>
          {mayBeUsed ? (
            <p className="text-meta text-muted-foreground">
              {gt`It may have been used already. This connection can't tell.`}
            </p>
          ) : null}
          {!credential ? (
            <p className="text-caption text-dim-foreground">
              <T>Create a new link to share from this client.</T>
            </p>
          ) : shareablePairingUrl === null ? (
            <p className="text-caption text-dim-foreground">
              {canEnableNetworkAccess ? (
                <T>
                  Network access is off, so this link has no QR code. To pair over your local
                  network, turn on Network access in Sharing &amp; access. After <Var>T3 Code</Var>{" "}
                  restarts, create a new link.
                </T>
              ) : (
                <T>
                  Copy the token and pair from another client using this backend&apos;s reachable
                  host.
                </T>
              )}
            </p>
          ) : null}
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
          {shareablePairingUrl && canCopyToClipboard ? (
            <Button
              size="xs"
              variant="secondary"
              aria-expanded={isQrPanelOpen}
              aria-controls={qrPanelId}
              onClick={() => setIsQrPanelOpen((open) => !open)}
            >
              <QrCodeIcon aria-hidden />
              <T>Share</T>
            </Button>
          ) : null}
          <Dialog
            open={credential !== undefined && isRevealDialogOpen}
            onOpenChange={(open) => {
              setIsRevealDialogOpen(open);
              if (!open) setFailedCopyValue(null);
            }}
          >
            {!credential ? null : canCopyToClipboard ? (
              shareablePairingUrl ? null : (
                <Button size="xs" variant="secondary" onClick={handleCopyCode}>
                  {isCodeCopied ? <CheckIcon aria-hidden /> : null}
                  {isCodeCopied ? gt`Copied` : gt`Copy code`}
                </Button>
              )
            ) : (
              <DialogTrigger render={<Button size="xs" variant="secondary" />}>
                {shareablePairingUrl ? gt`Show link` : gt`Show code`}
              </DialogTrigger>
            )}
            <DialogPopup className="max-w-md">
              <DialogHeader>
                <DialogTitle>
                  {isRevealValueUrl
                    ? isRevealValueHostedAppPairingUrl
                      ? gt`Hosted app pairing link`
                      : gt`Pairing link`
                    : gt`Pairing code`}
                </DialogTitle>
                <DialogDescription>
                  {isRevealValueUrl
                    ? isRevealValueHostedAppPairingUrl
                      ? gt`Clipboard copy is unavailable here. Open or manually copy this hosted app link on the device you want to connect.`
                      : gt`Clipboard copy is unavailable here. Open or manually copy this full pairing URL on the device you want to connect.`
                    : gt`Clipboard copy is unavailable here. Manually copy this code into another client.`}
                </DialogDescription>
              </DialogHeader>
              <DialogPanel>
                <Textarea
                  data-broadcast-field
                  readOnly
                  value={revealValue}
                  rows={isRevealValueUrl ? 4 : 3}
                  onFocus={(event) => event.currentTarget.select()}
                  onClick={(event) => event.currentTarget.select()}
                />
                {isRevealValueUrl && isRevealValueQrShareable ? (
                  <div className="flex justify-center rounded-card border border-transparent surface-card-settings p-4">
                    <QRCodeSvg
                      value={revealValue}
                      size={132}
                      level="M"
                      marginSize={2}
                      title={gt`Pairing link. Scan to open on another device`}
                    />
                  </div>
                ) : null}
              </DialogPanel>
              <DialogFooter variant="bare">
                <Button
                  size="standard"
                  variant="secondary"
                  onClick={() => setIsRevealDialogOpen(false)}
                >
                  <T>Done</T>
                </Button>
                {canCopyToClipboard ? (
                  <Button size="standard" variant="secondary" onClick={handleCopyCode}>
                    {isCodeCopied ? <CheckIcon aria-hidden /> : null}
                    {isCodeCopied ? gt`Copied` : gt`Copy code`}
                  </Button>
                ) : null}
              </DialogFooter>
            </DialogPopup>
          </Dialog>
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={!canRevoke || revokingPairingLinkId === pairingLink.id}
            onClick={() => void onRevoke(pairingLink.id)}
          >
            {revokingPairingLinkId === pairingLink.id ? gt`Revoking…` : gt`Revoke`}
          </Button>
        </div>
      </div>
      {isQrPanelOpen && qrPairingUrl !== null ? (
        <div
          id={qrPanelId}
          className="mt-3 flex flex-col gap-4 border-t border-border pt-3 sm:flex-row sm:items-start sm:justify-between"
        >
          <div className="min-w-0 flex-1 space-y-3">
            {endpointCopyOptions.length > 1 ? (
              <div
                className="space-y-1.5"
                role="radiogroup"
                aria-label={gt`Endpoint the pairing QR code and URL use`}
              >
                <p className="text-caption text-dim-foreground">
                  <T>Reach this machine via</T>
                </p>
                {endpointCopyOptions.map((option) => {
                  const isSelected = option.id === selectedQrOption?.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      className={cn(
                        "flex w-full flex-wrap items-baseline gap-x-2 rounded-lg border px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:aria-checked:focus-visible:outline-4 forced-colors:aria-checked:focus-visible:outline-double forced-colors:aria-checked:focus-visible:-outline-offset-4",
                        isSelected
                          ? "border-ring surface-selected forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                          : "border-border hover:surface-ghost-hover",
                      )}
                      onClick={() => setQrEndpointId(option.id)}
                    >
                      <span
                        className={cn(
                          "text-meta",
                          isSelected ? "text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {option.label}
                      </span>
                      <span className="min-w-0 text-caption text-dim-foreground">
                        {option.detail}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            <div className="flex items-center gap-2 rounded-control surface-well px-2.5 py-1.5">
              <SharedTooltipTrigger
                render={
                  <code
                    data-broadcast-private
                    className="min-w-0 flex-1 truncate font-mono text-caption text-muted-foreground"
                  >
                    {qrPairingUrl}
                  </code>
                }
                label={qrPairingUrl}
              />
              <Button
                size="xs"
                variant="ghost"
                className="shrink-0"
                onClick={() => copyPairingValue(qrPairingUrl, copyKindForUrl(qrPairingUrl))}
              >
                {isLinkCopied ? <CheckIcon aria-hidden /> : null}
                {isLinkCopied ? gt`Copied` : gt`Copy link`}
              </Button>
            </div>
            <Button size="xs" variant="ghost" onClick={handleCopyCode}>
              {isCodeCopied ? <CheckIcon aria-hidden /> : null}
              {isCodeCopied ? gt`Copied` : gt`Copy code only`}
            </Button>
          </div>
          {canRenderQrForSelection ? (
            <div className="w-fit shrink-0 self-center rounded-xl bg-white p-3 sm:self-start">
              <QRCodeSvg
                value={qrPairingUrl}
                size={168}
                level="M"
                marginSize={1}
                title={gt`Pairing link. Scan to open on another device`}
              />
            </div>
          ) : (
            <div className="flex size-[192px] shrink-0 items-center justify-center self-center rounded-xl border border-border p-4 sm:self-start">
              <p className="text-center text-caption text-dim-foreground">
                <T>
                  No QR for this endpoint. Another device scanning a loopback link would dial
                  itself; copy the URL for use on this machine instead.
                </T>
              </p>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
});

type CreatePairingLinkProps = {
  /** Opens the dialog for a new pairing link right away. */
  readonly initiallyOpen?: boolean;
  environmentId: EnvironmentId;
  /** `watched`: the dialog that made it stayed open, so nothing else is on screen by now. */
  onPairingLinkCreated: (result: AuthPairingCredentialResult, watched: boolean) => void;
  delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
};

export const CreatePairingLink = memo(function CreatePairingLink({
  environmentId,
  onPairingLinkCreated,
  delegatableScopes,
  initiallyOpen = false,
}: CreatePairingLinkProps) {
  const gt = useGT();
  const m = useMessages();
  const pairingDenial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "remoteClients",
    m,
  );
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const [dialogOpen, setDialogOpen] = useState(initiallyOpen);
  const [customizeScopesOpen, setCustomizeScopesOpen] = useState(false);
  const pairingDialogSessionRef = useRef(0);
  const [pairingLabel, setPairingLabel] = useState("");
  const [pairingScopes, setPairingScopes] = useState<ReadonlyArray<AuthGrantScope>>([
    ...AuthStandardClientScopes,
  ]);
  const readOnlyScopes = pairingScopePreset("read-only", delegatableScopes);
  const standardScopes = pairingScopePreset("standard", delegatableScopes);
  const delegatableScopeOptions = PAIRING_SCOPE_OPTIONS.filter(({ scope }) =>
    delegatableScopes.includes(scope),
  );
  const selectedScopes = selectedPairingScopes(pairingScopes, delegatableScopes);
  const matchesScopes = (preset: ReadonlyArray<AuthGrantScope>) =>
    preset.length > 0 &&
    selectedScopes.length === preset.length &&
    selectedScopes.every((scope) => preset.includes(scope));
  const activePreset: "read-only" | "standard" | "custom" = matchesScopes(readOnlyScopes)
    ? "read-only"
    : matchesScopes(standardScopes)
      ? "standard"
      : "custom";
  const [isCreatingPairingLink, setIsCreatingPairingLink] = useState(false);

  const handlePairingDialogOpenChange = (open: boolean) => {
    setDialogOpen(open);
    if (!open) {
      pairingDialogSessionRef.current += 1;
      setCustomizeScopesOpen(false);
      setPairingLabel("");
      setPairingScopes(standardScopes);
    }
  };

  const handleCreatePairingLink = async () => {
    if (
      selectedScopes.length === 0 ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope) ||
      !selectedScopes.every((scope) => readEnvironmentScope(environmentId, scope))
    )
      return;
    const dialogSession = pairingDialogSessionRef.current;
    setIsCreatingPairingLink(true);
    const trimmedLabel = pairingLabel.trim();
    const result = await createPairingCredential({
      environmentId,
      input: { ...(trimmedLabel ? { label: trimmedLabel } : {}), scopes: selectedScopes },
    });
    if (result._tag === "Success") {
      const watched = dialogSession === pairingDialogSessionRef.current;
      onPairingLinkCreated(result.value, watched);
      if (watched) handlePairingDialogOpenChange(false);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Failed to create pairing URL.`;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not create pairing URL`,
          description: message,
        }),
      );
    }
    setIsCreatingPairingLink(false);
  };

  const togglePairingScope = (scope: AuthGrantScope, checked: boolean) => {
    setPairingScopes((current) => togglePairingScopeSelection(current, scope, checked));
  };

  return (
    <>
      {pairingDenial !== undefined ? (
        <ManagedControl reason={pairingDenial}>
          <Button size="sm-multiline" className="max-w-full" variant="default" disabled>
            <PlusIcon />
            <T>Create link</T>
          </Button>
        </ManagedControl>
      ) : null}
      <Dialog
        open={dialogOpen && pairingDenial === undefined}
        onOpenChange={handlePairingDialogOpenChange}
      >
        {pairingDenial === undefined ? (
          <DialogTrigger
            render={
              <Button size="sm-multiline" className="max-w-full" variant="default">
                <PlusIcon />
                <T>Create link</T>
              </Button>
            }
          />
        ) : null}
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Create pairing link</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Generate a one-time link that another device can use to pair with this backend as an
                authorized client.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="block">
              <span className="mb-1.5 block text-meta text-strong-foreground">
                <T>Client label (optional)</T>
              </span>
              <Input
                data-broadcast-field
                value={pairingLabel}
                onChange={(event) => setPairingLabel(event.target.value)}
                placeholder={gt`e.g. Living room iPad`}
                disabled={isCreatingPairingLink}
                autoFocus
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  if (event.keyCode === 229) return;
                  event.preventDefault();
                  if (selectedScopes.length > 0) void handleCreatePairingLink();
                }}
              />
            </label>
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-meta text-strong-foreground">
                    <T>Permissions</T>
                  </h3>
                  <p className="text-meta text-muted-foreground">
                    {activePreset === "read-only"
                      ? gt`View threads, files, diagnostics, and terminals without making changes.`
                      : activePreset === "standard"
                        ? gt`Full client access to threads, terminals, settings, and source control.`
                        : gt`Custom permission selection.`}
                  </p>
                </div>
                <ToggleGroup
                  aria-label={gt`Permission preset`}
                  variant="segmented"
                  value={activePreset === "custom" ? [] : [activePreset]}
                  disabled={isCreatingPairingLink}
                  onValueChange={(next) => {
                    const preset = next[0];
                    if (preset === "read-only") setPairingScopes(readOnlyScopes);
                    else if (preset === "standard") setPairingScopes(standardScopes);
                  }}
                >
                  <Toggle value="read-only">
                    <T>Read only</T>
                  </Toggle>
                  <Toggle value="standard">
                    {gt({ context: "standard permission preset" })`Standard`}
                  </Toggle>
                </ToggleGroup>
              </div>
              {delegatableScopeOptions.length > 0 ? (
                <Collapsible open={customizeScopesOpen} onOpenChange={setCustomizeScopesOpen}>
                  <CollapsibleTrigger
                    variant="muted"
                    className="w-full justify-between"
                    disabled={isCreatingPairingLink}
                  >
                    <span className="flex items-center gap-1.5">
                      <ChevronRightIcon
                        aria-hidden
                        className={cn(
                          "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                          customizeScopesOpen && "rotate-90",
                        )}
                      />
                      <T>Customize permissions</T>
                    </span>
                    <span className="text-caption text-dim-foreground tabular-nums">
                      {gt`${{ selected: selectedScopes.length }}/${{ total: delegatableScopeOptions.length }}`}
                    </span>
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <div className="mt-2 max-h-64 divide-y divide-divider overflow-y-auto rounded-control surface-well">
                      {delegatableScopeOptions.map(({ scope, title, description }) => (
                        <label
                          key={scope}
                          className="flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors hover:surface-ghost-hover"
                        >
                          <Checkbox
                            className="mt-0.5"
                            checked={pairingScopes.includes(scope)}
                            disabled={isCreatingPairingLink}
                            onCheckedChange={(checked) =>
                              togglePairingScope(scope, checked === true)
                            }
                          />
                          <span className="min-w-0">
                            <span className="block text-meta text-strong-foreground">
                              {m(title)}
                            </span>
                            <span className="block text-meta leading-snug text-muted-foreground">
                              {m(description)}
                            </span>
                            {/* Access management is warned about once, under the list. */}
                            {scope !== AuthAccessWriteScope && selectedScopes.includes(scope) ? (
                              <span className="block text-meta text-warning-foreground">
                                {pairingScopeWarning(scope, m)}
                              </span>
                            ) : null}
                          </span>
                        </label>
                      ))}
                    </div>
                  </CollapsiblePanel>
                </Collapsible>
              ) : null}
              {selectedScopes.length === 0 ? (
                <p className="text-meta text-destructive">
                  <T>Select at least one permission.</T>
                </p>
              ) : selectedScopes.includes(AuthAccessWriteScope) ? (
                <p className="text-meta text-warning-foreground">
                  {pairingScopeWarning(AuthAccessWriteScope, m)}
                </p>
              ) : null}
            </section>
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button
              size="standard"
              variant="secondary"
              disabled={isCreatingPairingLink}
              onClick={() => setDialogOpen(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              size="standard"
              disabled={isCreatingPairingLink || selectedScopes.length === 0}
              onClick={() => void handleCreatePairingLink()}
            >
              {isCreatingPairingLink ? gt`Creating…` : gt`Create link`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
});

type AdvertisedEndpointListRowProps = {
  endpoint: AdvertisedEndpoint;
  isDefault: boolean;
  onSetDefault: (endpoint: AdvertisedEndpoint) => void;
  onSetupTailscaleServe: (endpoint: AdvertisedEndpoint) => void;
  onDisableTailscaleServe: (endpoint: AdvertisedEndpoint) => void;
  isUpdatingTailscaleServe: boolean;
};

export const AdvertisedEndpointListRow = memo(function AdvertisedEndpointListRow({
  endpoint,
  isDefault,
  onSetDefault,
  onSetupTailscaleServe,
  onDisableTailscaleServe,
  isUpdatingTailscaleServe,
}: AdvertisedEndpointListRowProps) {
  const gt = useGT();
  const isAvailable = endpoint.status === "available";
  const needsTailscaleSetup = isTailscaleHttpsEndpoint(endpoint) && endpoint.status !== "available";
  const canDisableTailscaleServe =
    isTailscaleHttpsEndpoint(endpoint) && endpoint.status === "available";
  const shouldShowEndpointUrl = !needsTailscaleSetup;
  const m = useMessages();
  const remoteDenial = managedCapabilityDenial(usePrimaryManagedPolicy(), "remoteClients", m);
  return (
    <div className={endpointRowClassName(isAvailable)}>
      {isDefault ? (
        <span className="absolute inset-y-2 left-0 w-1 rounded-r-full bg-primary" aria-hidden />
      ) : null}
      <div className="flex min-h-7 min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <div className="flex min-h-7 min-w-0 flex-1 items-center gap-3">
          <h3 className="shrink-0 text-label leading-5 text-strong-foreground">{endpoint.label}</h3>
          {shouldShowEndpointUrl ? (
            <SharedTooltipTrigger
              render={
                <p className="min-w-0 truncate text-meta leading-5 text-muted-foreground">
                  {endpoint.httpBaseUrl}
                </p>
              }
              label={endpoint.httpBaseUrl}
            />
          ) : null}
          {!isAvailable ? (
            <span className="inline-flex h-6 shrink-0 items-center rounded-md border border-border px-1.5 text-micro text-muted-foreground">
              <T>Setup required</T>
            </span>
          ) : null}
        </div>
        <div className="ml-auto flex min-h-7 shrink-0 items-center justify-end gap-2">
          {isDefault ? (
            <span className="inline-flex h-6 items-center rounded-md border border-primary/30 bg-primary/10 px-1.5 text-micro text-primary">
              {gt({ context: "default endpoint badge" })`Default`}
            </span>
          ) : null}
          {needsTailscaleSetup ? (
            <ManagedControl reason={remoteDenial}>
              <Button
                size="xs"
                variant="secondary"
                onClick={() => onSetupTailscaleServe(endpoint)}
                disabled={isUpdatingTailscaleServe || remoteDenial !== undefined}
              >
                {isUpdatingTailscaleServe ? gt`Restarting…` : gt({ context: "verb" })`Setup`}
              </Button>
            </ManagedControl>
          ) : null}
          {canDisableTailscaleServe ? (
            <Button
              size="xs"
              variant="destructive-outline"
              onClick={() => onDisableTailscaleServe(endpoint)}
              disabled={isUpdatingTailscaleServe}
            >
              {isUpdatingTailscaleServe ? gt`Restarting…` : gt`Disable`}
            </Button>
          ) : null}
          {!needsTailscaleSetup && !isDefault ? (
            <Button size="xs" variant="secondary" onClick={() => onSetDefault(endpoint)}>
              <T>Set as default</T>
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
});

/** "Reachable at": the default address other devices use, in a mono well with copy. */
export function ReachableAddressRow({
  url,
  hiddenEndpointCount,
  expanded,
  onToggleExpanded,
}: {
  url: string;
  hiddenEndpointCount: number;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy address`,
          description: error.message,
        }),
      ),
  });
  return (
    <SettingsRow
      title={gt`Reachable at`}
      description={
        hiddenEndpointCount > 0 ? (
          <span className="inline-flex items-baseline gap-1">
            <T>The address other devices use.</T>
            <button
              type="button"
              className="border-b border-dotted border-muted-foreground/60 text-muted-foreground hover:border-foreground hover:text-foreground"
              onClick={onToggleExpanded}
              aria-expanded={expanded}
            >
              {expanded ? gt`Hide addresses` : gt`+${{ count: hiddenEndpointCount }} more`}
            </button>
          </span>
        ) : (
          gt`The address other devices use.`
        )
      }
      control={
        <span className="flex h-7 min-w-0 max-w-72 items-center gap-1 rounded-control surface-well pr-0.5 pl-2.5">
          <span className="min-w-0 truncate font-mono text-meta text-foreground">{url}</span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Copy address`}
            onClick={() => copyToClipboard(url)}
          >
            {isCopied ? <CheckIcon /> : <CopyIcon />}
          </Button>
        </span>
      }
    />
  );
}
