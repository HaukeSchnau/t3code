/// <reference lib="dom" />
import type { EnvironmentSpeechStatus } from "@t3tools/contracts/speech";
import { expect } from "e2e";
import { test, WEB } from "./t3.ts";

declare global {
  interface Window {
    voiceStream: { opened: Promise<void>; chunks: () => number; drop: () => void };
  }
}

test(
  "Dictation keeps recording when the voice connection drops and inserts the whole transcript",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Voice notes", messages: ["first"] });

    await browser.route(/\/api\/voice\/status$/, (route) =>
      route.fulfill({
        json: {
          supported: true,
          state: "ready",
          modelId: "scenario-streaming",
          model: "Scenario streaming model",
          size: 1,
          supportsStreaming: true,
          supportsBufferedStreaming: true,
          supportsTranslation: false,
          languages: ["en"],
          supportsLanguageDetection: false,
          acceleration: "cpu",
          benchmarkTier: "cpu",
          modelUnloadTimeout: "never",
          gpuDevices: [],
        } satisfies EnvironmentSpeechStatus,
      }),
    );
    let uploadedBytes = 0;
    await browser.route(/\/api\/voice\/transcribe$/, async (route) => {
      uploadedBytes = route.request.postData?.length ?? 0;
      return route.fulfill({ json: { text: "everything I said before the drop and after it" } });
    });

    await browser.addInitScript(() => {
      // Headless Chromium has no microphone; a tone stands in for speech.
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async () => {
          const context = new AudioContext();
          const tone = context.createOscillator();
          const destination = context.createMediaStreamDestination();
          tone.connect(destination);
          tone.start();
          await context.resume();
          return destination.stream;
        },
      });
      const { promise: opened, resolve: markOpened } = Promise.withResolvers<void>();
      let chunks = 0;
      let live: EventTarget | undefined;
      class VoiceSocket extends EventTarget {
        private revision = 0;
        constructor() {
          super();
          live = this;
          queueMicrotask(() => {
            this.dispatchEvent(new Event("open"));
            markOpened();
          });
        }
        send(data: unknown) {
          const reply =
            typeof data === "string"
              ? { type: "ready" }
              : { type: "update", revision: ++this.revision, text: null };
          if (typeof data !== "string") chunks += 1;
          queueMicrotask(() =>
            this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(reply) })),
          );
        }
        close() {}
      }
      window.WebSocket = new Proxy(window.WebSocket, {
        construct: (target, args: [string | URL, ...unknown[]]) =>
          String(args[0]).includes("/ws/voice")
            ? new VoiceSocket()
            : Reflect.construct(target, args),
      });
      window.voiceStream = {
        opened,
        chunks: () => chunks,
        drop: () => live?.dispatchEvent(new Event("close")),
      };
    });

    await t3.open(thread);
    const threadPath = new URL(await browser.url()).pathname;
    const start = screen.getByRole("button", "Start voice input");
    // A cold dev build can take longer than one action's budget to show the composer.
    await expect(start).toBeVisible({ timeout: 90_000 });
    await start.tap();
    await screen.getByRole("combobox", "Transcribe with").tap();
    // The only paired environment is the first choice after Off.
    await screen.getByRole("option").nth(1).tap();
    await app.open(threadPath);

    await expect(start).toBeVisible({ timeout: 90_000 });
    await start.tap();
    const finish = screen.getByRole("button", "Finish voice input");
    await finish.waitFor();
    await browser.evaluate(async () => {
      await window.voiceStream.opened;
      return null;
    });
    await expect
      .poll(() => browser.evaluate(() => window.voiceStream.chunks()), {
        message: "Audio streams live before the drop",
      })
      .toBeGreaterThan(0);
    await browser.evaluate(() => {
      window.voiceStream.drop();
      return null;
    });
    await app.screenshot("after-voice-connection-drop");
    await expect(finish).toBeVisible();

    await finish.tap();
    const composer = screen.getByRole("textbox");
    await expect(composer).toHaveText("everything I said before the drop and after it");
    await app.screenshot("transcript-after-drop");
    expect(uploadedBytes, "The recording was uploaded for batch transcription").toBeGreaterThan(0);
  },
);
