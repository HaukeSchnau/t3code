// CoreGraphics registers osascript as a foreground app; go background-only first to avoid a Dock tile.
// A key typed after the pair left fully up, or still held, means the overlap came from typing (rolled
// Shifts for capitals, or a lost key-up), not a deliberate press.
ObjC.import("AppKit");
$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
ObjC.import("CoreGraphics");
ObjC.import("stdlib");
// oxlint-disable-next-line no-unused-vars -- osascript calls run as the script entry point.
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
  // Stdin carries this script, so T3 holds fd 3 open instead: it closing means T3 is gone.
  const parent = $.NSFileHandle.alloc.initWithFileDescriptor(3);
  $.NSNotificationCenter.defaultCenter.addObserverForNameObjectQueueUsingBlock(
    $.NSFileHandleDataAvailableNotification,
    parent,
    $.NSOperationQueue.mainQueue,
    () => $.exit(0),
  );
  void parent.waitForDataInBackgroundAndNotify;
  let active = false;
  let up = (Number($.CGEventSourceFlagsState(0)) & both) === 0;
  let idleKeyDowns = keyDowns();
  // Needs no permission grant, and sleeps between modifier changes.
  $.NSEvent.addGlobalMonitorForEventsMatchingMaskHandler($.NSEventMaskFlagsChanged, (event) => {
    const flags = Number(event.modifierFlags);
    if (up) idleKeyDowns = keyDowns();
    const pressed = (flags & both) === both;
    if (pressed && !active && keyDowns() === idleKeyDowns && !keyHeld()) console.log("trigger");
    active = pressed;
    up = (flags & both) === 0;
  });
  console.log("ready");
  void $.NSApplication.sharedApplication.run;
}
