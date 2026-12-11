import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dropdownPlacement, filterOptions, Select, SelectMenu, selectedLabel, stepIndex } from "./select";

const MODELS = [
  { value: "a/model", label: "A · provider" },
  { value: "b/model", label: "B · provider" },
];

describe("themed dropdown", () => {
  it("names the current option on the trigger and keeps the list closed", () => {
    const html = renderToStaticMarkup(<Select label="模型" value="b/model" options={MODELS} onChange={() => {}} />);
    expect(html).toContain('aria-label="模型"');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("B · provider");
    // A closed picker must not paint rows: the list only exists once pressed.
    expect(html).not.toContain("role=\"listbox\"");
    expect(html).not.toContain("A · provider");
  });

  it("shows the placeholder and locks the trigger when nothing is configured", () => {
    const html = renderToStaticMarkup(<Select label="模型" value="" options={[]} placeholder="选择模型" disabled onChange={() => {}} />);
    expect(html).toContain("选择模型");
    expect(html).toMatch(/<button[^>]*aria-label="模型"[^>]*disabled/u);
  });

  it("falls back to the prompt when the stored value is gone", () => {
    expect(selectedLabel(MODELS, "removed", "选择模型")).toBe("选择模型");
    expect(selectedLabel(MODELS, "a/model")).toBe("A · provider");
  });

  it("draws every row with the theme, marking the chosen one", () => {
    const html = renderToStaticMarkup(<SelectMenu label="模型" value="a/model" options={MODELS} onPick={() => {}} left={40} top={60} />);
    expect(html).toContain('role="listbox"');
    expect(html).toContain('role="option"');
    expect(html).toContain("A · provider");
    expect(html).toContain("B · provider");
    expect(html).toMatch(/aria-selected="true"[^>]*>A · provider|>A · provider/u);
    expect(html).toMatch(/left:40px/u);
    expect(html).toMatch(/top:60px/u);
    // The list is our own markup: no <option>, so no OS-drawn white popup.
    expect(html).not.toContain("<option");
  });

  it("paints the list from the palette instead of the OS theme", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    // Electron/GTK paints a native popup white however the page is themed, so
    // the workbench list must be a real element with real colours.
    expect(css).toMatch(/\.ui-select-menu\s*\{[^}]*background:\s*var\(--panel-2\)/u);
    expect(css).toMatch(/\.ui-select-menu\s*\{[^}]*color:\s*var\(--fg\)/u);
    expect(css).toMatch(/\.ui-select-menu button\s*\{[^}]*color:\s*var\(--fg\)/u);
    expect(css).toMatch(/\.ui-select-menu button:hover[^{]*\{[^}]*background:\s*var\(--panel-3\)/u);
  });
});

