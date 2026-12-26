import { mSource, useGT, useMessages, select, msg } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import type { AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { GitRunStackedActionResult, VcsStatusResult } from "@t3tools/contracts/git";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  type GitActionRequestInput,
  requiresDefaultBranchConfirmation,
  resolveQuickAction,
} from "@t3tools/client-runtime/state/vcs";
import {
  linkedPullRequestMenuTitle,
  selectInlineLinkedPullRequests,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import { useNavigation } from "@react-navigation/native";
import { compactBranchLabel, resolveCheckoutBranch } from "@t3tools/client-runtime/checkout-branch";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type WorldHomeChange, type WorldThreadStatus } from "@t3tools/contracts/world";
import {
  worldEnterCommand,
  worldHomeChangeKeepable,
  worldHomeChangeKindLabel,
  worldHomePath,
  worldRefusalLabel,
  worldRepoName,
  worldRepoWork,
  worldRepoWorktreesLabel,
  worldServersLabel,
  worldSummary,
  worldUsageLabels,
} from "@t3tools/client-runtime/state/worlds";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import type { MessageResolver } from "../../i18n/messages";
import { useThreadShell } from "../../state/entities";
import { useReconciledThreadPullRequests } from "../../state/pull-request-observations";
import { useEnvironmentScope } from "../../state/session";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { buildThreadTerminalMenu, type TerminalMenuSession } from "../terminal/terminalMenu";
import {
  compactMenuStatus,
  linkedPullRequestMenuIcon,
  linkedPullRequestMenuSubtitle,
} from "./ThreadGitControls.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import { showGitActionResult } from "../../state/use-vcs-action-state";
import { threadMoves } from "../../state/threadMoves";
import { vcsEnvironment } from "../../state/vcs";
import { jjBreadcrumb, jjPushState, jjStackViewFromStatus } from "./git/jj-stack-presentation";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useOpenLinkedThread } from "./useOpenLinkedThread";
import { useAtomValue } from "@effect/atom-react";

const NO_LINKED_PULL_REQUESTS: ReadonlyArray<ThreadPullRequestLink> = [];

type QuickActionIcon =
  | "arrow.down.circle"
  | "arrow.up.right.circle"
  | "checkmark.circle"
  | "arrow.up.circle";

export type ThreadGitMenuProps = {
  readonly environmentId: EnvironmentId | string;
  readonly threadId: ThreadId | string;
  readonly currentBranch: string | null;
  readonly hasThread?: boolean;
  /** The project tracks repositories besides its folder, which then need not be one itself. */
  readonly tracksRepositories?: boolean;
  readonly gitStatus: VcsStatusResult | null;
  readonly gitOperationLabel: string | null;
  readonly onOpenFilesInspector?: () => void;
  readonly onOpenGitInspector?: () => void;
  readonly onMergeBack?: () => void;
  readonly onPull: () => Promise<void>;
  readonly onRunAction: (input: GitActionRequestInput) => Promise<GitRunStackedActionResult | null>;
};

export type ThreadGitControlsProps = ThreadGitMenuProps & {
  readonly canOpenTerminal: boolean;
  readonly canOperateTerminal: boolean;
  readonly canOpenFiles: boolean;
  readonly projectScripts: ReadonlyArray<ProjectScript>;
  readonly terminalSessions: ReadonlyArray<TerminalMenuSession>;
  readonly onOpenTerminal: (terminalId?: string | null) => void;
  readonly onOpenNewTerminal: () => void;
  readonly onRunProjectScript: (script: ProjectScript) => Promise<void>;
};

