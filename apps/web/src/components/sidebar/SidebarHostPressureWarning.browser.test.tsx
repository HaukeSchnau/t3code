import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CALM_HOST_PRESSURE, type HostPressure } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

type Machine = {
  readonly environment: {
    readonly label: string;
    readonly capabilities: { readonly threadHandoffBlocked?: boolean };
  };
  hostPressure: HostPressure;
};
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  disconnected: new Set<string>(),
  presentationsAtom: Symbol("presentationsAtom"),
  shell: null as object | null,
  openHandoff: vi.fn(),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: state.presentationsAtom },
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) =>
      atom === state.presentationsAtom
        ? new Map(
            [...state.configs.keys()].map((id) => [
              id,
              { connection: { phase: state.disconnected.has(id) ? "offline" : "connected" } },
            ]),
          )
        : (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest),
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => state.configs,
  useHostPressures: () =>
    new Map([...state.configs].map(([id, machine]) => [id, machine.hostPressure])),
  useQuietThreadShell: () => state.shell,
}));
vi.mock("../../state/threadHandoff", async () => {
  const { Atom } = await import("effect/reactivity");
  const canMove = Atom.make(true);
  return { canMoveThreadsAtom: () => canMove, openThreadHandoffDialog: state.openHandoff };
});
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: false,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));

function setup(machines: Record<string, Partial<HostPressure>>, disconnected: string[] = []) {
  state.disconnected = new Set(disconnected);
  state.configs = new Map(
    Object.entries(machines).map(([label, pressure]) => [
      EnvironmentId.make(label),
      {
        environment: { label, capabilities: { threadHandoffBlocked: true } },
        hostPressure: {
          ...CALM_HOST_PRESSURE,
          heaviestAgents: [
            {
              threadId: ThreadId.make(`${label}-thread`),
              agent: "codex",
              memoryBytes: 6_000_000_000,
              cpuCores: 2,
            },
          ],
          ...pressure,
        },
      },
    ]),
  );
}

function renderWarning(key?: string) {
  return (
    <SidebarProvider>
      <SidebarMenu>
        <SidebarHostPressureWarning key={key} />
      </SidebarMenu>
    </SidebarProvider>
  );
}

const idleShell = {
  title: "Big build",
  handoff: null,
  runtime: null,
  archivedAt: null,
  pendingBackgroundTasks: [],
};

describe("SidebarHostPressureWarning", () => {
  it("renders a footer icon button with full label and opens details in a popover", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(renderWarning());
    const trigger = screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]");
    expect(screen.container.querySelectorAll("[data-host-pressure]")).toHaveLength(1);
    expect(trigger?.getAttribute("aria-label")).toBe("cups is low on memory");

    await act(() => trigger!.click());
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("cups is low on memory");
    });
  });

  it("stays hidden until the problem clears, then shows its return", async () => {
    using _dismissals = { [Symbol.dispose]: () => localStorage.clear() };
    setup({ cups: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(renderWarning());
    expect(
      screen.container
        .querySelector<HTMLButtonElement>("[data-host-pressure]")
        ?.getAttribute("aria-label"),
    ).toBe("cups is overloaded");
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!.click(),
    );
    const untilClear = await vi.waitFor(() => {
      const button = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Until it clears",
      );
      expect(button).toBeDefined();
      return button!;
    });
    expect(document.body.textContent).toContain("cups is overloaded");
    await act(() => untilClear.click());
    expect(screen.container.querySelector("[data-host-pressure]")).toBeNull();

    setup({ cups: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    // The mocked configs are not reactive, so remount to read the new episode.
    await screen.rerender(renderWarning("returned"));
    expect(
      screen.container
        .querySelector<HTMLButtonElement>("[data-host-pressure]")
        ?.getAttribute("aria-label"),
    ).toBe("cups is overloaded");
  });

  it("offers to move an idle heavy thread to another machine", async () => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, source: {} };
    setup({ cups: { memory: "severe" } });
    await using screen = await render(renderWarning());
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await page.getByRole("button", { name: "Move", exact: true }).click();
    expect(state.openHandoff).toHaveBeenCalledWith({
      environmentId: "cups",
      threadId: "cups-thread",
    });
  });

  it.each([
    ["a follow-up is held after Stop", { source: { handoffBlocked: true } }, true],
    [
      "a subagent still works after the turn",
      { source: {}, pendingBackgroundTasks: [{ kind: "subagent" }] },
      true,
    ],
    // An older host hides a held follow-up and never sends `handoffBlocked`.
    ["the host does not report what blocks a move", { source: {} }, false],
  ])("does not offer Move while %s, which the server refuses", async (_, blocked, reports) => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, ...blocked };
    setup({ cups: { memory: "severe" } });
    const machine = state.configs.get("cups")!;
    state.configs.set("cups", {
      ...machine,
      environment: { ...machine.environment, capabilities: { threadHandoffBlocked: reports } },
    });
    await using screen = await render(renderWarning());
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await expect.element(page.getByText("Big build")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Move", exact: true }))
      .not.toBeInTheDocument();
  });
});
