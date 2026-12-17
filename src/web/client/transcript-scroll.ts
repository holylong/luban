/** Keep layout changes from being mistaken for a user scrolling away.
 *
 *  A transcript pins to the newest line until the reader scrolls up; anything
 *  that only changes how tall the content is (a session loading, a tool card
 *  opening, the viewport resizing) must not look like "the reader left the
 *  tail", or the page silently stops following for the rest of the task.
 */
export function followTranscript(element: HTMLElement, content: HTMLElement) {
  // Allow fractional pixels at non-integer zoom, but respect even one small
  // upward scroll while the agent is writing.
  const tailSlack = 4;
  let pinned = true;
  let lastTop = element.scrollTop;
  let lastHeight = element.scrollHeight;
  const atTail = (): boolean =>
    element.scrollHeight - element.scrollTop - element.clientHeight < tailSlack;
  const onScroll = (): void => {
    const top = element.scrollTop;
    const height = element.scrollHeight;
    const shrank = height < lastHeight;
    lastHeight = height;
    if (atTail()) pinned = true;
    else if (!shrank && top < lastTop - 1) pinned = false;
    lastTop = top;
  };
  const follow = (): void => {
    if (!pinned) return;
    // Chromium can apply the scroll position before dispatching its event.
    // A stream update in that gap must not overwrite the reader's movement.
    onScroll();
    if (!pinned) return;
    if (lastHeight - lastTop - element.clientHeight > 1) {
      element.scrollTop = lastHeight;
      lastTop = element.scrollTop;
    }
  };
  element.addEventListener("scroll", onScroll, { passive: true });
  const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(follow);
  observer?.observe(content);
  observer?.observe(element);
  follow();
  /** Jump to the newest line and resume following it. */
  const pin = (): void => { pinned = true; lastTop = element.scrollTop; follow(); };
  /** Capture before inserting older rows; restore after layout even when the
   * browser itself also adjusted scrollTop for the insertion. */
  const beforePrepend = (): (() => void) => {
    const top = element.scrollTop;
    const height = element.scrollHeight;
    return () => {
      element.scrollTop = top + element.scrollHeight - height;
      lastTop = element.scrollTop;
      lastHeight = element.scrollHeight;
      pinned = atTail();
    };
  };
  return {
    follow,
    beforePrepend,
    pin,
    reset: pin,
    isPinned: () => pinned,
    dispose: () => { observer?.disconnect(); element.removeEventListener("scroll", onScroll); },
  };
}