function useThreadGitControlModel(props: ThreadGitMenuProps) {
  const navigation = useNavigation();
  const gt = useGT();
  const messages = useMessages();
  const environmentId = props.environmentId;
  const resolvedEnvironmentId = environmentId ? EnvironmentId.make(String(environmentId)) : null;
  const canWriteSourceControl = useEnvironmentScope(
    resolvedEnvironmentId,
    AuthSourceControlWriteScope,
  );
  const threadId = props.threadId;
  const threadRef =
    props.hasThread !== false && resolvedEnvironmentId !== null && String(threadId).length > 0
      ? { environmentId: resolvedEnvironmentId, threadId: ThreadId.make(String(threadId)) }
      : null;
  const thread = useThreadShell(threadRef);
  const runtime = useRemoteEnvironmentRuntime(resolvedEnvironmentId);
  const supportsPullRequestLinks = (runtime?.serverConfig ?? null) !== null;
  const reconciledPullRequests = useReconciledThreadPullRequests(
    thread?.environmentId ?? null,
    thread?.pullRequests ?? NO_LINKED_PULL_REQUESTS,
  );
  const linkedPullRequests = supportsPullRequestLinks
    ? reconciledPullRequests
    : NO_LINKED_PULL_REQUESTS;
  const openPullRequest = useOpenPullRequest({ context: thread ?? undefined });
  const { gitStatus, gitOperationLabel, onPull, onRunAction } = props;

  // A jj workspace swaps the branch label and the git overview for its stack.
  const jjStack = jjStackViewFromStatus(gitStatus, String(threadId));
  const statusTitle = jjStack
    ? jjBreadcrumb(jjStack)
    : compactBranchLabel(
        resolveCheckoutBranch(gitStatus, props.currentBranch) ?? gt`Detached HEAD`,
      );
  const statusSubtitle = jjStack
    ? jjPushState(jjStack, messages)
    : compactMenuStatus(gitStatus, messages);
  const busy = gitOperationLabel !== null;
  const isRepo = gitStatus?.isRepo ?? true;
  const hasPrimaryRemote = gitStatus?.hasPrimaryRemote ?? false;
  const isDefaultRef = gitStatus?.isDefaultRef ?? false;

  const quickAction = (() => {
    if (!isRepo) {
      return {
        label: gt`Git unavailable`,
        disabled: true,
        kind: "show_hint" as const,
        hint: gt`This workspace is not a git repository.`,
      };
    }
    const action = resolveQuickAction(gitStatus, busy, isDefaultRef, hasPrimaryRemote, messages);
    return !canWriteSourceControl && (action.kind === "run_pull" || action.kind === "run_action")
      ? {
          ...action,
          disabled: true,
          hint: gt`This connection cannot change source control.`,
        }
      : action;
  })();

  const quickActionHint = quickAction.disabled
    ? (quickAction.hint ?? gt`This action is unavailable.`)
    : null;

  const quickActionIcon: QuickActionIcon = (() => {
    if (quickAction.kind === "run_pull") return "arrow.down.circle";
    if (quickAction.kind === "open_pr") return "arrow.up.right.circle";
    if (quickAction.kind === "run_action") {
      if (quickAction.action === "commit") return "checkmark.circle";
      if (quickAction.action === "push" || quickAction.action === "commit_push")
        return "arrow.up.circle";
    }
    return "arrow.up.right.circle";
  })();

  const openPullRequestUrl = async (
    url: string,
    term: ReturnType<typeof changeRequestTermKind>,
  ) => {
    if (!(await openPullRequest(url))) {
      Dialog.alert(
        gt`${select(
          { term },
          {
            mr: "Unable to open MR",
            cr: "Unable to open change request",
            other: "Unable to open PR",
          },
        )}`,
        gt`${select(
          { term },
          {
            mr: "The merge request could not be opened.",
            cr: "The change request could not be opened.",
            other: "The pull request could not be opened.",
          },
        )}`,
      );
    }
  };

  const openExistingPr = async () => {
    const term = changeRequestTermKind(
      sourceControlClients.get(gitStatus?.sourceControlProvider?.kind).changeRequest,
    );
    const prUrl = gitStatus?.pr?.state === "open" ? gitStatus.pr.url : null;
    if (!prUrl) {
      Dialog.alert(
        gt`${select(
          { term },
          {
            mr: "No open MR",
            cr: "No open change request",
            other: "No open PR",
          },
        )}`,
        gt`${select(
          { term },
          {
            mr: "This branch does not have an open merge request.",
            cr: "This branch does not have an open change request.",
            other: "This branch does not have an open pull request.",
          },
        )}`,
      );
      return;
    }
    await openPullRequestUrl(prUrl, term);
  };

  const openLinkedPullRequest = async (link: ThreadPullRequestLink) => {
    const term = changeRequestTermKind(
      (sourceControlClients.findByChangeRequestUrl(link.url) ?? sourceControlClients.get(undefined))
        .changeRequest,
    );
    await openPullRequestUrl(link.url, term);
  };

  const openAllLinkedPullRequests = () => {
    navigation.navigate("ThreadPullRequests", {
      environmentId: String(environmentId),
      threadId: String(threadId),
    });
  };

  const runActionWithPrompt = async (input: GitActionRequestInput) => {
    if (!canWriteSourceControl) return;
    const confirmableAction =
      input.action === "push" ||
      input.action === "create_pr" ||
      input.action === "commit_push" ||
      input.action === "commit_push_pr"
        ? input.action
        : null;
    const branchName = gitStatus?.refName;
    if (
      branchName &&
      confirmableAction &&
      !input.featureBranch &&
      requiresDefaultBranchConfirmation(input.action, isDefaultRef)
    ) {
      if (props.hasThread === false) {
        Dialog.alert(
          gt`Choose a feature branch`,
          gt`Switch branches before publishing changes from this draft.`,
        );
        return;
      }
      navigation.navigate("GitConfirm", {
        environmentId: String(environmentId),
        threadId: String(threadId),
        confirmAction: confirmableAction,
      });
      return;
    }

    await onRunAction(input);
  };

  const runQuickAction = async () => {
    if (quickAction.disabled) return;
    if (quickAction.kind === "open_pr") {
      await openExistingPr();
      return;
    }
    if (quickAction.kind === "run_pull") {
      await onPull();
      return;
    }
    if (quickAction.kind === "run_action" && quickAction.action) {
      await runActionWithPrompt({ action: quickAction.action });
    }
  };

  const openReview = () => {
    navigation.navigate("ThreadReview", {
      environmentId: EnvironmentId.make(String(environmentId)),
      threadId: ThreadId.make(String(threadId)),
    });
  };

  const isJj = jjStack !== null;
  const openGitInspector = () => {
    if (isJj) {
      navigation.navigate("JjStack", {
        environmentId: String(environmentId),
        threadId: String(threadId),
      });
      return;
    }
    if (props.onOpenGitInspector) {
      props.onOpenGitInspector();
      return;
    }
    navigation.navigate("GitOverview", {
      environmentId: String(environmentId),
      threadId: String(threadId),
    });
  };

  return {
    isJj,
    isRepo,
    linkedPullRequests,
    openAllLinkedPullRequests,
    openGitInspector,
    openLinkedPullRequest,
    openReview,
    quickAction,
    quickActionHint,
    quickActionIcon,
    runQuickAction,
    statusSubtitle,
    statusTitle,
  };
}

