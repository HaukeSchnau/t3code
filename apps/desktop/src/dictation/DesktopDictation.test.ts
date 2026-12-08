import * as NodeEvents from "node:events";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as MacPermissions from "../permissions/MacPermissions.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopDictation from "./DesktopDictation.ts";

const { watcher, pill } = vi.hoisted(() => ({
  watcher: { stop: vi.fn(), watchEscape: vi.fn() },
  pill: { show: vi.fn(), hide: vi.fn(), dispose: vi.fn() },
}));

vi.mock("electron", () => ({}));
vi.mock("./MacDictationKeyProcess.ts", () => ({
  startMacDictationKeyProcess: async () => watcher,
}));
vi.mock("./DictationPill.ts", () => ({ createDictationPill: () => pill }));

const layer = DesktopDictation.layer.pipe(
  Layer.provide(
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      platform: "darwin",
      dirname: "/app",
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
  ),
  Layer.provide(DesktopClientSettings.layerTest()),
  Layer.provide(
    Layer.succeed(DesktopWindow.DesktopWindow, {} as DesktopWindow.DesktopWindow["Service"]),
  ),
  Layer.provide(
    Layer.succeed(MacPermissions.MacPermissions, {} as MacPermissions.MacPermissions["Service"]),
  ),
  Layer.provide(NodeServices.layer),
);

describe("DesktopDictation", () => {
  // Only the renderer that showed a recording clears it; without this, Escape polling never stops.
  effectIt.effect.each(["did-navigate", "render-process-gone", "destroyed"])(
    "ends the pill and its Escape watch when its renderer emits %s",
    (gone) =>
      Effect.gen(function* () {
        vi.clearAllMocks();
        const dictation = yield* DesktopDictation.DesktopDictation;
        yield* dictation.initialize;
        const renderer = new NodeEvents.EventEmitter();
        yield* dictation.setPill(
          { kind: "listening", gesture: "dictate", level: 0, preview: null },
          renderer as unknown as Electron.WebContents,
        );
        expect(watcher.watchEscape).toHaveBeenLastCalledWith(true);

        renderer.emit(gone);
        expect(pill.hide).toHaveBeenCalledOnce();
        expect(watcher.watchEscape).toHaveBeenLastCalledWith(false);
        expect(renderer.eventNames()).toEqual([]);
      }).pipe(Effect.provide(layer)),
  );
});
