import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderSignedIn,
  isProviderSignInActive,
  providerNames,
} from "@t3tools/client-runtime/provider-sign-in";
import {
  isProviderCheckPending,
  isProviderSnapshotHealthy,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { useGT, useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Text } from "../ui/text";
import { WizardFooter, WizardPanel } from "../ui/wizard";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { ProviderSetupSection } from "./ProviderSetupSection";

export function ProviderWizardAuthenticationStep({
  environmentId,
  environmentLabel,
  instanceId,
  binaryPath,
  onFinish,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  /** The program the provider was added with, when it is not the default one. */
  readonly binaryPath?: string | undefined;
  readonly onFinish: () => void;
}) {
  const gt = useGT();
  const provider = useAtomValue(providersIgnoringCheckedAtAtom(environmentId), (providers) =>
    providers.find((candidate) => candidate.instanceId === instanceId),
  );
  const query = useEnvironmentQuery(
    serverEnvironment.providerAuthState({ environmentId, input: { instanceId } }),
    useMessages(),
  );
  const auth = query.data;
  const active = isProviderSignInActive(auth);
  const signedIn = provider !== undefined && isProviderSignedIn(provider, auth);
  const checking =
    provider === undefined ||
    isProviderCheckPending(provider) ||
    (provider.installed && !signedIn && !query.error && auth?.methods === undefined);
  const canAuthenticate = (auth?.methods?.length ?? 0) > 0;
  const needsAccount =
    provider !== undefined &&
    !checking &&
    (canAuthenticate ||
      active ||
      signedIn ||
      provider.auth.status === "unauthenticated" ||
      !isProviderSnapshotHealthy(provider));
  const done = signedIn || (!checking && !needsAccount);

  return (
    <>
      <WizardPanel>
        {provider?.setup?.canInstall ? (
          // Installs the provider's CLI first when it is missing, then signs in.
          <ProviderSetupSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={provider}
            binaryPath={binaryPath}
            managedRuntime={provider.driver === "antigravity"}
            enabled={provider.enabled}
            readOnly={false}
            displayName={provider.displayName ?? provider.driver}
            presentation="inline"
          />
        ) : provider && needsAccount ? (
          <ProviderAuthenticationSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={{
              ...provider,
              setup: {
                ...provider.setup,
                canInstall: provider.setup?.canInstall ?? false,
                canAuthenticate:
                  canAuthenticate ||
                  (auth?.methods === undefined && provider.setup?.canAuthenticate === true),
              },
            }}
            readOnly={false}
            presentation="inline"
          />
        ) : (
          <div className="flex items-center gap-3 rounded-card surface-card p-4">
            {checking ? <Spinner size="sm" tone="muted" /> : null}
            <div className="min-w-0 space-y-0.5">
              <Text variant="label" tone="strong" render={<p />}>
                {gt`Account`}
              </Text>
              <p role="status" className="text-meta text-muted-foreground">
                {checking
                  ? gt`Checking how to sign in…`
                  : gt`No sign-in needed. ${{ provider: providerNames(provider!).name }} is ready.`}
              </p>
            </div>
          </div>
        )}
      </WizardPanel>
      <WizardFooter>
        <Button
          size="sm"
          variant={done ? "default" : "secondary"}
          disabled={active}
          onClick={onFinish}
        >
          {done ? gt`Done` : gt`Skip for now`}
        </Button>
      </WizardFooter>
    </>
  );
}