export function threadTerminalMenu(
  props: ThreadGitControlsProps,
  resolve: MessageResolver = mSource,
): AppBarMenu | null {
  return buildThreadTerminalMenu(props, resolve);
}

const HOME_CHANGE_ICONS = {
  added: "doc.badge.plus",
  changed: "square.and.pencil",
  deleted: "trash",
} satisfies Record<WorldHomeChange["kind"], string>;

/** Keeps a thread world's home file on the host; null where this connection may not. */
function useKeepWorldHomeFile(
  environmentId: EnvironmentId | string,
  threadId: ThreadId | string,
): ((path: string) => void) | null {
  const environment = EnvironmentId.make(String(environmentId));
  const canKeep = useAtomValue(vcsEnvironment.keepWorldHomeFile.permissionAtom(environment));
  const keepHomeFile = useAtomCommand(vcsEnvironment.keepWorldHomeFile, { reportFailure: false });
  const m = useMessages();
  if (!canKeep) return null;
  const thread = ThreadId.make(String(threadId));
  return (path) => {
    void keepHomeFile({ environmentId: environment, input: { threadId: thread, path } }).then(
      (result) => {
        if (isAtomCommandInterrupted(result)) return;
        const shown = worldHomePath(path);
        const threadRef = { environmentId: environment, threadId: thread };
        if (result._tag === "Success") {
          showGitActionResult({
            threadRef,
            type: "success",
            title: m(msg`Kept ${{ path: shown }} on the host`),
          });
          return;
        }
        const error = squashAtomCommandFailure(result);
        showGitActionResult({
          threadRef,
          type: "error",
          title: m(msg`Could not keep ${{ path: shown }} on the host`),
          description: thrownErrorMessage(error, m) ?? String(error),
        });
      },
    );
  };
}

