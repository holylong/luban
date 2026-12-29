import React from "react";
import { Box, Text } from "ink";
import { theme } from "./theme.js";
import { ui, uiLabel } from "./terminal-label.js";
import { codeTokens, type TokenKind } from "./syntax.js";
import { splitBySelection, type SelectionRange } from "./transcript-selection.js";

export type MarkdownBlock =
  | { kind: "paragraph"; content: string }
  | { kind: "heading"; content: string; level: number }
  | { kind: "list"; content: string; marker?: string; indent?: number }
  | { kind: "quote"; content: string }
  | { kind: "code"; content: string; language: string }
  | { kind: "rule"; content: "" };

export function parseMarkdownBlocks(value: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const paragraph: string[] = [];
  const code: string[] = [];
  let language = "";
  let inCode = false;
  const flushParagraph = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", content: paragraph.splice(0).join("\n") });
  };
  const flushCode = () => {
    blocks.push({ kind: "code", content: code.splice(0).join("\n"), language });
    language = "";
  };

  for (const line of value.split(/\r?\n/u)) {
    const fence = line.match(/^\s*```\s*([^\s`]*)/u);
    if (fence) {
      if (inCode) flushCode();
      else {
        flushParagraph();
        language = fence[1] ?? "";
      }
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      code.push(line);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/u);
    if (heading) {
      flushParagraph();
      blocks.push({ kind: "heading", content: heading[2]!, level: heading[1]!.length });
      continue;
    }
    const list = line.match(/^([ \t]*)(?:[-*+]|(\d+[.)]))\s+(.+)$/u);
    if (list) {
      flushParagraph();
      const indent = list[1]!.replaceAll("\t", "    ").length;
      const task = !list[2] && list[3]!.match(/^\[([ xX])\]\s+(.+)$/u);
      const marker = task ? (task[1] === " " ? "☐" : "☑") : list[2];
      blocks.push({ kind: "list", content: task ? task[2]! : list[3]!,
        ...(marker ? { marker } : {}), ...(indent ? { indent } : {}) });
      continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/u);
    if (quote) {
      flushParagraph();
      blocks.push({ kind: "quote", content: quote[1]! });
      continue;
    }
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/u.test(line)) {
      flushParagraph();
      blocks.push({ kind: "rule", content: "" });
      continue;
    }
    paragraph.push(line);
  }
  if (inCode) flushCode();
  flushParagraph();
  return blocks;
}

export interface MarkdownSpan {
  text: string;
  bold?: boolean;
  code?: boolean;
  italic?: boolean;
  strike?: boolean;
  link?: boolean;
}

/** Keep display text separate from styles so paging and selection use real columns. */
export function parseMarkdownInline(value: string): MarkdownSpan[] {
  const spans: MarkdownSpan[] = [];
  const pattern = /`([^`\n]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\[([^\]\n]+)\]\(([^\s)]+)\)|~~([^~]+)~~|\*([^*\n]+)\*/gu;
  let offset = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index > offset) spans.push({ text: value.slice(offset, match.index) });
    if (match[1] !== undefined) spans.push({ text: match[1], code: true });
    else if (match[2] !== undefined || match[3] !== undefined) {
      spans.push(...parseMarkdownInline(match[2] ?? match[3]!).map(span => ({ ...span, bold: true })));
    } else if (match[4] !== undefined) {
      spans.push(...parseMarkdownInline(match[4]).map(span => ({ ...span, link: true })));
      // Terminal output and copied selections must retain the destination.
      if (match[4] !== match[5]) spans.push({ text: ` (${match[5]})`, link: true });
    } else if (match[6] !== undefined) spans.push({ text: match[6], strike: true });
    else spans.push({ text: match[7]!, italic: true });
    offset = match.index + match[0].length;
  }
  if (offset < value.length) spans.push({ text: value.slice(offset) });
  return spans;
}

/**
 * Inline markdown, optionally with the drag selection painted on.
 *
 * Each span is sliced at the selection borders so only the dragged cells get the
 * fill and the syntax colors survive; `offset` walks the UTF-16 columns of the
 * physical row the same way the copy path slices it.
 */
export function MarkdownInlineView({ spans, selection, fill }: {
  spans: MarkdownSpan[]; selection?: SelectionRange | null; fill?: string;
}) {
  let offset = 0;
  return <>{spans.flatMap((span, index) => {
    const start = offset;
    offset += span.text.length;
    return splitBySelection(span.text, start, selection ?? null).map((piece, pieceIndex) => <Text key={`${index}:${pieceIndex}`}
      color={span.code ? theme.code : span.link ? theme.accent : span.bold ? theme.primary : undefined}
      bold={span.bold} italic={span.italic} strikethrough={span.strike} underline={span.link}
      backgroundColor={piece.selected ? fill : undefined}>{piece.text}</Text>);
  })}</>;
}

function InlineText({ value }: { value: string }) {
  return <Text color={theme.text} wrap="wrap"><MarkdownInlineView spans={parseMarkdownInline(value)} /></Text>;
}
const tokenColors: Record<TokenKind, string> = {
  keyword: theme.purple, variable: "#9cdcfe", function: "#ffd580",
  type: "#4ed9c4", string: "#a8dc91", number: "#ffb58a",
  comment: theme.muted, operator: "#ef91c5", plain: theme.text,
};

export function HighlightedCodeLine({ line, backgroundColor, selection, fill }: {
  line: string; backgroundColor?: string; selection?: SelectionRange | null; fill?: string;
}) {
  let offset = 0;
  return <Text wrap="truncate-end" backgroundColor={backgroundColor}>
    {codeTokens(line).flatMap((token, index) => {
      const start = offset;
      offset += token.text.length;
      return splitBySelection(token.text, start, selection ?? null).map((piece, pieceIndex) => <Text key={`${index}:${pieceIndex}`}
        color={tokenColors[token.kind]} bold={token.kind === "keyword"}
        backgroundColor={piece.selected ? fill : undefined}>{piece.text}</Text>);
    })}
  </Text>;
}
export function MarkdownView({ content }: { content: string }) {
  return (
    <Box flexDirection="column">
      {parseMarkdownBlocks(content).map((block, index) => {
        if (block.kind === "heading") {
          return <Box key={index} marginTop={index ? 1 : 0}><Text color={theme.primary} bold>{block.content}</Text></Box>;
        }
        if (block.kind === "list") {
          return <Box key={index} paddingLeft={block.indent}><Text color={theme.muted}>{uiLabel(block.marker ?? "•")} </Text><InlineText value={block.content} /></Box>;
        }
        if (block.kind === "quote") {
          return <Box key={index}><Text color={theme.dim}>{ui`┃ `}</Text><Text color={theme.muted}>{block.content}</Text></Box>;
        }
        if (block.kind === "rule") {
          return <Text key={index} color={theme.dim}>────────────────────────</Text>;
        }
        if (block.kind === "code") {
          return (
            <Box key={index} flexDirection="column" backgroundColor={theme.codeBackground} paddingX={1} marginY={1}>
              <Box justifyContent="space-between">
                <Text color={theme.accent} bold>{block.language || "code"}</Text>
                <Text color={theme.dim}>CODE</Text>
              </Box>
              {block.content.split("\n").map((line, lineIndex) => <HighlightedCodeLine key={lineIndex} line={line} />)}
            </Box>
          );
        }
        return <Box key={index} marginTop={index ? 1 : 0}><InlineText value={block.content} /></Box>;
      })}
    </Box>
  );
}
