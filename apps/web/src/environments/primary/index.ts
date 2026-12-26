export {
  clearOfflineAuthProof,
  offlineAuthProofExpiresAtEpochMs,
  isPrimaryEnvironmentRequestError,
  peekPairingTokenFromUrl,
  PrimaryEnvironmentPairingCredentialRejectedError,
  PrimaryEnvironmentRequestError,
  revalidateOfflineServerAuthGateState,
  resolveInitialServerAuthGateState,
  stripPairingTokenFromUrl,
  submitServerAuthCredential,
  takePairingTokenFromUrl,
  __resetServerAuthBootstrapForTests,
} from "./auth";

export {
  DesktopEnvironmentBootstrapIncompleteError,
  PrimaryEnvironmentProtocolUnsupportedError,
  PrimaryEnvironmentUrlInvalidError,
  resolvePrimaryEnvironmentHttpUrl,
  type PrimaryEnvironmentTarget,
} from "./target";
