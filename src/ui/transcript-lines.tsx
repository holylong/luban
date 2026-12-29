import React from "react";
import { Text } from "ink";
import { displayWidth, layoutInput } from "./input-layout.js";
import { ui, uiLabel } from "./terminal-label.js";
import { parseMarkdownBlocks, parseMarkdownInline, MarkdownInlineView, HighlightedCodeLine, type MarkdownBlock, type MarkdownSpan } from "./markdown.js";
import { ExecutionRowView, type ExecutionRow } from "./execution-view.js";
import type { TranscriptBlock } from "./transcript-blocks.js";
import { selectionFill, theme } from "./theme.js";
import { splitBySelection, type SelectionRange } from "./transcript-selection.js";

export interface TranscriptLine {
  id: string;
  text: string;
  kind: "text" | "heading" | "code" | "user" | "note" | "tool";
  tone?: TranscriptBlock["tone"];
  execution?: ExecutionRow;
  spans?: MarkdownSpan[];
  headingLevel?: number;
}

interface PreparedBlock {
  source: Pick<TranscriptBlock, "kind" | "tone" | "text">;
  lines: TranscriptLine[];
  markdown?: { parts: MarkdownBlock[]; ends: number[] };
}

function samePart(a: MarkdownBlock, b: MarkdownBlock): boolean {
  if (a.kind !== b.kind || a.content !== b.content) return false;
  if (a.kind === "list" && b.kind === "list") return a.marker === b.marker && a.indent === b.indent;
  if (a.kind === "code" && b.kind === "code") return a.language === b.language;
  if (a.kind === "heading" && b.kind === "heading") return a.level === b.level;
  return true;
}

/** Produce physical terminal rows before paging, including rows inside long messages. */
function layoutBlocks(blocks: TranscriptBlock[], width: number, prior?: Map<string, PreparedBlock>, next?: Map<string, PreparedBlock>): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  const usable = Math.max(1, width);
  for (const block of blocks) {
    const cached = prior?.get(block.id);
    // The runtime rebuilds the block list for every tool boundary or note.
    // Execution rows carry their own live status and diff, so always refresh them.
    if (cached && block.kind !== "tool" && cached.source.kind === block.kind
      && cached.source.text === block.text && cached.source.tone === block.tone) {
      for (const line of cached.lines) lines.push(line);
      next?.set(block.id, cached.markdown && block !== blocks.at(-1) ? { ...cached, markdown: undefined } : cached);
      continue;
    }
    const startLine = lines.length;
    let markdown: PreparedBlock["markdown"];
    let index = 0;
    const add = (text: string, kind: TranscriptLine["kind"], prefix = "", spans?: MarkdownSpan[], continuation = prefix, headingLevel?: number) => {
      const rows = layoutInput(text, 0, Math.max(1, usable - displayWidth(prefix)), Number.MAX_SAFE_INTEGER).rows;
      // Rows and spans share UTF-16 offsets. Retain a partial span across wraps.
      let cursor = 0;
      let start = 0;
      for (const [rowIndex, row] of rows.entries()) {
        const lead = rowIndex ? continuation : prefix;
        const styled: MarkdownSpan[] | undefined = spans ? [] : undefined;
        const rowEnd = row.start + row.text.length;
        while (spans && cursor < spans.length && start < rowEnd) {
          const span = spans[cursor]!;
          const end = start + span.text.length;
          const first = Math.max(start, row.start);
          const last = Math.min(end, rowEnd);
          if (last > first) styled!.push(first === start && last === end ? span : { ...span, text: text.slice(first, last) });
          if (end > rowEnd) break;
          start = end;
          cursor++;
        }
        lines.push({ id: `${block.id}:${index++}`, text: lead + row.text, kind, tone: block.tone,
          ...(headingLevel ? { headingLevel } : {}),
          ...(styled ? { spans: [...(lead ? [{ text: lead }] : []), ...styled] } : {}) });
      }
    };
    if (block.kind === "tool") {
      for (const row of block.rows ?? []) {
        lines.push({ id: `${block.id}:${index++}`, text: row.text, kind: "tool", execution: row });
      }
      continue;
    }
    if (block.kind === "note") { add(block.text ?? "", "note"); continue; }
    add(block.kind === "user" ? "你" : "luban", "heading");
    if (block.kind === "user") {
      add(block.text ?? "", "user", "  ");
    } else {
      const parts = parseMarkdownBlocks(block.text ?? "");
      // An unfinished fence, heading or emphasis can change shape as tokens
      // arrive. Reparse the structure, then reuse only the identical prefix.
      // Keep part boundaries for the growing last reply only.
      if (next && block === blocks.at(-1)) markdown = { parts, ends: [] };
      let first = 0;
      if (markdown && cached?.markdown && cached.source.tone === block.tone) {
        const old = cached.markdown;
        while (first < parts.length && first < old.parts.length && samePart(parts[first]!, old.parts[first]!)) {
          markdown.ends.push(old.ends[first++]!);
        }
        const end = markdown.ends.at(-1) ?? 0;
        while (index < end) lines.push(cached.lines[index++]!);
      }
      for (let partIndex = first; partIndex < parts.length; partIndex++) {
        const part = parts[partIndex]!;
        const previous = parts[partIndex - 1];
        if (previous && !(previous.kind === part.kind && (part.kind === "list" || part.kind === "quote"))) add("", "text");
        if (part.kind === "code") {
          add(part.language || "code", "heading");
          add(part.content, "code");
        } else if (part.kind === "rule") {
          add("─".repeat(Math.min(24, usable)), "note");
        } else {
          const spans = parseMarkdownInline(part.content);
          const text = spans.map(span => span.text).join("");
          let prefix = part.kind === "quote" ? ui`┃ ` : "";
          if (part.kind === "list") {
            const marker = `${uiLabel(part.marker ?? "•")} `;
            const indent = Math.min(part.indent ?? 0, Math.max(0, usable - displayWidth(marker) - 2));
            prefix = " ".repeat(indent) + marker;
          }
          if (displayWidth(prefix) + 2 > usable) prefix = "";
          add(text, part.kind === "heading" ? "heading" : "text", prefix, spans,
            part.kind === "list" ? " ".repeat(displayWidth(prefix)) : prefix,
            part.kind === "heading" ? part.level : undefined);
        }
        markdown?.ends.push(index);
      }
    }
    add("", "text");
    next?.set(block.id, { source: { kind: block.kind, tone: block.tone, text: block.text }, lines: lines.slice(startLine), markdown });
  }
  return lines;
}

