import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: ({ children }: { children?: unknown }) => children,
}));
vi.mock("../../components/ui/Toast", () => ({
  Toast: (props: { readonly message: string; readonly description?: string }) => (
    <p>{`${props.message} / ${props.description}`}</p>
  ),
}));
vi.mock("../../state/entities", () => ({ useServerConfigs: () => new Map() }));
vi.mock("../../state/presentation", () => ({ environmentPresentations: {} }));
// Local calendar times, so the day the formatter sees is the same in every time zone.
const NOW = vi.hoisted(() => new Date(2026, 11, 9, 12, 0).getTime());
vi.mock("../threads/useMessageTimeFormatter", async () => {
  const { createMessageTimeFormatter } = await import("@t3tools/shared/messageTimestamp");
  const format = createMessageTimeFormatter(undefined, "en-US");
  return { useMessageTimeFormatter: () => (input: string) => format(input, NOW) };
});

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";

import { NeedsYouStalledPill } from "./NeedsYouStalledPill";

it("names each server whose alerts stopped, with its own start and the day of an older one", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const since = [new Date(2026, 11, 8, 9, 5), new Date(2026, 11, 9, 11, 40)].map((date) =>
    date.toISOString(),
  );
  const format = createMessageTimeFormatter(undefined, "en-US");
  const time = (iso: string) => format(iso, NOW);
  expect(time(since[0]!)).toContain("12/8");
  expect(time(since[1]!)).not.toContain("12/9");
  try {
    act(() =>
      root.render(
        <NeedsYouStalledPill
          stalled={[
            { environmentId: EnvironmentId.make("one"), label: "srv-1", since: since[0]! },
            { environmentId: EnvironmentId.make("two"), label: "srv-2", since: since[1]! },
          ]}
        />,
      ),
    );
    expect([...container.querySelectorAll("p")].map((line) => line.textContent)).toEqual([
      `Alerts stopped on srv-1 / Since ${time(since[0]!)}, nothing there can notify you.`,
      `Alerts stopped on srv-2 / Since ${time(since[1]!)}, nothing there can notify you.`,
    ]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
