import { act, render, type Screen } from "../../../test/render";
import { RegistryProvider } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS, type StorageCleanupReport } from "@t3tools/contracts/settings";
import { type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  targets: [] as Array<{ environmentId: string; settings: typeof DEFAULT_SERVER_SETTINGS }>,
  run: vi.fn(),
  update: vi.fn(),
  report: null as StorageCleanupReport | null,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const report = Atom.make(() => ({ _tag: "Success", value: state.report, waiting: false }));
  const allowed = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      storageCleanupReport: (() => report) as never,
      runStorageCleanup: {
        ...actual.serverEnvironment.runStorageCleanup,
        permissionAtom: () => allowed,
      },
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.run) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const environments = state.targets.map(({ environmentId, settings }) => ({
      environmentId,
      label: environmentId,
      serverConfig: {
        settings,
        environment: {
          capabilities: {
            storageCleanup: true,
            storageCleanupRun: true,
            settledWorktreeCleanup: true,
            worktreeOnSettle: true,
          },
        },
      },
    }));
    return {
      scope: { kind: "all", environmentIds: environments.map((entry) => entry.environmentId) },
      environment: environments.length === 1 ? environments[0]! : null,
      environments,
      connectedEnvironments: environments,
      targets: state.targets.map((target) => ({
        ...target,
        sources: { worktreeCleanup: "environment" },
      })),
      target: null,
    };
  }) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: () => false,
  useScopedSettingsWriteAllowed: () => true,
  useUpdateScopedSettings: () => state.update,
  useClearScopedSettings: () => vi.fn(),
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsPageContainer: (({ children }: { children: ReactNode }) => children) as never,
  SettingsRow: ({ title, description, status, control, children }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {status && (
        <div
          data-testid={`${title === "Delete old browser artifacts" ? "artifact" : "logs"}-retention-status`}
        >
          {status}
        </div>
      )}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: (() => null) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: vi.fn() } };
});

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

import { AppRouteModal } from "../AppRouteModal";
import { StorageCleanupSections, WorktreeCleanupSection } from "./StorageSettings";

function setup() {
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    storageCleanup: {
      worktreeKeepWhen: "uncommitted-changes",
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeOnSettle: false,
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
      reclaimDatabaseOnStart: false,
    },
    projectSettingsOverrides: {},
  };
  state.targets = ["env-a", "env-b"].map((environmentId) => ({
    environmentId,
    settings: state.settings,
  }));
  state.report = null;
  state.run.mockReset();
  state.update.mockReset();
}

const panel = () => (
  <RegistryProvider>
    <WorktreeCleanupSection />
    <StorageCleanupSections />
  </RegistryProvider>
);

it("previews cleanup on every machine without running it", async () => {
  setup();
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, worktreeOnSettle: true },
  };
  state.targets = state.targets.map((target) => ({ ...target, settings: state.settings }));
  const report: StorageCleanupReport = {
    trigger: "manual",
    dryRun: true,
    startedAt: "2026-12-04T00:00:00.000Z",
    finishedAt: "2026-12-04T00:00:01.000Z",
    entries: [
      {
        kind: "worktree",
        outcome: "removed",
        reason: "Its changes are on a remote",
        path: "/ws/landed",
        projectPath: "/code/app",
        threadId: null,
        threadTitle: "Landed",
        bytes: 1024,
        files: null,
      },
    ],
    counts: { removed: 1, kept: 0, failed: 0 },
    omittedCount: 0,
    bytesFreed: 0,
  };
  state.run.mockResolvedValue({ _tag: "Success", value: report });
  await using screen = await render(panel());

  await userEvent.click(screen.getByRole("button", { name: "Preview", exact: true }));
  expect(state.run.mock.calls.map(([request]) => request)).toEqual([
    { environmentId: "env-a", input: { dryRun: true } },
    { environmentId: "env-b", input: { dryRun: true } },
  ]);
  await userEvent.click(screen.getByText("1 would be removed, 0 kept on every machine"));
  await expect
    .poll(() => screen.container.textContent)
    .toContain("Would remove: Its changes are on a remote");
});

const rule = "Delete old browser artifacts";
const ruleSelect = (screen: Screen) => screen.getByRole("combobox", { name: rule });
async function chooseRetention(screen: Screen, option: string) {
  await userEvent.click(ruleSelect(screen));
  await userEvent.click(page.getByRole("option", { name: option, exact: true }));
}
const daysInput = (screen: Screen) => screen.getByLabelText(`${rule} in days`);
const saves = () => state.update.mock.calls.map(([patch]) => patch.storageCleanup);
const withSavedAge = (days: number) => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, browserArtifactsAfterDays: days },
  };
};

