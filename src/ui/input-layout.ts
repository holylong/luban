import stringWidth from "string-width";

/**
 * Layout for the multi-line prompt box.
 *
 * The composer used to be a single-line `ink-text-input`: a pasted block was
 * stored correctly but the box grew without bound, so a long paste pushed the
 * cursor and everything after it off the top of the terminal. This module turns
 * a value plus a cursor into the visual rows that fit, with the cursor's row
 * always inside the window.
 */

export interface InputRow {
  text: string;
  /** Offset of the row's first character inside the value. */
  start: number;
}

export interface InputLayout {
  rows: InputRow[];
  total: number;
  /** Visual row holding the cursor. */
  cursorRow: number;
  /** Cursor offset within its own row. */
  cursorColumn: number;
  /** First visible row (inclusive). */
  first: number;
  /** Last visible row (exclusive). */
  last: number;
  hiddenAbove: number;
  hiddenBelow: number;
}

// Measure the same grapheme clusters as Ink. Keep UTF-16 offsets for slicing
// the original draft and its Markdown spans; a cluster is never split across rows.
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const displayWidth = stringWidth;

function* graphemes(value: string): Iterable<string> {
  // Most pasted source and ordinary Chinese need no ICU segmentation.
  if (/^[\x20-\x7e\n\u4e00-\u9fff]*$/u.test(value)) { yield* value; return; }
  for (const { segment } of segmenter.segment(value)) yield segment;
}

function cellWidth(cluster: string): number {
  if (cluster.length === 1) {
    const code = cluster.charCodeAt(0);
    if (code >= 32 && code <= 126) return 1;
    if (code >= 0x4e00 && code <= 0x9fff) return 2;
  }
  return stringWidth(cluster);
}

/** Normalize pasted text: unify line endings so one paste is one edit. */
export function normalizeInsert(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    // The value never carries tabs: a tab has no fixed width here, and
    // expanding on the way in keeps cursor columns equal to character offsets.
    .replaceAll("\t", "    ")
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
}

export function stepCursor(value: string, index: number, direction: 1 | -1): number {
  const offset = Math.min(value.length, Math.max(0, index));
  const cluster = segmenter.segment(value).containing(direction === 1 ? offset : offset - 1);
  if (!cluster) return offset;
  return direction === 1 ? cluster.index + cluster.segment.length : cluster.index;
}

/** Translate a terminal column into a safe UTF-16 offset. */
export function offsetAtColumn(value: string, column: number): number {
  let offset = 0;
  let used = 0;
  for (const char of graphemes(value)) {
    const size = cellWidth(char);
    if (used + size > column) break;
    used += size;
    offset += char.length;
  }
  return offset;
}

/** Truncate a plain label to whole terminal cells, optionally keeping its end. */
export function fitCells(value: string, columns: number, marker = "…", keepEnd = false): string {
  if (columns <= 0) return "";
  const width = displayWidth(value);
  if (width <= columns) return value;
  const available = columns - displayWidth(marker);
  if (available < 0) return marker.slice(0, offsetAtColumn(marker, columns));
  if (!keepEnd) return value.slice(0, offsetAtColumn(value, available)) + marker;
  // If the boundary crosses a wide glyph, discard it rather than overflow.
  const start = offsetAtColumn(value, width - available - 1);
  return marker + value.slice(stepCursor(value, start, 1));
}

/**
 * Offset of the character a click lands on.
 *
 * `row` and `column` are cells relative to the box as drawn, one row per
 * visible line and one column per display cell. The window is measured against
 * the frame on screen right now — that is, with the caret where it currently
 * is — so clicking the last visible row cannot scroll the text out from under
 * the pointer.
 */
export function offsetAtCell(
  value: string,
  cursor: number,
  width: number,
  maxRows: number,
  row: number,
  column: number,
): number {
  const layout = layoutInput(value, cursor, width, maxRows);
  const lastRow = Math.max(0, layout.last - layout.first - 1);
  const visible = Math.min(Math.max(0, Math.trunc(row) || 0), lastRow);
  const target = layout.rows[layout.first + visible];
  return target ? target.start + offsetAtColumn(target.text, Math.max(0, Math.trunc(column) || 0)) : 0;
}

export function layoutInput(value: string, cursor: number, width: number, maxRows: number): InputLayout {
  const usable = Math.max(1, Math.trunc(width) || 1);
  const limit = Math.max(1, Math.trunc(maxRows) || 1);
  let position = Math.min(Math.max(0, Math.trunc(cursor) || 0), value.length);

  const rows: InputRow[] = [];
  let rowStart = 0;
  let column = 0;
  let index = 0;
  const push = (end: number): void => { rows.push({ text: value.slice(rowStart, end), start: rowStart }); };

  for (const cluster of graphemes(value)) {
    if (position > index && position < index + cluster.length) position = index;
    if (cluster === "\n" || cluster === "\r\n") {
      push(index);
      index += cluster.length;
      rowStart = index;
      column = 0;
      continue;
    }
    const charColumns = cellWidth(cluster);
    if (column + charColumns > usable && column > 0) {
      push(index);
      rowStart = index;
      column = 0;
    }
    column += charColumns;
    index += cluster.length;
  }
  push(value.length);

  let cursorRow = 0;
  for (const [rowIndex, row] of rows.entries()) {
    if (row.start <= position) cursorRow = rowIndex;
  }
  const cursorColumn = position - rows[cursorRow]!.start;

  const total = rows.length;
  let first = 0;
  if (total > limit) first = Math.min(Math.max(0, cursorRow - limit + 1), total - limit);
  const last = Math.min(total, first + limit);

  return {
    rows,
    total,
    cursorRow,
    cursorColumn,
    first,
    last,
    hiddenAbove: first,
    hiddenBelow: total - last,
  };
}
