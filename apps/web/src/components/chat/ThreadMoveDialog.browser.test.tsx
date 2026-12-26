import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadMoveError, type ThreadMoveTargetsResult } from "@t3tools/contracts/capsules";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";

const state = vi.hoisted(() => ({
  targets: null as ThreadMoveTargetsResult | null,
  move: vi.fn(),
}));
vi.mock(import("../../state/threadMoves"), async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    threadMoves: {
      targets: () => Atom.make(null),
      move: { permissionAtom: () => allowed },
    } as never,
    useMovedThreadFollow: () => null,
  };
});
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShell: (() => ({ title: "Fix login redirect" })) as never,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({ data: state.targets, error: null, isPending: false })) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.move) as never,
}));

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { ThreadMoveDialogHost } from "./ThreadMoveDialog";
import { openThreadMoveDialog } from "./threadMoveDialogState";

const environmentId = EnvironmentId.make("srv-2");
const threadId = ThreadId.make("thread");
const devHauke = EnvironmentId.make("dev-hauke");
const srv1 = EnvironmentId.make("srv-1");

async function openDialog(targets: ThreadMoveTargetsResult) {
  state.targets = targets;
  state.move.mockReset();
  const screen = await render(
    <AppAtomRegistryProvider>
      <ThreadMoveDialogHost />
    </AppAtomRegistryProvider>,
  );
  await act(() => openThreadMoveDialog({ environmentId, threadId }));
  return screen;
}

it("shows why a thread can't move and keeps the move off", async () => {
  await using _screen = await openDialog({
    blocked: "a turn is running",
    targets: [{ environmentId: devHauke, label: "dev-hauke", admissible: true, note: null }],
  });
  await expect.element(page.getByText("It can't move now")).toBeVisible();
  await expect.element(page.getByText("a turn is running")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Move to dev-hauke" })).toBeDisabled();
});

it("moves to the picked host, and shows the server's refusal inline", async () => {
  await using _screen = await openDialog({
    blocked: null,
    targets: [
      { environmentId: devHauke, label: "dev-hauke", admissible: true, note: null },
      { environmentId: srv1, label: "srv-1", admissible: true, note: "memory pressure 34%" },
      {
        environmentId: EnvironmentId.make("m1"),
        label: "m1",
        admissible: false,
        note: "doesn't serve the schnau world",
      },
    ],
  });
  await expect.element(page.getByText("doesn't serve the schnau world")).toBeVisible();
  // base-ui draws a radio as a span, so it marks the host that can't take the thread with ARIA.
  await expect
    .element(page.getByRole("radio", { name: "m1", exact: true }))
    .toHaveAttribute("aria-disabled", "true");
  const move = page.getByRole("button", { name: "Move", exact: true });
  await expect.element(move).toBeDisabled();

  state.move.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new ThreadMoveError({ message: "srv-1 refused the thread." }))),
  );
  await page.getByRole("radio", { name: "srv-1", exact: true }).click();
  await page.getByRole("button", { name: "Move to srv-1" }).click();
  expect(state.move).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, environmentId: srv1 },
  });
  await expect
    .element(page.getByRole("alert").getByText("srv-1 refused the thread."))
    .toBeVisible();
  await expect.element(page.getByRole("dialog")).toBeVisible();
});
