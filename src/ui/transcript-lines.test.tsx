import React from "react";
import { renderToString, Box } from "ink";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it, vi } from "vitest";
import * as terminal from "./terminal-capabilities.js";
import { createTranscriptLayout, transcriptLines, TranscriptLineView } from "./transcript-lines.js";
import { buildTranscript } from "./transcript-blocks.js";
import { listWindow } from "./scroll.js";
import { displayWidth } from "./input-layout.js";
import { selectedTranscriptText } from "./transcript-selection.js";

const options = { expanded: true, width: 30 };
describe("physical transcript rows", () => {
  it("reuses completed paragraphs while rechecking the structure of a streamed answer", () => {
    const layout = createTranscriptLayout();
    const first = "## 小节\n\n- **完成**\n";
    const tail = { id: "stream", kind: "assistant" as const, text: first, lines: 1 };
    const history = buildTranscript([], options);
    const initial = layout(history, [tail], 12);
    for (const suffix of ["- 正在**", "- 正在**输出**", "```ts\nabc", "```ts\nabc\n```\n> 文本", "", "  - 完成"]) {
      tail.text = first + suffix;
      const result = layout(history, [tail], 12);
      expect(result).toEqual(transcriptLines([tail], 12));
      expect(result[1]).toBe(initial[1]);
      expect(result[3]).toBe(initial[3]);
    }
    for (const text of ["# 小节", "### 小节", "1. 内容", "2. 内容", "   2. 内容", "```js\nabc", "```ts\nabc"]) {
      tail.text = text;
      expect(layout(history, [tail], 12)).toEqual(transcriptLines([tail], 12));
    }
  });

  it("reuses stable history through tool updates without freezing edits, tones or selection", () => {
    const layout = createTranscriptLayout();
    const answer = { id: "a", kind: "assistant" as const, text: "内容", lines: 1 };
    const history = (preview: string) => buildTranscript([], {
      ...options, edits: [{ id: "e", name: "edit_file", preview }],
    });
    const before = layout([answer, ...history("Edited a.ts (+1 -1)\n  1 -old\n  1 +new")], [], 40);
    const blocks = [{ ...answer }, ...history("Edited b.ts (+1 -1)\n  1 -left\n  1 +right")];
    const after = layout(blocks, [], 40);
    expect(after).toEqual(transcriptLines(blocks, 40));
    expect(after[1]).toBe(before[1]);
    expect(selectedTranscriptText(after, { anchor: { row: 1, column: 0 }, focus: { row: 1, column: 4 } })).toBe("内容");
    expect(layout([{ ...answer, tone: "red" }], [], 40)[1]?.tone).toBe("red");
  });

  it("reuses history rows while re-parsing the growing Markdown tail", () => {
    const history = buildTranscript([{ role: "assistant", content: "历史中文\n```ts\nconst old = 1;\n```" }], options);
    const layout = createTranscriptLayout();
    const prepared = layout(history, [], 30);
    for (const text of ["正在输出 **", "正在输出 **加粗**", "```ts\nconst live = 2;", "```ts\nconst live = 2;\n```\n结束"]) {
      const tail = [{ id: "streaming", kind: "assistant" as const, text, lines: 1 }];
      const result = layout(history, tail, 30);
      expect(result).toEqual(transcriptLines([...history, ...tail], 30));
      for (let i = 0; i < prepared.length; i++) expect(result[i]).toBe(prepared[i]);
    }
    expect(layout(history, [], 30)).toBe(prepared);
  });

  it("invalidates prepared rows on width, session and execution-detail changes", () => {
    const layout = createTranscriptLayout();
    const history = buildTranscript([{ role: "user", content: "中文内容".repeat(10) }], options);
    const wide = layout(history, [], 30);
    const narrow = layout(history, [], 15);
    expect(narrow).toEqual(transcriptLines(history, 15));
    expect(narrow).not.toBe(wide);
    const preview = "Edited a.ts (+1 -1)\n     1 -old\n     1 +new";
    const restored = buildTranscript([], { ...options, edits: [{ id: "e", name: "edit_file", preview }] });
    expect(layout(restored, [], 30)).toEqual(transcriptLines(restored, 30));
    const empty = layout([], [], 30);
    expect(empty).toEqual([]);
    expect(layout(history, [], 30)).not.toBe(wide);
  });

  it("scrolls inside a long reply instead of repeating its tail", () => {
    const text = Array.from({ length: 80 }, (_, index) => `line-${index}`).join("\n");
    const rows = transcriptLines(buildTranscript([{ role: "assistant", content: text }], options), 30);
    const page = (offset: number) => {
      const view = listWindow(rows.length, 8, offset);
      return rows.slice(view.start, view.end).map(row => row.text);
    };
    expect(page(0)).toContain("line-79");
    expect(page(2)).toContain("line-77");
    expect(page(2)).not.toContain("line-79");
    expect(page(1000)).toContain("line-0");
  });

  it("paints a drag on individual cells without changing the row's text", () => {
    const rows = transcriptLines(buildTranscript([{ role: "assistant", content: "alpha beta gamma\n\n```ts\nconst x = 1;\n```" }], options), 30);
    const prose = rows.find(row => row.kind === "text" && row.text.includes("beta"))!;
    const code = rows.find(row => row.kind === "code")!;
    for (const [row, start, end] of [[prose, 6, 10], [code, 0, 5], [prose, 0, 3]] as const) {
      const output = renderToString(
        <Box flexDirection="column"><TranscriptLineView line={row} selection={{ start, end }} /></Box>,
        { columns: 30 },
      );
      // Slicing must not duplicate, drop or reorder the row it decorates.
      expect(stripVTControlCharacters(output).trimEnd()).toBe(row.text.trimEnd());
    }
  });

  it("keeps Chinese prose and code inside the physical width", () => {
    const rows = transcriptLines(buildTranscript([{ role: "assistant", content: "中文内容".repeat(15) + "\n```ts\n" + "const x = 123; ".repeat(10) + "\n```" }], options), 20);
    expect(rows.every(row => displayWidth(row.text) <= 20)).toBe(true);
    const output = renderToString(<Box flexDirection="column">{rows.map(row => <TranscriptLineView key={row.id} line={row} />)}</Box>, { columns: 20 });
    expect(output.split("\n")).toHaveLength(rows.length);
  });

  it("retains restored edits with counts and before/after line numbers once", () => {
    const preview = "Edited src/a.ts (+1 -1)\n     2 -old\n     2 +new";
    const edits = [{ id: "saved", name: "edit_file", preview }];
    const restored = buildTranscript([], { ...options, edits });
    const rows = transcriptLines(restored, 80);
    expect(rows.map(row => row.text).join("\n")).toContain(preview);
    const messages = [{ role: "tool" as const, tool_call_id: "saved", name: "edit_file", content: preview, editPreview: preview }];
    expect(buildTranscript(messages, { ...options, edits })).toHaveLength(1);
  });

  it("keeps both sides of a wide edit visible inside a one-line transcript row", () => {
    const preview = "Edited a.ts (+1 -1)\n     1 -old code\n     1 +new code";
    const blocks = buildTranscript(
      [{ role: "tool" as const, name: "edit_file", tool_call_id: "edit-1", content: preview, editPreview: preview }],
      { expanded: true, width: 120 },
    );
    const rows = transcriptLines(blocks, 120);
    const output = renderToString(
      <Box flexDirection="column">
        {rows.map(row => <Box key={row.id} height={1} flexShrink={0}><TranscriptLineView line={row} /></Box>)}
      </Box>,
      { columns: 120 },
    );
    // The split row must fill the row width; a content-sized box collapsed the
    // two halves to nothing and left only the divider, so the code vanished
    // until Ctrl+Y switched to the plain selectable renderer.
    const line = output.split("\n").find(text => text.includes("old code"));
    expect(line).toBeDefined();
    expect(line).toContain("│");
    expect(line).toContain("new code");
  });

  it("keeps nested tasks aligned and heading levels intact on Windows", () => {
    const text = "# 总览\r\n### 任务\r\n- 父项\r\n  - [x] **中文内容**\r\n  - [ ] 下一";
    const rows = transcriptLines(buildTranscript([{ role: "assistant", content: text }], options), 8);
    expect(rows.filter(row => row.headingLevel).map(row => row.headingLevel)).toEqual([1, 3]);
    expect(rows.slice(-5).map(row => row.text)).toEqual(["• 父项", "  ☑ 中文", "    内容", "  ☐ 下一", ""]);
    expect(rows.at(-3)?.spans?.at(-1)).toEqual({ text: "内容", bold: true });
  });

  it("measures plain task prefixes before wrapping and leaves prose and code alone", () => {
    const mock = vi.spyOn(terminal, "terminalCapabilities").mockReturnValue(
      terminal.detectTerminalCapabilities({}, { isTTY: true, platform: "win32" }));
    try {
      const text = "- [x] **中文内容**\n- [ ] 继续\n\n> 甲·乙\n\n```ts\n'✓→…'\n```";
      const rows = transcriptLines(buildTranscript([{ role: "assistant", content: text }], options), 8);
      expect(rows.map(row => row.text)).toEqual(expect.arrayContaining(["[x] 中文", "    内容", "[ ] 继续", "| 甲·乙", "'✓→…'"]));
      expect(rows.every(row => displayWidth(row.text) <= 8)).toBe(true);
      expect(rows.find(row => row.text === "    内容")?.spans?.at(-1)).toEqual({ text: "内容", bold: true });
    } finally {
      mock.mockRestore();
    }
  });

  it("keeps styles aligned over hard breaks during incremental output", () => {
    const layout = createTranscriptLayout();
    const history = buildTranscript([], options);
    for (const suffix of ["", "更多", "更多**", "更多** end"]) {
      const content = "first\n**中文\n第二行" + suffix;
      const rows = layout(history, buildTranscript([{ role: "assistant", content }], options), 6);
      for (const row of rows.filter(row => row.spans)) {
        expect(row.spans!.map(span => span.text).join("")).toBe(row.text);
      }
      if (suffix.endsWith("end")) {
        expect(rows.flatMap(row => row.spans ?? []).filter(span => span.bold).map(span => span.text).join("")).toBe("中文第二行更多");
      }
    }
  });

  it("preserves Markdown styles across Chinese and emoji line wraps", () => {
    const text = "**中文😀加粗内容继续** `inline-code-long`";
    const rows = transcriptLines(buildTranscript([{ role: "assistant", content: text }], options), 10);
    const styled = rows.filter(row => row.spans?.length);
    expect(styled.length).toBeGreaterThan(2);
    expect(styled.map(row => row.text).join("")).toBe("中文😀加粗内容继续 inline-code-long");
    expect(styled.flatMap(row => row.spans ?? []).filter(span => span.bold).map(span => span.text).join("")).toBe("中文😀加粗内容继续");
    expect(styled.flatMap(row => row.spans ?? []).filter(span => span.code).map(span => span.text).join("")).toBe("inline-code-long");
    for (const row of styled) {
      expect(row.spans!.map(span => span.text).join("")).toBe(row.text);
      expect(displayWidth(row.text)).toBeLessThanOrEqual(10);
    }
    const output = renderToString(<Box flexDirection="column">{rows.map(row => <TranscriptLineView key={row.id} line={row} />)}</Box>, { columns: 10 });
    expect(output.split("\n")).toHaveLength(rows.length);
    expect(output).not.toContain("**");
    expect(output).not.toContain("`");
  });

  it("separates paragraphs and indents wrapped numbered list items", () => {
    const text = "## 结果\n\n已完成\n\n1. **abcdefghijklm**\n2. 下一项\n\n验证通过";
    const rows = transcriptLines(buildTranscript([{ role: "assistant", content: text }], options), 12);
    expect(rows.map(row => row.text)).toEqual([
      "luban", "结果", "", "已完成", "",
      "1. abcdefghi", "   jklm", "2. 下一项", "", "验证通过", "",
    ]);
    expect(rows.find(row => row.text === "   jklm")?.spans).toEqual([
      { text: "   " }, { text: "jklm", bold: true },
    ]);
    const restored = JSON.parse(JSON.stringify([{ role: "assistant", content: text }]));
    expect(transcriptLines(buildTranscript(restored, options), 12)).toEqual(rows);
  });

  it("copies formatted rows with link destinations and no style markers", () => {
    const text = "**完成**：查看 [文档](https://example.com/docs) 和 `代码`";
    const rows = transcriptLines(buildTranscript([{ role: "assistant", content: text }], options), 24);
    const last = rows.length - 2;
    const copied = selectedTranscriptText(rows.map(row => row.text), {
      anchor: { row: 1, column: 0 },
      focus: { row: last, column: displayWidth(rows[last]!.text) },
    });
    expect(copied).toBe(rows.slice(1, last + 1).map(row => row.text).join("\n"));
    expect(copied.replaceAll("\n", "")).toBe("完成：查看 文档 (https://example.com/docs) 和 代码");
  });

  it("shows user text literally with an explicit speaker", () => {
    const rows = transcriptLines(buildTranscript([{ role: "user", content: "# heading\n*literal*" }], options), 30);
    expect(rows.map(row => row.text)).toEqual(["你", "  # heading", "  *literal*", ""]);
  });
});
