import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

type Listener = (...args: Array<unknown>) => void;

const { windows } = vi.hoisted(() => ({
  windows: [] as Array<{
    readonly listeners: Map<string, Listener>;
    loadedUrl: string | null;
    destroyed: boolean;
  }>,
}));

vi.mock("electron", () => ({
  BrowserWindow: class {
    private readonly state = {
      listeners: new Map<string, Listener>(),
      loadedUrl: null as string | null,
      destroyed: false,
    };
    readonly webContents = {
      session: { setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {} },
      on: (name: string, listener: Listener) => this.state.listeners.set(name, listener),
      setWindowOpenHandler: () => {},
    };
    constructor() {
      windows.push(this.state);
    }
    once(name: string, listener: Listener) {
      this.state.listeners.set(name, listener);
    }
    loadURL(url: string) {
      this.state.loadedUrl = url;
      return Promise.resolve();
    }
    isDestroyed() {
      return this.state.destroyed;
    }
    destroy() {
      this.state.destroyed = true;
    }
  },
}));

import { signInWithOidc } from "./DesktopOidcSignIn.ts";

const ORIGIN = "https://t3.example.test";

describe("DesktopOidcSignIn", () => {
  // The app registers `t3code` as a standard scheme, so Chromium reports the server's redirect to
  // `t3code://oidc?…` with a root path added.
  it.effect("takes the pairing code from the return URL a standard scheme reports", () =>
    Effect.gen(function* () {
      windows.length = 0;
      const fiber = yield* signInWithOidc({ origin: ORIGIN, prompt: "none" }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const window = windows[0]!;
      const clientState = new URL(window.loadedUrl!).searchParams.get("client_state");
      const prevented: Array<boolean> = [];
      window.listeners.get("will-redirect")!(
        { preventDefault: () => prevented.push(true) },
        `t3code://oidc/?host=${encodeURIComponent(ORIGIN)}#token=PAIRCODE&client_state=${clientState}`,
      );

      assert.deepEqual(prevented, [true]);
      assert.deepEqual(yield* Fiber.join(fiber), { _tag: "Signed", pairingCode: "PAIRCODE" });
    }).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
  );
});
