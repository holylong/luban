import { describe, expect, it } from "vitest";
import { selectedTranscriptText, selectionSpan, splitBySelection } from "./transcript-selection.js";

describe("transcript selection", () => {
  it("copies a drag across wrapped rows in either direction", () => {
    const lines = ["abc中文", "next line", "tail"];
    const selection = { anchor: { row: 2, column: 2 }, focus: { row: 0, column: 3 } };
    expect(selectedTranscriptText(lines, selection)).toBe("中文\nnext line\nta");
    expect(selectionSpan(lines[0]!, 0, selection)).toEqual({ start: 3, end: 5 });
  });

  it("returns no span outside the selection range", () => {
    const selection = { anchor: { row: 1, column: 0 }, focus: { row: 1, column: 4 } };
    expect(selectionSpan("abcdef", 0, selection)).toBeNull();
    expect(selectionSpan("abcdef", 2, selection)).toBeNull();
  });

  it("fills only the dragged cells, never the whole row", () => {
    // A two-character drag inside a longer row: the fill covers "中文" and
    // nothing else, so the row is not repainted end to end.
    expect(splitBySelection("  abc中文tail", 0, { start: 5, end: 7 })).toEqual([
      { text: "  abc", selected: false },
      { text: "中文", selected: true },
      { text: "tail", selected: false },
    ]);
    // Runs after the first one only see their own slice.
    expect(splitBySelection("tail", 7, { start: 5, end: 7 })).toEqual([{ text: "tail", selected: false }]);
    expect(splitBySelection("tail", 7, { start: 9, end: 10 })).toEqual([
      { text: "ta", selected: false }, { text: "i", selected: true }, { text: "l", selected: false },
    ]);
    // A selection that starts at the first cell keeps no leading empty piece.
    expect(splitBySelection("abc", 0, { start: 0, end: 2 })).toEqual([
      { text: "ab", selected: true }, { text: "c", selected: false },
    ]);
    expect(splitBySelection("abc", 0, { start: 1, end: 3 })).toEqual([
      { text: "a", selected: false }, { text: "bc", selected: true },
    ]);
    expect(splitBySelection("abc", 0, null)).toEqual([{ text: "abc", selected: false }]);
    expect(splitBySelection("abc", 0, { start: 3, end: 3 })).toEqual([{ text: "abc", selected: false }]);
  });

  it("treats an empty selection as no span", () => {
    const selection = { anchor: { row: 0, column: 2 }, focus: { row: 0, column: 2 } };
    expect(selectionSpan("abcdef", 0, selection)).toBeNull();
  });
});
