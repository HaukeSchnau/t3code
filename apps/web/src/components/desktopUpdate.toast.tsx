import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { type M, getMessages, msg, T, Var } from "gt-react";
import { ArrowRightIcon, DownloadIcon } from "lucide-react";
import {
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateReleaseUrl,
} from "./desktopUpdate.logic";
import { toastManager } from "./ui/toast";
import { stackedThreadToast } from "./ui/toastHelpers";

type DesktopUpdateShell = Pick<DesktopBridge, "openExternal">;

export async function openDesktopUpdateReleaseNotes(
  shell: DesktopUpdateShell | undefined,
  releaseUrl: string,
): Promise<void> {
  try {
    if (shell && (await shell.openExternal(releaseUrl))) return;
  } catch {}
  toastManager.add({
    type: "error",
    title: (await getMessages())(msg("Unable to open release notes")),
  });
}

function ReleaseNotesLink({
  shell,
  releaseUrl,
}: {
  shell: DesktopUpdateShell;
  releaseUrl: string;
}) {
  return (
    <button
      className="ml-2 inline cursor-pointer text-muted-foreground underline decoration-dotted underline-offset-4 transition-colors hover:text-foreground"
      onClick={() => {
        void openDesktopUpdateReleaseNotes(shell, releaseUrl);
      }}
      type="button"
    >
      <T>Release notes</T>
      <ArrowRightIcon
        aria-hidden
        className="ml-1 inline size-3 -rotate-45 align-[-0.125em]"
        strokeWidth={2.25}
      />
    </button>
  );
}

export function showDesktopUpdateDownloadedToast(
  shell: DesktopUpdateShell,
  state: DesktopUpdateState,
  m: M,
  restart?: () => void,
): void {
  const version = getDesktopUpdateDownloadedVersion(state);
  const releaseUrl = getDesktopUpdateReleaseUrl(version);
  toastManager.add(
    stackedThreadToast({
      type: "success",
      title: m(msg("Update downloaded")),
      description: (
        <>
          {version ? (
            <T>
              T3 Code <Var>{version}</Var> is ready. Restart to finish updating.
            </T>
          ) : (
            <T>The update is ready. Restart to finish updating.</T>
          )}
          {releaseUrl ? <ReleaseNotesLink releaseUrl={releaseUrl} shell={shell} /> : null}
        </>
      ),
      ...(restart
        ? {
            actionProps: {
              children: m(msg("Restart now")),
              onClick: restart,
            },
            actionVariant: "secondary" as const,
          }
        : {}),
      data: {
        leadingIcon: (
          <DownloadIcon aria-hidden="true" className="size-[15px] text-success-foreground" />
        ),
      },
    }),
  );
}