function worldHomeItems(
  home: NonNullable<WorldThreadStatus["home"]>,
  resolve: MessageResolver,
  keep: ((path: string) => void) | null,
): ReadonlyArray<AppBarMenuItem> {
  if (home.changes.length === 0 && home.omitted === 0) return [];
  return [
    {
      id: "world-home",
      title: resolve(msg("Home changes")),
      inline: true,
      items: [
        ...home.changes.map((change): AppBarMenuItem => {
          const path = worldHomePath(change.path);
          const kind = worldHomeChangeKindLabel(change.kind, resolve);
          return keep !== null && worldHomeChangeKeepable(change)
            ? {
                id: `world-home:${change.path}`,
                title: path,
                icon: HOME_CHANGE_ICONS[change.kind],
                items: [
                  {
                    id: `world-home-keep:${change.path}`,
                    title: resolve(msg("Keep on host")),
                    icon: "tray.and.arrow.down",
                    subtitle: resolve(
                      msg`${{ kind }}. Copy this thread's version into the host's home`,
                    ),
                    onPress: () => keep(change.path),
                  },
                ],
              }
            : {
                id: `world-home:${change.path}`,
                title: path,
                icon: HOME_CHANGE_ICONS[change.kind],
                disabled: true,
                subtitle: kind,
                onPress: () => {},
              };
        }),
        ...(home.omitted > 0
          ? [
              {
                id: "world-home-more",
                title: resolve(msg`and ${{ count: home.omitted }} more`),
                disabled: true,
                onPress: () => {},
              },
            ]
          : []),
      ],
    },
  ];
}

/**
 * A thread world's repos, their unpushed work, refused checkouts, its usage, and the home files
 * only it sees until they are kept on the host (patches/worlds.md).
 */
