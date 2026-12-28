import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  type ChangeRequestHostIdentity,
  type ChangeRequestLink,
  type ChangeRequestProjectIdentity,
  type CommitLink,
  defineSourceControl,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseCommitPath,
  parseIssuePath,
  projectChangeRequestHost,
  repositoryUrlFromPagePath,
} from "@t3tools/source-control-core/shared/definition";
import { parseUrl } from "@t3tools/shared/url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const KIND = SourceControlProviderKind.make("tangled");

// The owner is a handle or a DID. A round, `latest` or a range of rounds may follow the number.
const CHANGE_REQUEST_PATH = /^\/([^/]+\/[^/]+)\/pulls\/(\d+)(?:\/|$)/u;
const ISSUE_PATH = /^\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/([^/]+\/[^/]+)\/commit\/([0-9a-f]+)\/?$/iu;
const REPOSITORY_PAGE_PATH =
  /^\/([^/]+\/[^/]+)\/(?:tree|blob|commits?|branches|pulls|issues)(?:\/|$)/u;

/**
 * Anyone can run a knot or the web app on any domain, so both are known by their name, as
 * `knot.example.com` and `tangled.example.com` are.
 */
function isTangledHost(hostname: string): boolean {
  return hostname
    .toLowerCase()
    .split(".")
    .some((label) => label === "tangled" || /^knot\d*$/u.test(label));
}

/** Keeps the port, which is part of what the server knows a project's host by. */
function parsePullRequestUrl(url: URL) {
  const link = isTangledHost(url.hostname)
    ? parseChangeRequestPath(url, CHANGE_REQUEST_PATH)
    : null;
  return link === null ? null : { ...link, authority: url.host.toLowerCase() };
}

function savedWebUrl(identity: ChangeRequestHostIdentity): URL | null {
  return identity?.webUrl ? parseUrl(identity.webUrl) : null;
}

/** Remotes name the knot. Pull requests live on the web app, which only the server's settings name. */
const changeRequestHost = (identity: ChangeRequestHostIdentity): string =>
  savedWebUrl(identity)?.host.toLowerCase() ?? projectChangeRequestHost(identity, KIND);

const isInRepository = (
  identity: ChangeRequestProjectIdentity,
  link: ChangeRequestLink | CommitLink,
): boolean => {
  const web = savedWebUrl(identity);
  return web === null
    ? isChangeRequestInProjectRepository(changeRequestHost(identity), identity, link)
    : web.host.toLowerCase() === (link.authority ?? link.host) &&
        canonicalRepositoryPath(web.pathname.replace(/^\/+|\/+$/g, "")) ===
          canonicalRepositoryPath(link.repository);
};

const text = (annotations: Schema.Annotations.Key<string>) =>
  TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey(annotations),
  );

export const settings = makeProviderSettingsSchema(
  {
    webUrl: text({
      title: "Web app",
      description: "Where pull requests open in the browser.",
      providerSettingsForm: { placeholder: "https://tangled.example.com" },
    }),
    knotUrl: text({
      title: "Knot",
      description: "The git server that holds the repositories.",
      providerSettingsForm: { placeholder: "https://knot.example.com" },
    }),
    indexUrl: text({
      title: "Index",
      description: "The bobbin that finds repositories and compares commits.",
      providerSettingsForm: { placeholder: "https://bobbin.example.com" },
    }),
    pdsUrl: text({
      title: "PDS",
      description: "The server that holds your account.",
      providerSettingsForm: { placeholder: "https://pds.example.com" },
    }),
    handle: text({
      title: "Handle",
      providerSettingsForm: { placeholder: "you.example.com" },
    }),
    appPassword: SettingsSecretValue.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "App password",
        description: "Create it on your PDS. T3 Code sends it nowhere else.",
        providerSettingsForm: { control: "password" },
      }),
    ),
  },
  { order: ["webUrl", "knotUrl", "indexUrl", "pdsUrl", "handle", "appPassword"] },
);

export const definition = defineSourceControl({
  kind: KIND,
  label: "Tangled",
  pickerLabel: "Tangled",
  // Tangled reserves its mark, so clients draw the generic one.
  icon: null,
  searchKeywords: ["knot", "atproto", "bobbin"],
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "owner/repo",
  publicHost: "tangled.org",
  publishDescription: "Your configured server",
  publishHost: (signedInHost) => signedInHost ?? "your server",
  newRepositoryOwner: (account) => (account ? { owner: account } : null),
  defaultCloneTransport: "https",
  changeRequestUrl: ({ host, repository, number, webUrl }) =>
    changeRequestUrlBelow(webUrl ?? `https://${host}/${repository}`, `pulls/${number}`),
  parseChangeRequestUrl: parsePullRequestUrl,
  parseIssueUrl: (url, known) =>
    known || isTangledHost(url.hostname) ? parseIssuePath(url, ISSUE_PATH) : null,
  commitUrl: (input) => buildCommitUrl(input, "commit"),
  parseCommitUrl: (url) => (isTangledHost(url.hostname) ? parseCommitPath(url, COMMIT_PATH) : null),
  repositoryUrlFromPage: (url) =>
    isTangledHost(url.hostname) ? repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH) : null,
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set(["close", "reopen"] as const),
  checkoutCommand: () => null,
  authorProfileUrl: ({ login }, repositoryUrl) => {
    const web = parseUrl(repositoryUrl);
    return web === null ? null : `${web.origin}/${login}`;
  },
  omitsReviewVerdicts: true,
  reviewSummaryRequired: () => true,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: (reference) => {
    const url = parseUrl(reference);
    return url !== null && parsePullRequestUrl(url) !== null;
  },
  checkoutChangeRequestHost: () => null,
  recognizeRemote: ({ remoteUrl, host, hostname }) =>
    isTangledHost(hostname)
      ? {
          kind: KIND,
          name: "Tangled",
          baseUrl: /^https?:/iu.test(remoteUrl) ? new URL(remoteUrl).origin : `https://${host}`,
        }
      : null,
  changeRequestHost,
  isChangeRequestInRepository: isInRepository,
  canReadChangeRequestOnHost: (identity, link) => {
    const web = savedWebUrl(identity);
    return web === null
      ? isChangeRequestOnProjectHost(changeRequestHost(identity), identity, link)
      : web.host.toLowerCase() === (link.authority ?? link.host);
  },
  settings,
  unsupported: {
    summary:
      "Merge this through the repository's CI or in Tangled. Merging from T3 Code would skip the CI. Tangled has no reviews, line comments, drafts or auto-merge.",
    merge:
      "T3 Code doesn't merge Tangled pull requests, because that would skip the repository's CI. Ask the CI to merge it, such as with `calder merge <project> <number>`, or merge it in Tangled.",
    autoMerge:
      "Tangled has no auto-merge. The repository's CI may merge a pull request once it is green, such as with `calder merge <project> <number>`.",
    draft: "Tangled has no drafts. Say in the title that the pull request isn't ready.",
    review:
      "Tangled has no reviews, approvals or comments on lines. Leave a comment that names the file and line instead.",
    publish:
      "T3 Code can't create Tangled repositories yet. Create it in Tangled, then add its URL as a remote.",
  },
});
