import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  buildJjStackView,
  jjBreadcrumbParts,
  type JjStackRow,
  type JjStackView,
} from "@t3tools/client-runtime/state/vcs";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { JjAction } from "@t3tools/contracts/jj";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { AlertTriangleIcon, ChevronDownIcon, EllipsisIcon, LayersIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { cn } from "~/lib/utils";
import { DictatedFieldMic, DictatedTextarea, useDictatedField } from "~/speech/useTextFieldSpeech";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { resolveGitActionResultToastTiming } from "./GitActionsControl.logic";
import {
  JJ_FLAG_DESCRIPTIONS,
  jjActionToast,
  jjRowActions,
  jjStackActions,
} from "./JjStackControl.logic";
import { ComposerControl } from "./chat/ComposerControl";
import { JjThreadWorkDialogPopup } from "./JjThreadWorkDialog";
import { composerFloatingLayerProps, useComposerMenuProps } from "./chat/composerEventScope";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
} from "./chat/threadDetailsPanelStyles";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "./ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { Spinner } from "./ui/spinner";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const UNATTRIBUTED_PREVIEW_COUNT = 6;

type JjDialog =
  | { readonly kind: "describe"; readonly row: JjStackRow }
  | { readonly kind: "commit" }
  | { readonly kind: "bookmark"; readonly row: JjStackRow }
  | { readonly kind: "work" };

interface JjStackControlProps {
  readonly displayMode: "panel" | "toolbar";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly cwd: string;
  /** Opens the diff panel; shown as "View changes" in the stack popover. */
  readonly onOpenChanges?: () => void;
  /** Layout classes from the parent. */
  readonly className?: string;
}

/** The jj stack breadcrumb and the popover that acts on its changes. */
export function JjStackControl({
  displayMode,
  environmentId,
  threadId,
  cwd,
  onOpenChanges,
  className,
}: JjStackControlProps) {
  const gt = useGT();
  const threadRef = scopeThreadRef(environmentId, threadId);
  // Drafts have no server thread yet, so nothing in the stack belongs to them.
  const serverThreadRef = useThreadShell(threadRef) ? threadRef : null;
  const ownerThreadId = serverThreadRef ? threadId : null;
  const status = useEnvironmentQuery(vcsEnvironment.status({ environmentId, input: { cwd } }));
  const actions = useJjActions({ environmentId, cwd, threadId: ownerThreadId, serverThreadRef });
  const composerMenuProps = useComposerMenuProps();
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<{ value: JjDialog; open: boolean; key: number } | null>(
    null,
  );

  const jj = status.data?.jj;
  if (!jj) return null;
  const view = buildJjStackView(jj, ownerThreadId);
  const isPanel = displayMode === "panel";
  const floatingLayerProps = isPanel ? {} : composerFloatingLayerProps;

  const openDialog = (value: JjDialog) => {
    setOpen(false);
    setDialog((previous) => ({ value, open: true, key: (previous?.key ?? 0) + 1 }));
  };
  const closeDialog = () => setDialog((previous) => previous && { ...previous, open: false });

  const breadcrumb = jjBreadcrumbParts(view).join(" › ");
  const conflictIndicator =
    view.conflictCount > 0 ? (
      <AlertTriangleIcon
        aria-label={gt`${plural({ count: view.conflictCount }, { one: part`${{ count: view.conflictCount }} change has conflicts`, other: part`${{ count: view.conflictCount }} changes have conflicts` })}`}
        className={cn("shrink-0 text-warning", isPanel ? "size-4" : "size-3")}
      />
    ) : null;

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) actions.refresh();
        }}
      >
        <div
          className={cn(
            "flex min-w-0",
            isPanel ? "w-full flex-col items-stretch" : "items-center",
            className,
          )}
        >
          {isPanel ? (
            <PopoverTrigger
              render={<ThreadDetailsControl part="row" />}
              className="min-w-0 max-w-full"
            >
              <LayersIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <ComposerContextLabel displayMode="panel">{breadcrumb}</ComposerContextLabel>
              {conflictIndicator}
              <span data-slot="select-icon">
                <ChevronDownIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
              </span>
            </PopoverTrigger>
          ) : (
            <PopoverTrigger render={<ComposerControl size="xs" />} className="min-w-0 max-w-full">
              <LayersIcon className="size-3 shrink-0 opacity-70" />
              <ComposerContextLabel>{breadcrumb}</ComposerContextLabel>
              {conflictIndicator}
              <ChevronDownIcon className="size-3 shrink-0 opacity-50" />
            </PopoverTrigger>
          )}
        </div>
        <PopoverPopup
          width="lg"
          padding="compact"
          side={isPanel ? "bottom" : "top"}
          align={isPanel ? "start" : "end"}
          {...(isPanel ? {} : composerMenuProps)}
        >
          <JjStackPopoverBody
            view={view}
            hasTrunk={jj.trunk !== null}
            canAssign={ownerThreadId !== null}
            pending={actions.pending}
            floatingLayerProps={floatingLayerProps}
            onRun={(action) => void actions.run(action)}
            onAssign={(paths) => void actions.assign(paths)}
            onDialog={openDialog}
            {...(onOpenChanges
              ? {
                  onOpenChanges: () => {
                    setOpen(false);
                    onOpenChanges();
                  },
                }
              : {})}
          />
        </PopoverPopup>
      </Popover>
      <Dialog
        open={dialog?.open ?? false}
        onOpenChange={(next) => {
          if (!next) closeDialog();
        }}
      >
        {dialog?.value.kind === "work" && ownerThreadId !== null ? (
          <JjThreadWorkDialogPopup
            key={dialog.key}
            environmentId={environmentId}
            threadId={ownerThreadId}
          />
        ) : dialog && dialog.value.kind !== "work" ? (
          <JjDialogPopup
            key={dialog.key}
            environmentId={environmentId}
            open={dialog.open}
            dialog={dialog.value}
            onCancel={closeDialog}
            onSubmit={(action) => {
              closeDialog();
              void actions.run(action);
            }}
          />
        ) : null}
      </Dialog>
    </>
  );
}