export function transcriptLines(blocks: TranscriptBlock[], width: number): TranscriptLine[] {
  return layoutBlocks(blocks, width);
}

/** One current-history cache per mounted view. Replace the history array when
 * its contents change. Old sessions/widths are released instead of accumulated. */
export function createTranscriptLayout() {
  let previous: TranscriptBlock[] | undefined;
  let previousWidth = Number.NaN;
  let prepared: TranscriptLine[] = [];
  let historyCache = new Map<string, PreparedBlock>();
  let tailCache = new Map<string, PreparedBlock>();
  return (history: TranscriptBlock[], tail: TranscriptBlock[], width: number): TranscriptLine[] => {
    if (width !== previousWidth) {
      historyCache.clear();
      tailCache.clear();
    }
    if (history !== previous || width !== previousWidth) {
      const next = new Map<string, PreparedBlock>();
      prepared = layoutBlocks(history, width, historyCache, next);
      historyCache = next;
      previous = history;
      previousWidth = width;
    }
    if (!tail.length) { tailCache.clear(); return prepared; }
    const next = new Map<string, PreparedBlock>();
    const live = layoutBlocks(tail, width, tailCache, next);
    tailCache = next;
    return prepared.concat(live);
  };
}

// The palette is mutable module state; its revision explicitly invalidates
// memoization when a theme changes while the row itself stays the same.
export const TranscriptLineView = React.memo(function TranscriptLineView({ line, selection = null }: {
  line: TranscriptLine; selection?: SelectionRange | null; themeRevision?: number;
}) {
  if (line.execution) return <ExecutionRowView row={line.execution} />;
  // Only the selected cells are filled, not the row: dragging two characters
  // must not paint the whole line.
  const fill = selectionFill();
  if (line.kind === "code") return <HighlightedCodeLine line={line.text || " "} backgroundColor={theme.codeBackground}
    selection={selection} fill={fill} />;
  const color = line.headingLevel ? (line.headingLevel <= 2 ? theme.primary : theme.text)
    : line.kind === "heading" ? theme.accent
    : line.kind === "note" ? (line.tone && line.tone in theme ? theme[line.tone as keyof typeof theme] : theme.dim)
      : theme.text;
  return <Text wrap="truncate-end" color={color} bold={line.kind === "heading"}
    underline={line.headingLevel === 1}
    backgroundColor={line.kind === "user" ? theme.panel : undefined}>{line.spans?.length
      ? <MarkdownInlineView spans={line.spans} selection={selection} fill={fill} />
      : splitBySelection(line.text || " ", 0, selection).map((piece, index) => <Text key={index}
        backgroundColor={piece.selected ? fill : undefined}>{piece.text}</Text>)}</Text>;
});
