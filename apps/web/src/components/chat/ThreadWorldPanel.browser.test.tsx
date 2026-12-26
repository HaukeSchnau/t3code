import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { WorldId, type WorldListItem, type WorldThreadStatus } from "@t3tools/contracts/world";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { TaskWorldPickerContent } from "./TaskWorldPicker";
import { ThreadWorldPanelContent } from "./ThreadWorldPanel";

it("renders Task World metadata, copies world enter command, and opens collaborating threads", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const onOpenThread = vi.fn();

  const world: WorldThreadStatus = {
    world: "schnau",
    path: "/home/u/worlds/schnau/fix-login",
    slug: "fix-login",
    worker: "worker-1",
    available: true,
    repos: [
      {
        repo: "git.schnau.dev/schnau/t3code",
        dir: "t3code",
        checkedOut: true,
        dirty: 2,
        commits: 1,
        branches: [],
        worktrees: ["lead", "worker-1"],
        lostOnTeardown: true,
      },
    ],
    threads: [
      { threadId: ThreadId.make("thread-lead"), title: "Fix login flow" },
      {
        threadId: ThreadId.make("thread-worker"),
        title: "Verify auth tests",
        worker: "worker-1",
      },
    ],
    refusals: [],
  };

  await using _screen = await render(
    <ThreadWorldPanelContent
      world={world}
      threadId={ThreadId.make("thread-worker")}
      canKeep={false}
      keepingPath={null}
      onKeep={async () => {}}
      onOpenThread={onOpenThread}
    />,
  );

  await expect.element(page.getByText("Task World")).toBeVisible();
  await expect.element(page.getByText("fix-login")).toBeVisible();
  await expect.element(page.getByText("world enter /home/u/worlds/schnau/fix-login")).toBeVisible();
  await expect.element(page.getByText("2 worktrees")).toBeVisible();
  await expect.element(page.getByText("Fix login flow")).toBeVisible();
  await expect.element(page.getByText("Verify auth tests")).toBeVisible();
  await expect.element(page.getByText("Home changes")).not.toBeInTheDocument();

  await page
    .getByRole("button", { name: "Copy world enter /home/u/worlds/schnau/fix-login" })
    .click();
  expect(writeText).toHaveBeenCalledWith("world enter /home/u/worlds/schnau/fix-login");

  await page.getByRole("button", { name: "Open" }).click();
  expect(onOpenThread).toHaveBeenCalledWith(ThreadId.make("thread-lead"));
});

it("lets a draft thread stay on New Task World or join an existing Task World", async () => {
  const worlds: ReadonlyArray<WorldListItem> = [
    {
      slug: "fix-login",
      area: WorldId.make("schnau"),
      path: "/home/u/worlds/schnau/fix-login",
      repos: [{ name: "git.schnau.dev/schnau/t3code", dir: "t3code" }],
      threadCount: 2,
    },
  ];
  const onSelect = vi.fn();

  await using screen = await render(
    <TaskWorldPickerContent
      worlds={worlds}
      selectedWorktreePath={null}
      onSelectWorktreePath={onSelect}
    />,
  );

  await expect.element(page.getByText("New Task World")).toBeVisible();
  await expect.element(page.getByText("fix-login")).toBeVisible();
  await expect.element(page.getByText("1 repo")).toBeVisible();
  await expect.element(page.getByText("2 threads")).toBeVisible();

  await page.getByRole("button", { name: "Join" }).click();
  expect(onSelect).toHaveBeenCalledWith("/home/u/worlds/schnau/fix-login");

  await screen.rerender(
    <TaskWorldPickerContent
      worlds={worlds}
      selectedWorktreePath="/home/u/worlds/schnau/fix-login"
      onSelectWorktreePath={onSelect}
    />,
  );

  await page.getByRole("button", { name: "Use" }).click();
  expect(onSelect).toHaveBeenCalledWith(null);

  // Keeps the reset action visible even when worlds list is empty while a path is still selected.
  await screen.rerender(
    <TaskWorldPickerContent
      worlds={[]}
      selectedWorktreePath="/home/u/worlds/schnau/fix-login"
      onSelectWorktreePath={onSelect}
    />,
  );
  await expect.element(page.getByText("New Task World")).toBeVisible();
  await page.getByRole("button", { name: "Use" }).click();
  expect(onSelect).toHaveBeenCalledTimes(3);

  // Disables controls when envLocked.
  await screen.rerender(
    <TaskWorldPickerContent
      worlds={worlds}
      selectedWorktreePath={null}
      disabled
      onSelectWorktreePath={onSelect}
    />,
  );
  await expect.element(page.getByRole("button", { name: "Join" })).toBeDisabled();
});