function useJjActions(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly threadId: ThreadId | null;
  readonly serverThreadRef: ScopedThreadRef | null;
}) {
  const { environmentId, cwd, threadId, serverThreadRef } = input;
  const resolve = useMessages();
  const runAction = useAtomCommand(vcsEnvironment.jjRunAction, { reportFailure: false });
  const assignPaths = useAtomCommand(vcsEnvironment.jjAssignPaths, { reportFailure: false });
  const refreshStatus = useAtomCommand(vcsEnvironment.refreshStatus, { reportFailure: false });
  const openPrLink = useOpenPrLink(serverThreadRef ?? undefined);
  const [pending, setPending] = useState(false);
  const toastData = serverThreadRef ? { threadRef: serverThreadRef } : undefined;
  const refresh = () => void refreshStatus({ environmentId, input: { cwd } });

  const reportFailure = (cause: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: resolve(msg("jj action failed")),
        description: cause instanceof Error ? cause.message : resolve(msg("An error occurred.")),
        timeout: resolveGitActionResultToastTiming("error").timeout,
        ...(toastData ? { data: toastData } : {}),
      }),
    );
  };

  const successToastOptions = () => {
    const timing = resolveGitActionResultToastTiming("success");
    return {
      timeout: timing.timeout,
      data: {
        ...toastData,
        ...(timing.dismissAfterVisibleMs !== null
          ? { dismissAfterVisibleMs: timing.dismissAfterVisibleMs }
          : {}),
      },
    };
  };

  const run = async (action: JjAction) => {
    setPending(true);
    const result = await runAction({
      environmentId,
      input: { cwd, action, ...(threadId ? { threadId } : {}) },
    });
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) reportFailure(squashAtomCommandFailure(result));
      return;
    }
    const toast = jjActionToast(result.value, resolve);
    const pullRequestUrl = result.value.pullRequestUrl;
    if (!pullRequestUrl) {
      toastManager.add({ ...toast, ...successToastOptions() });
      return;
    }
    const toastId = toastManager.add(
      stackedThreadToast({
        ...toast,
        ...successToastOptions(),
        actionProps: {
          children: resolve(msg({ context: "verb, opens the pull request" })`Open`),
          onClick: (event) => {
            toastManager.close(toastId);
            openPrLink(event, pullRequestUrl);
          },
        },
      }),
    );
  };

  const assign = async (paths: ReadonlyArray<string>) => {
    if (threadId === null) return;
    setPending(true);
    const result = await assignPaths({ environmentId, input: { cwd, paths, threadId } });
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) reportFailure(squashAtomCommandFailure(result));
      return;
    }
    // Assigning records ownership only, so the server does not refresh status on its own.
    refresh();
    const count = result.value.assigned;
    toastManager.add({
      type: "success",
      title: resolve(
        msg`${plural({ count }, { one: part`Assigned ${{ count }} file to this thread`, other: part`Assigned ${{ count }} files to this thread` })}`,
      ),
      ...successToastOptions(),
    });
  };

  return { pending, run, assign, refresh };
}