function worldMenu(
  world: WorldThreadStatus,
  currentThreadId: ThreadId | null,
  resolve: MessageResolver,
  keep: ((path: string) => void) | null,
  move: { readonly allowed: boolean; readonly open: () => void } | null,
  openThread: ((threadId: ThreadId) => void) | null,
): AppBarMenu {
  const usage =
    world.usage === undefined ? null : worldUsageLabels(world.usage, formatBytes, resolve);
  const enterCommand = world.slug === undefined ? null : worldEnterCommand(world.path);
  const members = world.threads ?? [];
  const headerTitle =
    world.slug !== undefined
      ? world.worker !== undefined
        ? `${world.slug} · ${world.worker}`
        : world.slug
      : world.path;
  return {
    title:
      world.slug !== undefined
        ? resolve(msg({ context: "a collaborative Task World directory" })`Task World`)
        : resolve(msg({ context: "a thread's isolated checkout" })`World`),
    icon: "globe",
    separateBackground: false,
    items: [
      {
        id: "world-status",
        title: headerTitle,
        icon: "globe",
        disabled: true,
        subtitle: worldSummary(world, resolve),
        onPress: () => {},
      },
      ...(enterCommand === null
        ? []
        : [
            {
              id: "world-enter",
              title: enterCommand,
              icon: "terminal",
              subtitle: resolve(msg("Copy shell command")),
              onPress: () => copyTextWithHaptic(enterCommand, { target: "world enter command" }),
            },
          ]),
      // Fork (patches/capsules.md): the thread moves to another host between turns.
      ...(move === null
        ? []
        : [
            {
              id: "world-move",
              title: resolve(msg("Move to…")),
              icon: "arrow.left.arrow.right",
              disabled: !move.allowed,
              onPress: move.open,
            },
          ]),
      ...(usage === null
        ? []
        : [
            {
              id: "world-usage",
              title: usage.memory,
              icon: "memorychip",
              disabled: true,
              ...(usage.detail === null ? {} : { subtitle: usage.detail }),
              onPress: () => {},
            },
          ]),
      ...(world.address === undefined
        ? []
        : [
            {
              id: "world-address",
              title: worldServersLabel(world.address, resolve),
              icon: "network",
              disabled: true,
              onPress: () => {},
            },
          ]),
      ...world.repos.map((repo) => {
        const work = worldRepoWork(repo, resolve);
        const worktrees = worldRepoWorktreesLabel(repo.worktrees, resolve);
        const subtitleParts = [
          work ??
            (repo.checkedOut
              ? resolve(msg("Checked out, every remote has it"))
              : resolve(msg("Read only"))),
          worktrees,
        ].filter((part): part is string => part !== null);
        return {
          id: `world-repo:${repo.repo}`,
          title: worldRepoName(repo),
          icon: repo.checkedOut ? "folder.fill" : "folder",
          disabled: true,
          subtitle: subtitleParts.join(" · "),
          onPress: () => {},
        };
      }),
      ...(members.length > 1
        ? [
            {
              id: "world-threads",
              title: resolve(msg("Collaborating threads")),
              inline: true,
              items: members.map((member): AppBarMenuItem => {
                const isCurrent = currentThreadId !== null && member.threadId === currentThreadId;
                const detail = [
                  isCurrent ? resolve(msg("This thread")) : null,
                  member.worker !== undefined ? member.worker : resolve(msg("Lead")),
                ]
                  .filter((part): part is string => part !== null)
                  .join(" · ");
                return {
                  id: `world-thread:${member.threadId}`,
                  title: member.title,
                  icon: "person.2",
                  disabled: isCurrent || openThread === null,
                  subtitle: detail,
                  onPress: () => openThread?.(member.threadId),
                };
              }),
            },
          ]
        : []),
      ...world.refusals.slice(0, 3).map((refusal) => ({
        id: `world-refusal:${refusal.at}:${refusal.repo}`,
        title: resolve(msg("Checkout refused")),
        icon: "exclamationmark.triangle",
        disabled: true,
        subtitle: worldRefusalLabel(refusal, resolve),
        onPress: () => {},
      })),
      ...(world.home === undefined ? [] : worldHomeItems(world.home, resolve, keep)),
    ],
  };
}

