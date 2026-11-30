import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ratioOffset, scrollRatio } from "./desktop-scroll-memory";

const box = (scrollTop: number, scrollHeight: number, clientHeight: number) => ({ scrollTop, scrollHeight, clientHeight });

it("measures how far down a scroll box stands", () => {
  expect(scrollRatio(box(0, 4000, 600))).toBe(0);
  expect(scrollRatio(box(1700, 4000, 600))).toBe(0.5);
  expect(scrollRatio(box(3400, 4000, 600))).toBe(1);
  // Over-scrolled (elastic scrolling, stale layout) never leaves 0…1.
  expect(scrollRatio(box(9000, 4000, 600))).toBe(1);
  expect(scrollRatio(box(-40, 4000, 600))).toBe(0);
  // A document that fits has no range and no position.
  expect(scrollRatio(box(0, 600, 600))).toBe(0);
  expect(scrollRatio(box(120, 600, 600))).toBe(0);
  expect(scrollRatio(box(10, 400, 600))).toBe(0);
  expect(scrollRatio({ scrollTop: Number.NaN, scrollHeight: 4000, clientHeight: 600 })).toBe(0);
});

it("lands at the same ratio in a box of a different height", () => {
  expect(ratioOffset(0.5, box(0, 4000, 600))).toBe(1700);
  expect(ratioOffset(0.5, box(0, 12000, 600))).toBe(5700);
  expect(ratioOffset(0, box(0, 12000, 600))).toBe(0);
  expect(ratioOffset(1, box(0, 12000, 600))).toBe(11400);
  expect(ratioOffset(2, box(0, 12000, 600))).toBe(11400);
  expect(ratioOffset(-1, box(0, 12000, 600))).toBe(0);
  expect(ratioOffset(Number.NaN, box(0, 12000, 600))).toBe(0);
  expect(ratioOffset(0.7, box(0, 500, 600))).toBe(0);
  // Whole pixels only: an offset applied to scrollTop is rounded anyway.
  expect(Number.isInteger(ratioOffset(0.333, box(0, 1000, 0)))).toBe(true);
});

it("carries the reading position from the editor into the preview", () => {
  // The reported bug: 400 lines of Markdown, scrolled 60% down in the textarea,
  // then 预览 opened at the top. The preview answers the same ratio, not 0.
  const editor = box(2040, 4000, 600);
  const previewReady = box(0, 2600, 900);
  expect(ratioOffset(scrollRatio(editor), previewReady)).toBe(1020);
  // …and back: the preview scrolls a shorter page, so the editor is aimed by
  // ratio as well, not by the preview's pixel offset.
  const preview = box(1020, 2600, 900);
  expect(ratioOffset(scrollRatio(preview), editor)).toBe(2040);
});

it("keeps the position at the top when there was nothing to scroll", () => {
  expect(ratioOffset(scrollRatio(box(0, 300, 600)), box(0, 9000, 600))).toBe(0);
});

it("styles the scrollbar as a visible control, not a hairline", () => {
  const css = readFileSync(new URL("./desktop.css", import.meta.url), "utf8");
  // --line is a border colour: a thumb painted in it was invisible on --bg.
  expect(css).not.toContain("scrollbar-color: var(--line)");
  expect(css).toMatch(/\.desktop-app ::-webkit-scrollbar \{ width: 14px; height: 14px; \}/u);
  expect(css).toContain(".desktop-app ::-webkit-scrollbar-thumb { border: 3px solid transparent; border-radius: 999px; background-clip: padding-box; background-color: color-mix(in srgb, var(--dim) 70%, transparent); }");
  expect(css).toContain(".desktop-app ::-webkit-scrollbar-thumb:hover { background-color: var(--dim); }");
  expect(css).toContain(".desktop-app ::-webkit-scrollbar-thumb:active { background-color: var(--fg); }");
  // The standard property is scoped to engines without ::-webkit-scrollbar:
  // setting it on Blink would switch back to the thin native bar.
  expect(css).toContain("@supports not selector(::-webkit-scrollbar)");
});

it("attaches the position to the same element the preview scrolls", () => {
  const css = readFileSync(new URL("./desktop.css", import.meta.url), "utf8");
  const markdown = readFileSync(new URL("./desktop-markdown-view.tsx", import.meta.url), "utf8");
  const table = readFileSync(new URL("./desktop-csv-view.tsx", import.meta.url), "utf8");
  // The ratio is measured on the scrolling box, so the ref must sit on the
  // element that actually has overflow: auto.
  expect(css).toMatch(/\.desktop-markdown-doc \{[^}]*overflow: auto/u);
  expect(markdown).toContain('<div className="desktop-markdown-doc" role="document" aria-label={`预览 ${path}`} ref={scrollRef} onScroll={onScroll}>');
  expect(css).toMatch(/\.desktop-csv-scroll \{[^}]*overflow/u);
  expect(table).toContain('<div className="desktop-csv-scroll" ref={scrollRef} onScroll={onScroll}>');
});
