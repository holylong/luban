import { describe, expect, it } from "vitest";
import { countHits, findHits, findSegments, hitLabel, MAX_FIND_HITS, selectionQuery, stepHit } from "./desktop-find";

describe("editor find", () => {
  const content = "const a = 1;\nconst b = 2;\nconst c = 1;\n";

  it("finds every occurrence, including several on one line", () => {
    const hits = findHits("a a a", "a");
    expect(hits.map(hit => hit.start)).toEqual([0, 2, 4]);
    expect(findHits(content, "const").length).toBe(3);
    expect(findHits(content, "1").length).toBe(2);
  });

  it("does not find overlapping copies of its own hit", () => {
    expect(findHits("aaaa", "aa").map(hit => hit.start)).toEqual([0, 2]);
    expect(countHits("aaaa", "aa")).toBe(2);
  });

  it("counts past the paint cap but paints only the cap", () => {
    const many = "x".repeat(MAX_FIND_HITS + 10);
    expect(findHits(many, "x").length).toBe(MAX_FIND_HITS);
    expect(countHits(many, "x")).toBe(MAX_FIND_HITS + 10);
    expect(hitLabel(0, MAX_FIND_HITS + 10, true)).toBe(`1 / ${MAX_FIND_HITS + 10}+ 处`);
  });

  it("wraps next and previous around both ends", () => {
    expect(stepHit(-1, 3, 1)).toBe(0);
    expect(stepHit(-1, 3, -1)).toBe(2);
    expect(stepHit(2, 3, 1)).toBe(0);
    expect(stepHit(0, 3, -1)).toBe(2);
    expect(stepHit(0, 0, 1)).toBe(-1);
  });

  it("says what the status line should show", () => {
    expect(hitLabel(-1, 0)).toBe("没有匹配");
    expect(hitLabel(-1, 4)).toBe("0 / 4 处");
    expect(hitLabel(2, 4)).toBe("3 / 4 处");
  });

  it("splits the buffer into paint runs without losing a character", () => {
    const sentences = "foo bar foo baz";
    const hits = findHits(sentences, "foo");
    const segments = findSegments(sentences, hits);
    expect(segments.map(segment => segment.text).join("")).toBe(sentences);
    expect(segments.filter(segment => segment.hit >= 0).map(segment => segment.text)).toEqual(["foo", "foo"]);
    // Newlines stay inside the runs: the layer is a single <pre>.
    expect(findSegments(content, findHits(content, "const")).map(segment => segment.text).join("")).toBe(content);
  });

  it("returns the whole buffer as plain text when nothing matches", () => {
    expect(findSegments("abc", [])).toEqual([{ text: "abc", hit: -1 }]);
    expect(findSegments("", [])).toEqual([]);
  });

  it("seeds Ctrl+F from the selection, trimmed like a browser does", () => {
    expect(selectionQuery("  foo  ")).toBe("foo");
    expect(selectionQuery("\n\tconst a = 1;\n")).toBe("const a = 1;");
    expect(selectionQuery("中文 词")).toBe("中文 词");
  });

  it("keeps the previous query when the selection is empty or spans lines", () => {
    expect(selectionQuery("")).toBe("");
    expect(selectionQuery("   \n\t ")).toBe("");
    expect(selectionQuery("first\nsecond")).toBe("");
    expect(selectionQuery("first\r\nsecond")).toBe("");
  });
});
