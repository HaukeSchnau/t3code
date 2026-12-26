import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMessages, T, useGT, mSource, msg } from "gt-react";
import { FolderXIcon, EllipsisIcon, FolderMinusIcon, FolderOpenIcon } from "lucide-react";
import { useState } from "react";
import { projectEnvironment } from "../../state/projects";
import {
  closeThreadWorkspaceDialog,
  openThreadWorkspaceDialog,
  threadWorkspaceDialogAtom,
} from "../../state/threadWorkspace";
import { useAtomCommand } from "../../state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { ThreadProjectPicker } from "./ThreadProjectPicker";
import type { MessageResolver } from "../../i18n/messages";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { MiddleTruncate } from "../ui/middle-truncate";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** The thread's workspace folder is gone: what it was, and the ways back. */
export function missingWorkspaceBannerItem(
  input: {
    readonly thread: ScopedThreadRef;
    readonly path: string;
    readonly changeProject: boolean;
    readonly canMove: boolean;
    readonly canLeaveProject: boolean;
    readonly checking: boolean;
    readonly onCheck: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const chooseFolder = () =>
    openThreadWorkspaceDialog(
      input.thread,
      input.changeProject ? "project-directory" : "directory",
    );
  const continueWithoutProject = () => openThreadWorkspaceDialog(input.thread, "scratch");
  const chooseFolderLabel = input.changeProject ? (
    <T>Change project folder</T>
  ) : (
    <T>Choose folder</T>
  );
  const moreLabel = resolve(msg("More actions"));
  return {
    id: `missing-workspace:${input.thread.threadId}`,
    variant: "warning",
    icon: <FolderXIcon />,
    title: <T>Workspace folder missing</T>,
    // The path's end names the missing folder, so the start gives way. Too narrow for that end
    // to fit, the path moves into the details popover.
    description: (
      <SharedTooltipTrigger
        render={<span className="flex min-w-0 font-mono @max-[30rem]:sr-only" />}
        label={input.path}
        side="top"
      >
        <MiddleTruncate value={input.path} showTitle={false} />
      </SharedTooltipTrigger>
    ),
    // Below the width where three actions fit beside the path's end, the two moves fold into a menu.
    actions: (
      <>
        {input.canMove ? (
          <>
            <Button
              size="xs"
              variant="ghost-muted"
              className="@max-3xl:hidden"
              onClick={chooseFolder}
            >
              {chooseFolderLabel}
            </Button>
            {input.canLeaveProject ? (
              <Button
                size="xs"
                variant="ghost-muted"
                className="@max-3xl:hidden"
                onClick={continueWithoutProject}
              >
                <T>Continue without project</T>
              </Button>
            ) : null}
          </>
        ) : null}
        <Button size="xs" variant="ghost-muted" disabled={input.checking} onClick={input.onCheck}>
          {input.checking ? resolve(msg("Checking…")) : resolve(msg("Check again"))}
        </Button>
        {input.canMove ? (
          <Menu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={moreLabel}
                        className="@3xl:hidden"
                      />
                    }
                  />
                }
              >
                <EllipsisIcon />
              </TooltipTrigger>
              <TooltipPopup>{moreLabel}</TooltipPopup>
            </Tooltip>
            <MenuPopup side="top" align="end">
              <MenuItem onClick={chooseFolder}>
                <FolderOpenIcon />
                <MenuItemLabel>{chooseFolderLabel}</MenuItemLabel>
              </MenuItem>
              {input.canLeaveProject ? (
                <MenuItem onClick={continueWithoutProject}>
                  <FolderMinusIcon />
                  <MenuItemLabel>
                    <T>Continue without project</T>
                  </MenuItemLabel>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : null}
      </>
    ),
  };
}

export function ThreadWorkspaceDialogHost() {
  const request = useAtomValue(threadWorkspaceDialogAtom);
  if (request === null) return null;
  const close = () => closeThreadWorkspaceDialog(request);
  return (
    // The key is on the window wrapper: a request that replaces another opens in its own window.
    <DialogWindow key={request.id} onWindowClosed={close}>
      {request.mode === "project" ? (
        <ThreadProjectPicker request={request} onClose={close} />
      ) : (
        <ContinueWithoutProjectDialog thread={request.thread} onClose={close} />
      )}
    </DialogWindow>
  );
}

function ContinueWithoutProjectDialog(props: {
  readonly thread: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const { thread, onClose } = props;
  const gt = useGT();
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    const result = await move({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, target: { type: "scratch" } },
    });
    setPending(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not change the workspace.`,
      );
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Thread workspace updated`,
    });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogPopup showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            <T>Continue without project</T>
          </DialogTitle>
          <DialogDescription>
            <T>This thread will continue in an empty folder. Its conversation stays here.</T>
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <DialogPanel>
            <p role="alert" className="text-body text-destructive-foreground">
              {error}
            </p>
          </DialogPanel>
        ) : null}
        <DialogFooter>
          <Button variant="secondary" onClick={onClose} disabled={pending}>
            <T>Cancel</T>
          </Button>
          <Button onClick={() => void submit()} disabled={pending}>
            {pending ? <T>Saving…</T> : <T>Continue</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
