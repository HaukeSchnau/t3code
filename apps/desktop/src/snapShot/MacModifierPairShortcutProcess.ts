// oxlint-disable effecttsgo/node-builtin-import -- This macOS platform boundary spawns the native modifier-key watcher with Node.

import * as NodeChildProcess from "node:child_process";

import type { SnapShotModifier } from "@t3tools/contracts";

const MAC_MODIFIER_PAIR_DEVICE_MASKS: Record<SnapShotModifier, readonly [number, number]> = {
  shift: [0x2, 0x4],
  control: [0x1, 0x2000],
  alt: [0x20, 0x40],
  meta: [0x8, 0x10],
};

// CoreGraphics registers osascript as a foreground app; go background-only first to avoid a Dock tile.
// A global flagsChanged monitor needs no permission grant and sleeps between modifier changes. A key
// typed after the pair left fully up, or still held, means the overlap came from typing (rolled
// Shifts for capitals, or a lost key-up), not a deliberate press. Stdin closing means T3 is gone.
const WATCHER_SCRIPT = `
ObjC.import("AppKit");
$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
ObjC.import("CoreGraphics");
ObjC.import("stdlib");
function run(argv) {
  const left = Number(argv[0]);
  const right = Number(argv[1]);
  const both = left | right;
  const keyDowns = () => $.CGEventSourceCounterForEventType(0, $.kCGEventKeyDown);
  const keyHeld = () => {
    for (let code = 0; code < 128; code++) {
      if ((code < 54 || code > 63) && $.CGEventSourceKeyState(0, code)) return true;
    }
    return false;
  };
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  $.NSNotificationCenter.defaultCenter.addObserverForNameObjectQueueUsingBlock(
    $.NSFileHandleDataAvailableNotification, input, $.NSOperationQueue.mainQueue, () => $.exit(0));
  input.waitForDataInBackgroundAndNotify;
  let active = false;
  let up = (Number($.CGEventSourceFlagsState(0)) & both) === 0;
  let idleKeyDowns = keyDowns();
  $.NSEvent.addGlobalMonitorForEventsMatchingMaskHandler($.NSEventMaskFlagsChanged, (event) => {
    const flags = Number(event.modifierFlags);
    if (up) idleKeyDowns = keyDowns();
    const pressed = (flags & both) === both;
    if (pressed && !active && keyDowns() === idleKeyDowns && !keyHeld()) console.log("trigger");
    active = pressed;
    up = (flags & both) === 0;
  });
  console.log("ready");
  $.NSApplication.sharedApplication.run;
}`;

export function startMacModifierPairShortcutProcess(
  modifier: SnapShotModifier,
  onTrigger: () => void,
  onFailure: (error: Error) => void,
): Promise<() => void> {
  const [left, right] = MAC_MODIFIER_PAIR_DEVICE_MASKS[modifier];
  const watcher = NodeChildProcess.spawn(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", WATCHER_SCRIPT, String(left), String(right)],
    { stdio: ["pipe", "ignore", "pipe"] },
  );

  return new Promise((resolve, reject) => {
    let settled = false;
    let stopped = false;
    let buffered = "";
    const stop = () => {
      if (stopped) return;
      stopped = true;
      watcher.kill();
    };
    const fail = (error: Error) => {
      if (stopped) return;
      if (settled) {
        stop();
        onFailure(error);
        return;
      }
      settled = true;
      stop();
      reject(error);
    };

    watcher.stderr.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        const message = line.trim();
        if (message === "ready" && !settled) {
          settled = true;
          resolve(stop);
          continue;
        }
        if (message !== "trigger" || !settled || stopped) continue;
        try {
          onTrigger();
        } catch {}
      }
    });
    watcher.once("error", (error) => {
      fail(error);
    });
    watcher.once("exit", (code) => {
      fail(new Error(`Snapshot shortcut helper exited with code ${code}`));
    });
  });
}
