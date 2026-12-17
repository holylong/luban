import { offsetAtColumn } from "./input-layout.js";

export interface SelectionPoint { row: number; column: number }
export interface TranscriptSelection { anchor: SelectionPoint; focus: SelectionPoint }
/** UTF-16 offsets into one physical row, exactly what `selectionSpan` returns. */
export interface SelectionRange { start: number; end: number }

/**
 * Split one styled run at the selection borders.
 *
 * Painting the fill on the whole row highlighted the entire line when only two
 * characters were dragged. Slicing every run keeps the palette's syntax colors
 * and fills only the selected cells; `offset` is the run's UTF-16 start inside
 * the physical row, so callers accumulate it across spans/tokens.
 */
export function splitBySelection(text: string, offset: number, selection: SelectionRange | null): { text: string; selected: boolean }[] {
  if (!selection) return [{ text, selected: false }];
  const start = Math.max(selection.start, offset);
  const end = Math.min(selection.end, offset + text.length);
  if (end <= start) return [{ text, selected: false }];
  const pieces: { text: string; selected: boolean }[] = [];
  const before = text.slice(0, start - offset);
  if (before) pieces.push({ text: before, selected: false });
  pieces.push({ text: text.slice(start - offset, end - offset), selected: true });
  const after = text.slice(end - offset);
  if (after) pieces.push({ text: after, selected: false });
  return pieces;
}

function ordered(selection: TranscriptSelection): [SelectionPoint, SelectionPoint] {
  const { anchor, focus } = selection;
  return anchor.row < focus.row || (anchor.row === focus.row && anchor.column <= focus.column)
    ? [anchor, focus] : [focus, anchor];
}

/** UTF-16 offsets for the selected part of one physical transcript row. */
export function selectionSpan(text: string, row: number, selection: TranscriptSelection | null): { start: number; end: number } | null {
  if (!selection) return null;
  const [first, last] = ordered(selection);
  if (row < first.row || row > last.row) return null;
  const start = row === first.row ? offsetAtColumn(text, first.column) : 0;
  const end = row === last.row ? offsetAtColumn(text, last.column) : text.length;
  return end > start ? { start, end } : null;
}

/** Copy exactly the displayed physical rows, including wrapped lines. */
export function selectedTranscriptText(lines: readonly (string | { text: string })[], selection: TranscriptSelection): string {
  const [first, last] = ordered(selection);
  return lines.slice(first.row, last.row + 1).map((source, index) => {
    const line = typeof source === "string" ? source : source.text;
    const row = first.row + index;
    const span = selectionSpan(line, row, selection);
    return span ? line.slice(span.start, span.end) : "";
  }).join("\n");
}