interface JjStackPopoverBodyProps {
  readonly view: JjStackView;
  readonly hasTrunk: boolean;
  readonly canAssign: boolean;
  readonly pending: boolean;
  readonly floatingLayerProps: Partial<typeof composerFloatingLayerProps>;
  readonly onRun: (action: JjAction) => void;
  readonly onAssign: (paths: ReadonlyArray<string>) => void;
  readonly onDialog: (dialog: JjDialog) => void;
  readonly onOpenChanges?: () => void;
}

function JjStackPopoverBody(props: JjStackPopoverBodyProps) {
  const { view, pending } = props;
  const gt = useGT();
  const messages = useMessages();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-h-5 items-center gap-2 px-1">
        <p className="min-w-0 flex-1 truncate text-meta text-muted-foreground">
          <T>
            Stack on <Var>{view.base}</Var>
          </T>
        </p>
        {view.conflictCount > 0 ? (
          <Badge variant="warning" size="sm">
            {gt`${plural({ count: view.conflictCount }, { one: part`${{ count: view.conflictCount }} conflict`, other: part`${{ count: view.conflictCount }} conflicts` })}`}
          </Badge>
        ) : null}
        {pending ? <Spinner size="sm" tone="muted" /> : null}
      </div>
      {view.rows.length === 0 ? (
        <p className="px-1 text-body text-muted-foreground">
          <T>
            No changes above <Var>{view.base}</Var>.
          </T>
        </p>
      ) : (
        <ul className="flex flex-col">
          {view.rows.map((row) => (
            <JjStackRowItem key={row.changeId} row={row} {...props} />
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-1 border-t border-divider px-1 pt-2">
        {props.onOpenChanges ? (
          <Button size="xs" variant="secondary" onClick={props.onOpenChanges}>
            <T>View changes</T>
          </Button>
        ) : null}
        {props.canAssign ? (
          <Button size="xs" variant="secondary" onClick={() => props.onDialog({ kind: "work" })}>
            <T>Work in other repositories</T>
          </Button>
        ) : null}
        {jjStackActions(view, props.hasTrunk, messages).map(({ label, action, disabled }) => (
          <Button
            key={label}
            size="xs"
            variant="secondary"
            disabled={pending || disabled}
            onClick={() => props.onRun(action)}
          >
            {label}
          </Button>
        ))}
      </div>
    </div>
  );
}

function JjStackRowItem({
  row,
  view,
  canAssign,
  pending,
  floatingLayerProps,
  onRun,
  onAssign,
  onDialog,
}: JjStackPopoverBodyProps & { readonly row: JjStackRow }) {
  const gt = useGT();
  const m = useMessages();
  const rowActions = jjRowActions(view, row);
  const showUnattributed = row.workingCopy && view.unattributed.length > 0;
  const hiddenUnattributed = view.unattributed.length - UNATTRIBUTED_PREVIEW_COUNT;
  return (
    <li
      className={cn(
        "flex items-start gap-2 px-1 py-1.5",
        row.ownership === "other-thread" && "opacity-60",
      )}
    >
      <span
        aria-hidden="true"
        className="w-3 shrink-0 text-center font-mono text-meta leading-5 text-muted-foreground"
      >
        {row.workingCopy ? "@" : "○"}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p
          className={cn(
            "truncate text-body leading-5",
            row.undescribed && "italic text-muted-foreground",
          )}
        >
          {row.title}
        </p>
        <div className="flex flex-wrap items-center gap-1">
          <code className="font-mono text-meta text-muted-foreground">{row.shortChangeId}</code>
          {row.empty ? (
            <span className="text-meta text-muted-foreground">
              <T context="a jj change with no file changes">empty</T>
            </span>
          ) : null}
          {row.turnLabel ? (
            <Badge variant="secondary" size="sm">
              {row.turnLabel}
            </Badge>
          ) : null}
          {row.bookmarks.map((bookmark) => (
            <Tooltip key={bookmark}>
              <TooltipTrigger
                render={<Badge variant={row.pushed ? "outline" : "info"} size="sm" />}
              >
                {row.pushed ? bookmark : `${bookmark} ↑`}
              </TooltipTrigger>
              <TooltipPopup>
                {row.pushed
                  ? gt({ context: "a bookmark that is on its remote" })`Pushed`
                  : gt`Not pushed yet`}
              </TooltipPopup>
            </Tooltip>
          ))}
          {row.conflict ? (
            <Badge variant="error" size="sm">
              <T context="a jj change with conflicts">conflict</T>
            </Badge>
          ) : null}
          {row.flags.map((flag) => (
            <Tooltip key={flag}>
              <TooltipTrigger render={<Badge variant="warning" size="sm" />}>{flag}</TooltipTrigger>
              <TooltipPopup>{m(JJ_FLAG_DESCRIPTIONS[flag])}</TooltipPopup>
            </Tooltip>
          ))}
        </div>
        {showUnattributed ? (
          <div className="flex flex-col gap-1 pt-1">
            <p className="text-meta text-muted-foreground">
              {gt`${plural({ count: view.unattributed.length }, { "=1": part`No turn claimed this file:`, other: part`No turn claimed these ${{ count: view.unattributed.length }} files:` })}`}
            </p>
            <ul className="flex flex-col">
              {view.unattributed.slice(0, UNATTRIBUTED_PREVIEW_COUNT).map((path) => (
                <li key={path} className="truncate font-mono text-meta">
                  {path}
                </li>
              ))}
            </ul>
            {hiddenUnattributed > 0 ? (
              <p className="text-meta text-muted-foreground">
                <T>
                  and <Var>{hiddenUnattributed}</Var> more
                </T>
              </p>
            ) : null}
            {canAssign ? (
              <Button
                size="xs"
                variant="secondary"
                className="self-start"
                disabled={pending}
                onClick={() => onAssign(view.unattributed)}
              >
                <T>Assign to this thread</T>
              </Button>
            ) : null}
          </div>
        ) : null}
        {row.workingCopy && !row.empty ? (
          <Button
            size="xs"
            variant="secondary"
            className="self-start"
            disabled={pending}
            onClick={() => onDialog({ kind: "commit" })}
          >
            <T context="verb, opens the jj commit dialog">Commit…</T>
          </Button>
        ) : null}
      </div>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-micro"
              variant="ghost"
              aria-label={gt`Actions for ${{ change: row.shortChangeId }}`}
              disabled={pending}
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end" {...floatingLayerProps}>
          <MenuItem onClick={() => onDialog({ kind: "describe", row })}>
            <T context="verb, opens the jj describe dialog">Describe…</T>
          </MenuItem>
          <MenuItem
            disabled={!rowActions.squash}
            onClick={() => onRun({ _tag: "squash", changeId: row.changeId })}
          >
            <T>Squash into parent</T>
          </MenuItem>
          {rowActions.edit ? (
            <MenuItem onClick={() => onRun({ _tag: "edit", changeId: row.changeId })}>
              <T context="verb, jj edit">Edit</T>
            </MenuItem>
          ) : null}
          <MenuItem onClick={() => onDialog({ kind: "bookmark", row })}>
            <T context="verb, opens the jj bookmark dialog">Bookmark…</T>
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            variant="destructive"
            onClick={() => onRun({ _tag: "abandon", changeId: row.changeId })}
          >
            <T context="verb, jj abandon">Abandon</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </li>
  );
}

function JjDialogPopup({
  environmentId,
  open,
  dialog,
  onCancel,
  onSubmit,
}: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly dialog: Exclude<JjDialog, { readonly kind: "work" }>;
  readonly onCancel: () => void;
  readonly onSubmit: (action: JjAction) => void;
}) {
  const gt = useGT();
  const [text, setText] = useState("");
  const value = text.trim();
  const draftId = useId();
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const { speech, submit } = useDictatedField({
    environmentId,
    ownerKey: JSON.stringify(["jj-message", environmentId, draftId]),
    text,
    textareaRef: messageRef,
    onTextChange: setText,
    onSubmit: (spoken) => {
      const trimmed = spoken.trim();
      const message = trimmed.length > 0 ? { message: trimmed } : {};
      if (dialog.kind === "commit") onSubmit({ _tag: "commit", ...message });
      else if (dialog.kind === "describe")
        onSubmit({ _tag: "describe", changeId: dialog.row.changeId, ...message });
    },
    disabled: !open || dialog.kind === "bookmark",
  });

  if (dialog.kind === "bookmark") {
    const { row } = dialog;
    const setBookmark = () => {
      if (value.length > 0) {
        onSubmit({ _tag: "bookmark", operation: "set", name: value, changeId: row.changeId });
      }
    };
    return (
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T context="verb, sets a jj bookmark">
              Bookmark <Var>{row.shortChangeId}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            {row.bookmarks.length > 0
              ? gt`Set a bookmark on this change, or rename or delete one it has.`
              : gt`Set a bookmark on this change.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Input
            aria-label={gt`Bookmark name`}
            placeholder={gt`Bookmark name`}
            autoCapitalize="none"
            spellCheck={false}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") setBookmark();
            }}
          />
          {row.bookmarks.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {row.bookmarks.map((bookmark) => (
                <li key={bookmark} className="flex items-center gap-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-body">{bookmark}</code>
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={value.length === 0 || value === bookmark}
                    onClick={() =>
                      onSubmit({
                        _tag: "bookmark",
                        operation: "rename",
                        name: bookmark,
                        newName: value,
                      })
                    }
                  >
                    <T context="verb">Rename</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    onClick={() =>
                      onSubmit({ _tag: "bookmark", operation: "delete", name: bookmark })
                    }
                  >
                    <T context="verb">Delete</T>
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="secondary" size="sm" onClick={onCancel}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" disabled={value.length === 0} onClick={setBookmark}>
            <T>Set bookmark</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    );
  }

  const copy =
    dialog.kind === "describe"
      ? {
          title: gt`Describe ${{ change: dialog.row.shortChangeId }}`,
          description: gt`Replaces the change's description. Leave it empty and T3 writes one.`,
          submit: gt({ context: "verb, jj describe" })`Describe`,
        }
      : {
          title: gt`Commit the working copy`,
          description: gt`Seals the working copy and starts a new change on top. Leave the message empty and T3 writes one.`,
          submit: gt({ context: "verb, jj commit" })`Commit`,
        };
  return (
    <DialogPopup>
      <DialogHeader>
        <DialogTitle>{copy.title}</DialogTitle>
        <DialogDescription>{copy.description}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <DictatedTextarea
          speech={speech}
          textareaRef={messageRef}
          aria-label={gt({ context: "commit message" })`Message`}
          placeholder={gt`Message (optional)`}
          size="sm"
          value={text}
          onValueChange={setText}
        />
      </DialogPanel>
      <DialogFooter variant="bare">
        {/* One row with Cancel, so the mic adds no line where the footer stacks. */}
        <div className="flex items-center gap-2">
          <DictatedFieldMic speech={speech} />
          <Button className="flex-1" variant="secondary" size="sm" onClick={onCancel}>
            <T>Cancel</T>
          </Button>
        </div>
        <Button size="sm" disabled={speech.preparing} onClick={() => submit()}>
          {copy.submit}
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
}
