/**
 * Carrying the reading position between the code editor and a rendered preview.
 *
 * Both views scroll, but not the same distance: a 400-line Markdown file is 400
 * lines in the textarea and something else entirely once headings, tables and
 * code blocks are laid out. An absolute `scrollTop` therefore lands somewhere
 * unrelated — and the preview used to mount at 0, so 预览 always opened at the
 * top of the document. The ratio of the scroll box survives the change of
 * height, and 0 (top, or nothing to scroll) stays 0.
 */

/** The parts of a scroll container this module needs. */
export interface ScrollBox {
  /** Current offset from the top of the content. */
  scrollTop: number;
  /** Height of the content, including what sits outside the viewport. */
  scrollHeight: number;
  /** Height of the viewport. */
  clientHeight: number;
}

/** How far down its scrollable range `box` stands, in 0…1. */
export function scrollRatio(box: ScrollBox): number {
  const range = box.scrollHeight - box.clientHeight;
  if (!Number.isFinite(range) || range <= 0) return 0;
  return clamp01(box.scrollTop / range);
}

/** The offset inside `box` that stands at `ratio`, in whole pixels. */
export function ratioOffset(ratio: number, box: ScrollBox): number {
  const range = box.scrollHeight - box.clientHeight;
  if (!Number.isFinite(range) || range <= 0) return 0;
  return Math.round(range * clamp01(ratio));
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}
