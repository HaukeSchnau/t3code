import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useId, useState } from "react";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { threadMoves } from "~/state/threadMoves";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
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
import { Radio, RadioGroup } from "../ui/radio-group";
import { Text } from "../ui/text";
import { threadMoveDialogThreadAtom } from "./threadMoveDialogState";

export function ThreadMoveDialogHost() {
  const threadRef = useAtomValue(threadMoveDialogThreadAtom);
  if (threadRef === null) return null;
  return (
    <ThreadMoveDialog
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
      onClose={() => appAtomRegistry.set(threadMoveDialogThreadAtom, null)}
    />
  );
}

type MoveState =
  | { readonly status: "idle" }
  | { readonly status: "moving" }
  | { readonly status: "failed"; readonly message: string };

/** Picks a linked host for a world thread and starts the move; the header follows its steps. */
function ThreadMoveDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const listId = useId();
  const title = useQuietThreadShell(threadRef)?.title ?? null;
  const query = useEnvironmentQuery(
    threadMoves.targets({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const canMove = useAtomValue(threadMoves.move.permissionAtom(threadRef.environmentId));
  const move = useAtomCommand(threadMoves.move, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [state, setState] = useState<MoveState>({ status: "idle" });

  const blocked = query.data?.blocked ?? null;
  const targets = query.data?.targets ?? [];
  const admissible = targets.filter((target) => target.admissible);
  const only = admissible.length === 1 ? admissible[0]!.environmentId : null;
  const selected = admissible.find((target) => target.environmentId === (picked ?? only)) ?? null;
  const moving = state.status === "moving";

  const start = async () => {
    if (selected === null) return;
    setState({ status: "moving" });
    const result = await move({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, environmentId: selected.environmentId },
    });
    if (result._tag === "Success") {
      onClose();
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setState({ status: "idle" });
      return;
    }
    setState({
      status: "failed",
      message:
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
        gt`Could not move the thread.`,
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !moving) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {title === null ? gt`Move to another host` : gt`Move "${{ title }}" to another host`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Its files, commits, jj changes and home changes go along; running processes, dev
              servers and open terminals stop, and node_modules stays behind.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {blocked !== null ? (
              <Alert variant="warning">
                <TriangleAlertIcon aria-hidden />
                <AlertTitle>{gt`It can't move now`}</AlertTitle>
                <AlertDescription>{blocked}</AlertDescription>
              </Alert>
            ) : null}
            {query.data === null ? (
              <Text tone={query.error === null ? "muted" : "destructive"} render={<p />}>
                {query.error ?? gt`Asking the linked hosts…`}
              </Text>
            ) : targets.length === 0 ? (
              <Text tone="muted" render={<p />}>
                {gt`This host has no full-access link to another host.`}
              </Text>
            ) : (
              <div className="flex flex-col gap-2">
                <Text id={listId} variant="caption" tone="muted">
                  {gt({ context: "label for a list of machines a thread can move to" })`Host`}
                </Text>
                <RadioGroup
                  aria-labelledby={listId}
                  value={selected?.environmentId ?? null}
                  disabled={blocked !== null || moving}
                  onValueChange={(next) => setPicked(next as EnvironmentId)}
                >
                  {targets.map((target) => (
                    <label
                      key={target.environmentId}
                      className={cn(
                        "flex items-center gap-2.5 rounded-row px-2 py-1.5",
                        target.admissible && "cursor-pointer hover:surface-ghost-hover",
                      )}
                    >
                      <Radio
                        value={target.environmentId}
                        disabled={!target.admissible}
                        aria-label={target.label}
                      />
                      <span className="min-w-0 flex-1 truncate">
                        <Text variant="label" tone={target.admissible ? "default" : "muted"}>
                          {target.label}
                        </Text>
                      </span>
                      {target.note === null ? null : (
                        <Text variant="caption" tone="muted" truncate>
                          {target.note}
                        </Text>
                      )}
                    </label>
                  ))}
                </RadioGroup>
              </div>
            )}
            {state.status === "failed" ? (
              <Text tone="destructive" variant="meta" role="alert" render={<p />}>
                {state.message}
              </Text>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={moving}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            onClick={() => void start()}
            disabled={!canMove || blocked !== null || selected === null || moving}
          >
            {moving
              ? gt`Starting the move…`
              : selected === null
                ? gt({ context: "verb, moves a thread to another machine" })`Move`
                : gt`Move to ${{ label: selected.label }}`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
