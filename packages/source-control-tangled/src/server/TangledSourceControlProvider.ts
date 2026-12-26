import { type ChangeRequest, SourceControlProviderError } from "@t3tools/contracts/sourceControl";
import { parseUrl } from "@t3tools/shared/url";
import {
  providerAuth,
  type SourceControlApiDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { definition } from "../shared/definition.ts";
import * as TangledClient from "./TangledClient.ts";
import type { Pull } from "./tangledRecords.ts";
import * as TangledRepositories from "./TangledRepositories.ts";

const { TangledError } = TangledClient;
const isTangledError = Schema.is(TangledError);

/** `owner/name`, or the repository's own DID, which a knot serves as a path of its own. */
function repositoryPathFromRemote(remoteUrl: string): string | null {
  const remote = remoteUrl.trim();
  const path = /^[a-z][a-z0-9+.-]*:\/\//iu.test(remote)
    ? parseUrl(remote)?.pathname
    : /^(?:[^@/\s]+@)?[^@:/\s]+:(.+)$/u.exec(remote)?.[1];
  const trimmed = decodeURIComponent(path ?? "")
    .replace(/^\/+|\/+$/gu, "")
    .replace(/\.git$/u, "");
  return /^(?:did:[a-z]+:[^/]+|[^/]+\/[^/]+)$/u.test(trimmed) ? trimmed : null;
}

const refuse = (operation: string, explanation: string) =>
  new TangledError({ operation, service: "knot", reason: "unsupported", explanation });

export const make = Effect.gen(function* () {
  const client = yield* TangledClient.TangledClient;
  const repositories = yield* TangledRepositories.TangledRepositories;
  const { git, process } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;

  const mapError = (operation: string, cwd: string) =>
    Effect.mapError(
      (cause: unknown) =>
        new SourceControlProviderError({
          provider: definition.kind,
          operation,
          cwd,
          detail: isTangledError(cause) ? cause.detail : "The Tangled operation failed.",
          cause,
        }),
    );

  const pathOf = (context: SourceControlProvider.SourceControlProviderContext | undefined) => {
    const path = context === undefined ? null : repositoryPathFromRemote(context.remoteUrl);
    return path === null
      ? Effect.fail(refuse("resolveRepository", "This checkout has no Tangled remote."))
      : Effect.succeed(path);
  };

  const ownerAndName = Effect.fnUntraced(function* (path: string) {
    const [owner = "", name] = path.split("/");
    if (name !== undefined && !owner.startsWith("did:")) return { owner, name };
    // A DID stays the same through renames, so only the repository knows its current name.
    const repository = yield* repositories.snapshot(path);
    return { owner: yield* repositories.handleOf(repository.owner), name: repository.name };
  });

  const toChangeRequest = Effect.fnUntraced(function* (
    repository: TangledRepositories.RepositorySnapshot,
    pull: Pull,
  ) {
    const { web } = yield* client.config;
    const owner = yield* repositories.handleOf(repository.owner);
    const nameWithOwner = `${owner}/${repository.name}`;
    const source = pull.latest.source;
    const isOwnBranch = source === null || source.repo === repository.did;
    const ended = pull.state === "open" ? null : yield* repositories.changedAt(repository, pull);
    return {
      provider: definition.kind,
      number: pull.number,
      title: pull.title,
      url: `${web.origin}/${nameWithOwner}/pulls/${pull.number}`,
      baseRefName: pull.targetBranch,
      headRefName: source?.branch ?? pull.latest.head,
      headSha: pull.latest.head,
      state: pull.state,
      isDraft: false,
      closedAt: ended,
      mergedAt: pull.state === "merged" ? ended : null,
      updatedAt: DateTime.make(ended ?? pull.latest.at),
      isCrossRepository: !isOwnBranch,
      headRepositoryNameWithOwner: isOwnBranch ? nameWithOwner : null,
      headRepositoryOwnerLogin: isOwnBranch ? owner : null,
    } satisfies ChangeRequest;
  });

  const pullOf = Effect.fnUntraced(function* (input: {
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
  }) {
    const linked = parseUrl(input.reference);
    const link = linked === null ? null : definition.parseChangeRequestUrl(linked);
    const number = link?.number ?? Number(/^#?(\d+)$/u.exec(input.reference.trim())?.[1]);
    const repository = yield* repositories.snapshot(
      link?.repository ?? (yield* pathOf(input.context)),
    );
    const pull = repository.pulls.get(number);
    return pull === undefined
      ? yield* new TangledError({
          operation: "getChangeRequest",
          service: "knot",
          reason: "not-found",
          explanation: "Specify a pull request number or Tangled pull request URL.",
        })
      : { repository, pull };
  });

  return SourceControlProvider.SourceControlProvider.of({
    kind: definition.kind,
    refineRepositoryIdentity: Effect.fn("TangledSourceControlProvider.refineRepositoryIdentity")(
      function* ({ identity }) {
        const { remoteUrl } = identity.locator;
        const path = repositoryPathFromRemote(remoteUrl);
        const host = parseGitRemoteHost(remoteUrl)?.hostname;
        if (identity.provider !== definition.kind || path === null || host === undefined) {
          return identity;
        }
        const { web } = yield* client.config;
        const { owner, name } = yield* ownerAndName(path);
        const nameWithOwner = `${owner}/${name}`;
        return {
          ...identity,
          canonicalKey: `${host}/${nameWithOwner}`.toLowerCase(),
          displayName: nameWithOwner,
          owner,
          name,
          webUrl: `${web.origin}/${nameWithOwner}`,
        };
      },
      // Without settings or a network the remote still names a Tangled repository, just no web page.
      (effect, { identity }) => effect.pipe(Effect.orElseSucceed(() => identity)),
    ),
    resolveRemoteWebHost: Effect.fn("TangledSourceControlProvider.resolveRemoteWebHost")(
      ({ cwd }) =>
        client.config.pipe(
          Effect.map(({ web }) => web.host.toLowerCase()),
          mapError("resolveRemoteWebHost", cwd),
        ),
    ),
    listChangeRequests: Effect.fn("TangledSourceControlProvider.listChangeRequests")(
      function* (input) {
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        const branch = SourceControlProvider.sourceBranch(input);
        const repository = yield* repositories.snapshot(yield* pathOf(input.context));
        const owner = yield* repositories.handleOf(repository.owner);
        // T3 opens Tangled pull requests from branches of the repository itself only.
        if (source?.owner !== undefined && source.owner.toLowerCase() !== owner.toLowerCase()) {
          return [];
        }
        const matching = [...repository.pulls.values()]
          .filter(
            ({ latest, state }) =>
              latest.source?.repo === repository.did &&
              latest.source.branch === branch &&
              (input.state === "all" || state === input.state),
          )
          .toSorted((a, b) => b.number - a.number)
          .slice(0, input.limit ?? 20);
        return yield* Effect.forEach(matching, (pull) => toChangeRequest(repository, pull), {
          concurrency: 4,
        });
      },
      (effect, input) => effect.pipe(mapError("listChangeRequests", input.cwd)),
    ),
    getChangeRequest: Effect.fn("TangledSourceControlProvider.getChangeRequest")(
      function* (input) {
        const { repository, pull } = yield* pullOf(input);
        return yield* toChangeRequest(repository, pull);
      },
      (effect, input) => effect.pipe(mapError("getChangeRequest", input.cwd)),
    ),
    createChangeRequest: Effect.fn("TangledSourceControlProvider.createChangeRequest")(
      function* (input) {
        const { cwd, context } = input;
        const path = yield* pathOf(context);
        const repository = yield* repositories.snapshot(path);
        const owner = yield* repositories.handleOf(repository.owner);
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        const sourceOwner = source?.owner ?? source?.repository?.split("/")[0];
        if (sourceOwner !== undefined && sourceOwner.toLowerCase() !== owner.toLowerCase()) {
          return yield* refuse(
            "createChangeRequest",
            "T3 Code opens Tangled pull requests from branches of the same repository only. Push the branch there, or open the pull request in Tangled.",
          );
        }
        const branch = SourceControlProvider.sourceBranch(input);
        const target = input.target?.refName ?? input.baseRefName;
        const head = yield* repositories.branchTip(repository, branch);
        if (head === null) {
          return yield* refuse(
            "createChangeRequest",
            "The branch is not on Tangled yet. Push it, then open the pull request.",
          );
        }
        // Tangled takes the commits a pull request starts and ends at rather than two branches.
        const remoteName = context?.remoteName ?? "origin";
        yield* Effect.forEach([target, branch], (remoteBranch) =>
          git.fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch }),
        );
        const base = (yield* git.execute({
          operation: "TangledSourceControlProvider.mergeBase",
          cwd,
          args: ["merge-base", `refs/remotes/${remoteName}/${target}`, head],
        })).stdout.trim();
        if (base === head) {
          return yield* refuse(
            "createChangeRequest",
            `${branch} has no commits that ${target} doesn't have.`,
          );
        }
        yield* repositories.open(repository, {
          title: input.title,
          body: yield* fileSystem.readFileString(input.bodyFile),
          target,
          branch,
          base,
          head,
        });
      },
      (effect, input) => effect.pipe(mapError("createChangeRequest", input.cwd)),
    ),
    getRepositoryCloneUrls: Effect.fn("TangledSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const repository = yield* repositories.snapshot(input.repository).pipe(
          Effect.mapError((error) =>
            error.reason === "not-found"
              ? new TangledError({
                  ...error,
                  explanation: SourceControlProvider.repositoryNotFoundDetail(input.repository),
                })
              : error,
          ),
        );
        const owner = yield* repositories.handleOf(repository.owner);
        const nameWithOwner = `${owner}/${repository.name}`;
        return {
          nameWithOwner,
          url: `${repository.knot}/${nameWithOwner}`,
          sshUrl: `git@${new URL(repository.knot).hostname}:${nameWithOwner}`,
        };
      },
      (effect, input) => effect.pipe(mapError("getRepositoryCloneUrls", input.cwd)),
    ),
    createRepository: Effect.fn("TangledSourceControlProvider.createRepository")(({ cwd }) =>
      Effect.fail(refuse("createRepository", definition.unsupported.publish)).pipe(
        mapError("createRepository", cwd),
      ),
    ),
    getDefaultBranch: Effect.fn("TangledSourceControlProvider.getDefaultBranch")(
      function* (input) {
        const repository = yield* repositories.find(yield* pathOf(input.context));
        const { defaultBranch } = yield* client.read(
          repository,
          "org.tangled.git.listBranches",
          { repo: repository.did, limit: 1 },
          Schema.Struct({ defaultBranch: Schema.optional(Schema.String) }),
        );
        return defaultBranch ?? null;
      },
      (effect, input) => effect.pipe(mapError("getDefaultBranch", input.cwd)),
    ),
    checkoutChangeRequest: Effect.fn("TangledSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const { repository, pull } = yield* pullOf(input);
        const source = pull.latest.source;
        if (source === null || source.repo !== repository.did) {
          return yield* refuse(
            "checkoutChangeRequest",
            "This pull request's commits are in another repository, which T3 Code can't check out from Tangled yet.",
          );
        }
        const run = (args: ReadonlyArray<string>, allowNonZeroExit = false) =>
          process.run({
            operation: "TangledSourceControlProvider.checkoutChangeRequest",
            command: "git",
            cwd: input.cwd,
            args,
            allowNonZeroExit,
          });
        yield* run([
          "fetch",
          "--",
          input.context?.remoteName ?? "origin",
          `refs/heads/${source.branch}`,
        ]);
        const branch = `pulls/${pull.number}`;
        const existing = yield* run(
          ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
          true,
        );
        yield* run(
          existing.exitCode === 0
            ? ["checkout", branch]
            : ["checkout", "-b", branch, pull.latest.head],
        );
        // `--keep` moves a stale branch to the latest round without discarding dirty files.
        if (input.force) yield* run(["reset", "--keep", pull.latest.head]);
      },
      (effect, input) => effect.pipe(mapError("checkoutChangeRequest", input.cwd)),
    ),
  });
});

export const makeDiscovery = Effect.gen(function* () {
  const client = yield* TangledClient.TangledClient;
  return {
    type: "api",
    kind: definition.kind,
    label: definition.label,
    installHint:
      "Add your Tangled server's addresses, handle and app password below to enable Tangled pull requests.",
    probeAuth: Effect.all([client.config, client.account]).pipe(
      Effect.map(([{ web }, { handle }]) =>
        providerAuth({ status: "authenticated", account: handle, host: web.host }),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          providerAuth({
            status:
              error.reason === "not-configured" || error.reason === "unauthenticated"
                ? "unauthenticated"
                : "unknown",
            detail: error.detail,
          }),
        ),
      ),
    ),
  } satisfies SourceControlApiDiscoverySpec;
});