it("saves a newly enabled retention rule only once its age is committed", async () => {
  setup();
  await using screen = await render(panel());
  await chooseRetention(screen, "Custom");
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(ruleSelect(screen)).toHaveTextContent("Custom");
  await expect.element(daysInput(screen)).toHaveFocus();

  await userEvent.fill(daysInput(screen), "30");
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 30 }]);
  await expect.element(daysInput(screen)).toHaveFocus();
  await expect.element(ruleSelect(screen)).toHaveTextContent("Custom");
});

it("saves an untouched first age when focus leaves the row, not when the window loses focus", async () => {
  setup();
  await using screen = await render(panel());
  await chooseRetention(screen, "Custom");
  await expect.element(daysInput(screen)).toHaveFocus();

  // The browser sends this while the field stays the document's active element.
  await act(() =>
    daysInput(screen)
      .element()
      .dispatchEvent(new FocusEvent("focusout", { bubbles: true })),
  );
  await expect.element(ruleSelect(screen)).toHaveTextContent("Custom");
  expect(state.update).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("heading", { name: rule }));
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 8 }]);
  await expect.element(ruleSelect(screen)).toHaveTextContent("Custom");
});

it.each(["", "{Enter}"])(
  "turns a rule back off when its first age is cleared, %s, and focus leaves",
  async (keys) => {
    setup();
    await using screen = await render(panel());
    await chooseRetention(screen, "Custom");
    await expect.element(daysInput(screen)).toHaveFocus();
    await userEvent.fill(daysInput(screen), "");
    // Enter must not leave the default age behind for the next blur to save.
    if (keys) await userEvent.keyboard(keys);
    await userEvent.click(screen.getByRole("heading", { name: rule }));
    await expect.element(ruleSelect(screen)).toHaveTextContent("Off");
    expect(state.update).not.toHaveBeenCalled();
  },
);

it("discards an unsaved edit to a saved retention age on Escape without closing Settings", async () => {
  // The redesign's retention field is a number input: its value reads as a number, and it
  // cannot hold a typed "+", and pasting is the browser's own (main's text field filtered it).
  setup();
  withSavedAge(45);
  await using _screen = await render(
    <RegistryProvider>
      <AppRouteModal label="Settings">
        <StorageCleanupSections />
      </AppRouteModal>
    </RegistryProvider>,
    { router: "/settings/storage" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });
  const input = page.getByLabelText(`${rule} in days`);
  await expect.element(settings).toHaveFocus();

  for (const edit of ["1", ""]) {
    await userEvent.fill(input, edit);
    await userEvent.keyboard("{Escape}");
    await expect.element(settings).toHaveAttribute("data-open");
    await expect.element(input).toHaveValue(45);
    await expect.element(input).toHaveFocus();
    expect(state.update).not.toHaveBeenCalled();
  }

  await userEvent.keyboard("5");
  await expect.element(input).toHaveValue(5);
  await userEvent.keyboard("{Escape}");
  await expect.element(settings).toHaveAttribute("data-open");
  await expect.element(input).toHaveValue(45);
  await expect.element(input).toHaveFocus();
  expect(state.update).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  await expect.element(settings).not.toBeInTheDocument();
  expect(state.update).not.toHaveBeenCalled();
});

it("keeps Settings and the typed age open on an IME Escape", async () => {
  // A preset age shows no days field in the redesign's retention select, so this saves a custom one.
  setup();
  withSavedAge(45);
  await using _screen = await render(
    <RegistryProvider>
      <AppRouteModal label="Settings">
        <StorageCleanupSections />
      </AppRouteModal>
    </RegistryProvider>,
    { router: "/settings/storage" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });
  const input = page.getByLabelText(`${rule} in days`);
  await userEvent.fill(input, "5");

  for (const composition of [
    { isComposing: true, keyCode: 27 },
    { isComposing: false, keyCode: 229 },
  ]) {
    await act(() =>
      input.element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          ...composition,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await expect.element(settings).toHaveAttribute("data-open");
    await expect.element(input).toHaveValue(5);
  }
  expect(state.update).not.toHaveBeenCalled();
});

it("saves a stepped first age only once it is committed", async () => {
  setup();
  await using screen = await render(panel());
  await chooseRetention(screen, "Custom");
  await userEvent.keyboard("{ArrowUp}{ArrowUp}");
  await expect.element(daysInput(screen)).toHaveValue(10);
  expect(state.update).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 10 }]);
});
