/**
 * Shows one notice at a time, each once the shared dialog host is free (`whenIdle`), so a notice
 * never replaces a dialog the user has not answered. One that another dialog replaced before it
 * was read (Android has one dialog on screen) waits for its turn again.
 */
export function makeNoticeQueue<T>(options: {
  readonly present: (notice: T, closed: (read: boolean) => void) => void;
  readonly whenIdle: (run: () => void) => void;
}) {
  const waiting: T[] = [];
  let showing = false;
  const next = () => {
    if (showing || waiting.length === 0) return;
    showing = true;
    options.whenIdle(() => {
      const notice = waiting.shift();
      if (notice === undefined) {
        showing = false;
        return;
      }
      let open = true;
      options.present(notice, (read) => {
        if (!open) return;
        open = false;
        showing = false;
        if (!read) waiting.unshift(notice);
        next();
      });
    });
  };
  return (notice: T) => {
    waiting.push(notice);
    next();
  };
}