describe("searching a long list", () => {
  const MODELS = [
    { value: "openai/gpt-5", label: "GPT-5 · openai" },
    { value: "openai/gpt-5-mini", label: "GPT-5 mini · openai" },
    { value: "anthropic/claude-sonnet", label: "Claude Sonnet · anthropic" },
    { value: "qwen/qwen3-coder", label: "Qwen3 Coder · qwen" },
  ];

  it("matches the label and the id, ignoring case", () => {
    expect(filterOptions(MODELS, "gpt").map(option => option.value))
      .toEqual(["openai/gpt-5", "openai/gpt-5-mini"]);
    expect(filterOptions(MODELS, "CLAUDE").map(option => option.value)).toEqual(["anthropic/claude-sonnet"]);
    // The provider is in the label, so one word finds the family.
    expect(filterOptions(MODELS, "qwen").map(option => option.value)).toEqual(["qwen/qwen3-coder"]);
  });

  it("narrows with every extra word", () => {
    expect(filterOptions(MODELS, "openai mini").map(option => option.value)).toEqual(["openai/gpt-5-mini"]);
    // Terms must all match: the same list, but never a union.
    expect(filterOptions(MODELS, "openai claude")).toEqual([]);
  });

  it("returns the untouched list for an empty query and nothing for a miss", () => {
    expect(filterOptions(MODELS, "  ")).toBe(MODELS);
    expect(filterOptions(MODELS, "no-such-model")).toEqual([]);
  });

  it("wraps the arrow-key cursor at both ends", () => {
    expect(stepIndex(3, -1, 1)).toBe(0);
    expect(stepIndex(3, -1, -1)).toBe(2);
    expect(stepIndex(3, 2, 1)).toBe(0);
    expect(stepIndex(3, 0, -1)).toBe(2);
    expect(stepIndex(0, 0, 1)).toBe(-1);
  });

  it("draws a focused filter input above only the matching rows", () => {
    const html = renderToStaticMarkup(<SelectMenu label="模型" value="b/model" options={filterOptions(MODELS, "claude")}
      onPick={() => {}} onQuery={() => {}} query="claude" active={0} left={40} top={60} maxHeight={200} />);
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-label="模型搜索"');
    expect(html).toContain('value="claude"');
    expect(html).toContain("Claude Sonnet · anthropic");
    expect(html).not.toContain("GPT-5 · openai");
    // The panel owns the placement, the list scrolls inside it.
    expect(html).toMatch(/class="ui-select-panel"[^>]*style="left:40px;top:60px;max-height:200px"/u);
  });

  it("says so when nothing matches instead of showing an empty box", () => {
    const html = renderToStaticMarkup(<SelectMenu label="模型" value="" options={[]} onPick={() => {}}
      onQuery={() => {}} query="zzz" emptyLabel="没有匹配的选项" />);
    expect(html).toContain("没有匹配的选项");
  });

  it("paints the search panel and its input from the palette", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.ui-select-panel\s*\{[^}]*background:\s*var\(--panel-2\)/u);
    expect(css).toMatch(/\.ui-select-search\s*\{[^}]*background:\s*var\(--panel\)/u);
    expect(css).toMatch(/\.ui-select-search\s*\{[^}]*color:\s*var\(--fg\)/u);
  });
});

describe("where the open list lands", () => {
  it("never shoves the panel to the top for a long list at the window bottom", () => {
    // The composer sits at the bottom of the window; 60 models used to make
    // `height - rows * 28` negative and pin the list at y=4.
    const spot = dropdownPlacement({ left: 120, top: 860, bottom: 886 }, 60, { width: 1400, height: 900 });
    expect(spot.top).toBeGreaterThan(8);
    expect(spot.top + spot.maxHeight).toBeLessThanOrEqual(900 - 8);
    // No room below a bottom-pinned composer, so it opens upward, still whole.
    expect(spot.top).toBeLessThan(860);
  });

  it("opens under the trigger when the window has room", () => {
    const spot = dropdownPlacement({ left: 40, top: 40, bottom: 66 }, 3, { width: 1200, height: 800 });
    expect(spot.top).toBe(70);
    expect(spot.maxHeight).toBe(102);
    expect(spot.bottom).toBeUndefined();
  });

  it("keeps the panel inside the window edges", () => {
    const spot = dropdownPlacement({ left: 1180, top: 700, bottom: 726 }, 8, { width: 1200, height: 760 });
    expect(spot.left).toBeGreaterThanOrEqual(8);
    expect(spot.left + 240).toBeLessThanOrEqual(1200);
    expect(spot.top).toBeGreaterThan(0);
    expect(spot.top + spot.maxHeight).toBeLessThanOrEqual(760);
  });

  it("pins a flipped panel to the trigger, because a filtered list can be one row tall", () => {
    // Anchoring the top at `trigger.top - maxHeight` assumed the panel always
    // filled its cap; typing one match shrank it and left a huge gap.
    const spot = dropdownPlacement({ left: 120, top: 860, bottom: 886 }, 60, { width: 1400, height: 900 });
    expect(spot.bottom).toBe(44);
    expect(spot.bottom! + spot.maxHeight).toBeLessThanOrEqual(900 - 8);
  });

  it("still shows a few rows in a very short window", () => {
    const spot = dropdownPlacement({ left: 10, top: 20, bottom: 46 }, 5, { width: 900, height: 160 });
    expect(spot.maxHeight).toBeGreaterThanOrEqual(96);
    expect(spot.top + spot.maxHeight).toBeLessThanOrEqual(160);
    expect(spot.top).toBeGreaterThan(0);
  });
});