/** The thread's git menu, shared by the thread bar and Review. */
export function useThreadGitMenuDefinition(props: ThreadGitMenuProps): AppBarMenu | null {
  const model = useThreadGitControlModel(props);
  const gt = useGT();
  const messages = useMessages();
  const keepWorldHomeFile = useKeepWorldHomeFile(props.environmentId, props.threadId);
  const navigation = useNavigation();
  const openLinkedThread = useOpenLinkedThread();
  const environmentId = EnvironmentId.make(String(props.environmentId));
  const canMove = useAtomValue(threadMoves.move.permissionAtom(environmentId));
  if (props.gitStatus?.world !== undefined) {
    const currentThreadId =
      props.hasThread === false || String(props.threadId).length === 0
        ? null
        : ThreadId.make(String(props.threadId));
    return worldMenu(
      props.gitStatus.world,
      currentThreadId,
      messages,
      props.hasThread === false ? null : keepWorldHomeFile,
      props.hasThread === false
        ? null
        : {
            allowed: canMove,
            open: () =>
              navigation.navigate("ThreadMove", {
                environmentId,
                threadId: ThreadId.make(String(props.threadId)),
              }),
          },
      (targetThreadId) =>
        openLinkedThread({
          environmentId: String(environmentId),
          threadId: String(targetThreadId),
        }),
    );
  }
  // A plain folder that tracks repositories has no branch of its own; its turns still have diffs.
  const repositoriesOnly = !model.isRepo && props.tracksRepositories === true;
  const linkedPrPlan = selectInlineLinkedPullRequests(
    model.linkedPullRequests,
    props.gitStatus?.pr?.state === "open" ? props.gitStatus.pr.url : null,
    model.quickAction.kind,
  );
  const linkedPrTerm = changeRequestTermKind(
    linkedPrPlan.inline[0]
      ? (
          sourceControlClients.findByChangeRequestUrl(linkedPrPlan.inline[0].link.url) ??
          sourceControlClients.get(undefined)
        ).changeRequest
      : sourceControlClients.get(props.gitStatus?.sourceControlProvider?.kind).changeRequest,
  );
  const linkedPrItems: AppBarMenuItem[] = [
    ...linkedPrPlan.inline.map((line) => ({
      id: `git-linked-pr-${threadPullRequestKeyOf(line.link)}`,
      title: linkedPullRequestMenuTitle(line.link),
      icon: linkedPullRequestMenuIcon(line.link),
      subtitle: linkedPullRequestMenuSubtitle(line.link, messages),
      onPress: () => {
        void model.openLinkedPullRequest(line.link);
      },
    })),
    ...(linkedPrPlan.hasOverflow
      ? [
          {
            id: "git-linked-prs-all",
            title: gt`${select(
              { term: linkedPrTerm },
              {
                mr: "Linked merge requests",
                cr: "Linked change requests",
                other: "Linked pull requests",
              },
            )}`,
            icon: PullRequestGlyph.stack,
            subtitle: gt`${{ open: linkedPrPlan.openCount }} open · ${{ linked: linkedPrPlan.totalCount }} linked`,
            onPress: model.openAllLinkedPullRequests,
          },
        ]
      : []),
  ];
  return {
    title: gt`Git controls`,
    icon: "point.topleft.down.curvedto.point.bottomright.up",
    separateBackground: false,
    items: [
      ...(repositoriesOnly
        ? // A worktree thread of such a folder still has a branch: its repositories are on it.
          props.currentBranch === null
          ? []
          : [
              {
                id: "git-status",
                title: compactBranchLabel(props.currentBranch),
                icon: "point.topleft.down.curvedto.point.bottomright.up",
                disabled: true,
                subtitle: gt`Repository worktrees`,
                onPress: () => {},
              },
            ]
        : [
            {
              id: "git-status",
              title: model.statusTitle,
              icon: "point.topleft.down.curvedto.point.bottomright.up",
              disabled: true,
              subtitle: model.statusSubtitle,
              onPress: () => {},
            },
          ]),
      ...(linkedPrItems.length > 0
        ? [
            {
              id: "git-linked-prs",
              inline: true,
              items: linkedPrItems,
            },
          ]
        : []),
      // The quick action runs Git's stacked actions, which do not apply to a jj stack.
      ...(!repositoriesOnly && !model.isJj && !linkedPrPlan.quickActionDuplicatesLinkedPr
        ? [
            {
              id: "git-quick-action",
              title: model.quickAction.label,
              icon: model.quickActionIcon,
              disabled: model.quickAction.disabled,
              subtitle: model.quickActionHint ?? undefined,
              onPress: () => {
                void model.runQuickAction();
              },
            },
          ]
        : []),
      {
        id: "git-review",
        title: gt`Review changes`,
        icon: "text.bubble",
        disabled: !(model.isRepo || repositoriesOnly) || props.hasThread === false,
        subtitle:
          props.hasThread === false
            ? gt`Available after the first message`
            : repositoriesOnly
              ? gt`Turn diffs`
              : gt`Turn diffs and worktree changes`,
        onPress: model.openReview,
      },
      ...(props.onMergeBack
        ? [
            {
              id: "git-merge-back",
              title: gt`Merge back to source`,
              icon: PullRequestGlyph.merged,
              subtitle: gt`Bring this thread's latest turn into its source`,
              onPress: props.onMergeBack,
            },
          ]
        : []),
      {
        id: "git-more",
        title: gt({ context: "menu item that opens more git actions" })`More`,
        icon: "ellipsis",
        disabled: props.hasThread === false,
        subtitle:
          props.hasThread === false
            ? gt`Available after the first message`
            : model.isJj
              ? gt`Commit, push, pull request`
              : repositoriesOnly
                ? gt`Repositories`
                : props.tracksRepositories === true
                  ? gt`Commit, branches, repositories`
                  : gt`Commit, files, branches`,
        onPress: model.openGitInspector,
      },
    ],
  };
}
