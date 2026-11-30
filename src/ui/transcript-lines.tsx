import React from "react";
import { Text } from "ink";
import { displayWidth, layoutInput } from "./input-layout.js";
import { parseMarkdownBlocks, parseMarkdownInline, MarkdownInlineView, HighlightedCodeLine, type MarkdownSpan } from "./markdown.js";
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
}

/** Produce physical terminal rows before paging, including rows inside long messages. */
export function transcriptLines(blocks: TranscriptBlock[], width: number): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  const usable = Math.max(1, width);
  for (const block of blocks) {
    let index = 0;
    const add = (text: string, kind: TranscriptLine["kind"], prefix = "", spans?: MarkdownSpan[], continuation = prefix) => {
      const rows = layoutInput(text, 0, Math.max(1, usable - displayWidth(prefix)), Number.MAX_SAFE_INTEGER).rows;
      const ranges = spans?.map(span => ({ span, start: 0, end: 0 }));
      let offset = 0;
      for (const range of ranges ?? []) { range.start = offset; offset += range.span.text.length; range.end = offset; }
      for (const [rowIndex, row] of rows.entries()) {
        const lead = rowIndex ? continuation : prefix;
        const styled = ranges?.flatMap(({ span, start, end }) => {
          const first = Math.max(start, row.start);
          const last = Math.min(end, row.start + row.text.length);
          return last > first ? [{ ...span, text: text.slice(first, last) }] : [];
        });
        lines.push({ id: `${block.id}:${index++}`, text: lead + row.text, kind, tone: block.tone,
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
      for (const [partIndex, part] of parts.entries()) {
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
          const prefix = part.kind === "list" ? `${part.marker ?? "•"} ` : part.kind === "quote" ? "┃ " : "";
          add(text, part.kind === "heading" ? "heading" : "text", prefix, spans,
            part.kind === "list" ? " ".repeat(displayWidth(prefix)) : prefix);
        }
      }
    }
    add("", "text");
  }
  return lines;
}

/** One current-history cache per mounted view. Replace the history array when
 * its contents change. Old sessions/widths are released instead of accumulated. */
export function createTranscriptLayout() {
  let previous: TranscriptBlock[] | undefined;
  let previousWidth = Number.NaN;
  let prepared: TranscriptLine[] = [];
  return (history: TranscriptBlock[], tail: TranscriptBlock[], width: number): TranscriptLine[] => {
    if (history !== previous || width !== previousWidth) {
      prepared = transcriptLines(history, width);
      previous = history;
      previousWidth = width;
    }
    return tail.length ? prepared.concat(transcriptLines(tail, width)) : prepared;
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
  const color = line.kind === "heading" ? theme.accent
    : line.kind === "note" ? (line.tone && line.tone in theme ? theme[line.tone as keyof typeof theme] : theme.dim)
      : theme.text;
  return <Text wrap="truncate-end" color={color} bold={line.kind === "heading"}
    backgroundColor={line.kind === "user" ? theme.panel : undefined}>{line.spans?.length
      ? <MarkdownInlineView spans={line.spans} selection={selection} fill={fill} />
      : splitBySelection(line.text || " ", 0, selection).map((piece, index) => <Text key={index}
        backgroundColor={piece.selected ? fill : undefined}>{piece.text}</Text>)}</Text>;
});
