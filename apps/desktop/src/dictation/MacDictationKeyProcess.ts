// oxlint-disable effecttsgo/node-builtin-import -- This macOS platform boundary spawns the native key watcher with Node.

import * as NodeChildProcess from "node:child_process";
import type { DictationKey } from "@t3tools/contracts/settings";
import type { DictationModifiers } from "./dictationPress.ts";

export type DictationKeyLine =
  | { readonly type: "down"; readonly frontPid: number; readonly modifiers: DictationModifiers }
  | { readonly type: "modifiers"; readonly modifiers: DictationModifiers }
  | { readonly type: "key" | "up" | "escape" };

// A global flagsChanged monitor needs no Input Monitoring or Accessibility grant, so the watcher
// sleeps until a modifier changes. Key-down monitors would need one, so chords come from the key-down
// counter and key scans at press, release and every 30 ms while held, which also catch a release
// lost across lock or sleep. Arrow keys raise Fn with the keypad bit. Stdin closing means T3 is gone.
const WATCHER_SCRIPT = `
ObjC.import("AppKit");
$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
ObjC.import("CoreGraphics");
ObjC.import("stdlib");
function run(argv) {
  const trigger = argv[0];
  const FN = 0x800000, KEYPAD = 0x200000, SHIFT = 0x20000, CONTROL = 0x40000;
  const bit = trigger === "fn" ? FN : trigger === "right-option" ? 0x40 : 0x10;
  const modifiers = (flags) => ((flags & SHIFT) ? "s" : "") + ((flags & CONTROL) ? "c" : "") || "-";
  const keyDowns = () => $.CGEventSourceCounterForEventType(0, $.kCGEventKeyDown);
  let down = false, sent = "", chord = false, pressKeyDowns = 0, missedRelease = 0;
  let escape = false, watchEscape = false, timer = null;
  const workspace = $.NSWorkspace.sharedWorkspace;
  const scanChord = () => {
    if (chord) return;
    chord = keyDowns() !== pressKeyDowns;
    for (let code = 0; !chord && code < 128; code++) {
      if (code < 54 || code > 63) chord = $.CGEventSourceKeyState(0, code);
    }
    if (chord) console.log("key");
  };
  const release = () => {
    scanChord();
    down = false;
    console.log("up");
  };
  const tick = () => {
    if (down) {
      missedRelease = (Number($.CGEventSourceFlagsState(0)) & bit) === 0 ? missedRelease + 1 : 0;
      if (missedRelease < 2) scanChord();
      else {
        if (!chord) console.log("key");
        chord = true;
        release();
      }
    }
    const esc = $.CGEventSourceKeyState(0, 53);
    if (esc && !escape) console.log("escape");
    escape = esc;
    schedule();
  };
  const schedule = () => {
    if (down || watchEscape) {
      if (timer) return;
      escape = $.CGEventSourceKeyState(0, 53);
      timer = $.NSTimer.scheduledTimerWithTimeIntervalRepeatsBlock(0.03, true, tick);
    } else if (timer) {
      timer.invalidate;
      timer = null;
    }
  };
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  $.NSNotificationCenter.defaultCenter.addObserverForNameObjectQueueUsingBlock(
    $.NSFileHandleDataAvailableNotification, input, $.NSOperationQueue.mainQueue, () => {
      const states = $.NSString.alloc.initWithDataEncoding(input.availableData, $.NSUTF8StringEncoding).js;
      if (states === "") $.exit(0);
      watchEscape = states[states.length - 1] === "1";
      schedule();
      input.waitForDataInBackgroundAndNotify;
    });
  input.waitForDataInBackgroundAndNotify;
  $.NSEvent.addGlobalMonitorForEventsMatchingMaskHandler($.NSEventMaskFlagsChanged, (event) => {
    const flags = Number(event.modifierFlags);
    const pressed = (flags & bit) !== 0 && (down || trigger !== "fn" || (flags & KEYPAD) === 0);
    if (pressed) {
      const current = modifiers(flags);
      if (!down) {
        down = true;
        chord = false;
        missedRelease = 0;
        pressKeyDowns = keyDowns();
        sent = current;
        console.log("down " + workspace.frontmostApplication.processIdentifier + " " + current);
        scanChord();
      } else if (current !== sent) {
        sent = current;
        console.log("modifiers " + current);
      }
    } else if (down) {
      release();
    }
    schedule();
  });
  console.log("ready");
  $.NSApplication.sharedApplication.run;
}`;

function parseModifiers(token: string | undefined): DictationModifiers {
  return { shift: token?.includes("s") ?? false, control: token?.includes("c") ?? false };
}

function parseDictationKeyLine(line: string): DictationKeyLine | null {
  const [type, first, second] = line.trim().split(" ");
  switch (type) {
    case "down": {
      const frontPid = Number(first);
      return Number.isInteger(frontPid)
        ? { type, frontPid, modifiers: parseModifiers(second) }
        : null;
    }
    case "modifiers":
      return { type, modifiers: parseModifiers(first) };
    case "key":
    case "up":
    case "escape":
      return { type };
    default:
      return null;
  }
}

export type DictationKeyWatcher = {
  readonly stop: () => void;
  /** Escape is reported only while the key is held or this is on. */
  readonly watchEscape: (watch: boolean) => void;
};

export function startMacDictationKeyProcess(
  trigger: Exclude<DictationKey, "off">,
  onLine: (line: DictationKeyLine) => void,
  onFailure: (error: Error) => void,
): Promise<DictationKeyWatcher> {
  const watcher = NodeChildProcess.spawn(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", WATCHER_SCRIPT, trigger],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  // A write racing the watcher's exit fails with EPIPE; the exit handler reports the failure.
  watcher.stdin.on("error", () => undefined);

  return new Promise((resolve, reject) => {
    let settled = false;
    let stopped = false;
    let buffered = "";
    const stop = () => {
      if (stopped) return;
      stopped = true;
      watcher.kill();
    };
    const watchEscape = (watch: boolean) => {
      if (!stopped) watcher.stdin.write(watch ? "1" : "0");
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
        if (line.trim() === "ready" && !settled) {
          settled = true;
          resolve({ stop, watchEscape });
          continue;
        }
        const parsed = parseDictationKeyLine(line);
        if (!parsed || !settled || stopped) continue;
        try {
          onLine(parsed);
        } catch {}
      }
    });
    watcher.once("error", fail);
    watcher.once("exit", (code) => {
      fail(new Error(`Dictation key helper exited with code ${code}`));
    });
  });
}
