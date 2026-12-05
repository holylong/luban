/**
 * Ctrl+F used to move the textarea selection to the next hit and stop there:
 * the operator could read one match at a time and had no idea how many others
 * the file held. Finding every hit is a pure string walk, so it lives here:
 * the editor paints the ranges and the status line counts them, and the same
 * function decides "next" without re-scanning from zero.
 */
export interface FindHit {
  start: number;
  end: number;
}

/**
 * The highlight layer is a DOM node per hit, so a one-letter query in a big
 * file must not try to paint six figures of them. Past the cap the editor says
 * so instead of freezing.
 */
export const MAX_FIND_HITS = 2000;

export function findHits(content: string, query: string, limit = MAX_FIND_HITS): FindHit[] {
  if (!content || !query) return [];
  const hits: FindHit[] = [];
  const step = Math.max(1, query.length);
  let from = 0;
  while (hits.length < limit) {
    const at = content.indexOf(query, from);
    if (at === -1) break;
    hits.push({ start: at, end: at + step });
    from = at + step;
  }
  return hits;
}

/** Every occurrence, ignoring the paint cap, for "replace all" and the count. */
export function countHits(content: string, query: string): number {
  if (!content || !query) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = content.indexOf(query, from);
    if (at === -1) return count;
    count += 1;
    from = at + Math.max(1, query.length);
  }
}

/**
 * The text Ctrl+F drops into the box when something is selected: the operator
 * already pointed at the word, so retyping it was the whole complaint. The
 * selection is trimmed the way a browser's find box trims it, and a selection
 * that spans lines is ignored — dragging across a block by accident would turn
 * the query into one huge range instead of the word that was meant, so the
 * previous query stays.
 */
export function selectionQuery(selected: string): string {
  const text = selected.trim();
  if (!text || /[\r\n]/.test(text)) return "";
  return text;
}

/** The wrap-around step behind Enter / Shift+Enter. */
export function stepHit(current: number, total: number, direction: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return direction === 1 ? 0 : total - 1;
  return (current + direction + total) % total;
}

/** `第 3 / 共 42 处`, and what to say when the file has none. */
export function hitLabel(index: number, total: number, capped = false): string {
  if (!total) return "没有匹配";
  return `${index >= 0 ? index + 1 : 0} / ${total}${capped ? "+" : ""} 处`;
}

export interface FindSegment {
  text: string;
  /** Hit ordinal, or -1 for text between hits. */
  hit: number;
}

/**
 * Splits the buffer into paint runs: plain text keeps the layer's own colour,
 * hits become `<mark>`. The layer keeps the textarea's line breaks because the
 * runs are concatenated verbatim, never re-joined by line.
 */
export function findSegments(content: string, hits: FindHit[]): FindSegment[] {
  if (!hits.length) return content ? [{ text: content, hit: -1 }] : [];
  const segments: FindSegment[] = [];
  let cursor = 0;
  hits.forEach((hit, index) => {
    if (hit.start > cursor) segments.push({ text: content.slice(cursor, hit.start), hit: -1 });
    segments.push({ text: content.slice(hit.start, hit.end), hit: index });
    cursor = hit.end;
  });
  if (cursor < content.length) segments.push({ text: content.slice(cursor), hit: -1 });
  return segments;
}
