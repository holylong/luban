import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dropdownPlacement, Select, SelectMenu, selectedLabel } from "./select";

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
  });

  it("keeps the panel inside the window edges", () => {
    const spot = dropdownPlacement({ left: 1180, top: 700, bottom: 726 }, 8, { width: 1200, height: 760 });
    expect(spot.left).toBeGreaterThanOrEqual(8);
    expect(spot.left + 240).toBeLessThanOrEqual(1200);
    expect(spot.top).toBeGreaterThan(0);
    expect(spot.top + spot.maxHeight).toBeLessThanOrEqual(760);
  });

  it("still shows a few rows in a very short window", () => {
    const spot = dropdownPlacement({ left: 10, top: 20, bottom: 46 }, 5, { width: 900, height: 160 });
    expect(spot.maxHeight).toBeGreaterThanOrEqual(96);
    expect(spot.top + spot.maxHeight).toBeLessThanOrEqual(160);
    expect(spot.top).toBeGreaterThan(0);
  });
});
