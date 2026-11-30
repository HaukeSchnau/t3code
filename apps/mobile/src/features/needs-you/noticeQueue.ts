/**
 * Shows one notice at a time and the next once the user closed the one on screen. On Android a
 * new dialog replaces the one on screen, so two notices raised together would lose the first.
 */
export function makeNoticeQueue<T>(present: (notice: T, closed: () => void) => void) {
  const waiting: T[] = [];
  let showing = false;
  const next = () => {
    const notice = waiting.shift();
    showing = notice !== undefined;
    if (notice === undefined) return;
    let open = true;
    present(notice, () => {
      if (!open) return;
      open = false;
      next();
    });
  };
  return (notice: T) => {
    waiting.push(notice);
    if (!showing) next();
  };
}
