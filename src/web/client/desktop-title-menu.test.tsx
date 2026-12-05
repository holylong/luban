import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TitleMenuPanel } from "./desktop";
import type { DesktopMenuItem } from "./desktop-bridge";

const css = readFileSync(new URL("./desktop.css", import.meta.url), "utf8");
const noop = (): void => {};
const render = (items: DesktopMenuItem[]): string => renderToStaticMarkup(<TitleMenuPanel items={items} onSelect={noop} />);
const recent = (label: string, detail: string | undefined, index: number): DesktopMenuItem =>
  ({ label, detail, path: [2, index], enabled: true });

describe("desktop title menu", () => {
  it("shows the recent name first and keeps the folder as a hint", () => {
    const markup = render([
      { label: "最近打开的文件", path: [2], enabled: true, children: [
        recent("desktop.tsx", "src/web/client", 0),
        recent("desktop.css", "src/web/client", 1),
      ] },
    ]);
    // The label used to be the whole path, so two files in one folder rendered
    // as the same truncated line.
    expect(markup).toContain('<span class="desktop-title-entry-name">desktop.tsx</span>');
    expect(markup).toContain('<span class="desktop-title-entry-name">desktop.css</span>');
    expect(markup).toContain('<span class="desktop-title-entry-detail">src/web/client</span>');
    expect(markup).toContain('title="src/web/client/desktop.tsx"');
  });

  it("only greys a row the native menu really disabled", () => {
    expect(render([{ label: "关于 luban", path: [0], enabled: true }])).not.toContain("disabled");
    expect(render([{ label: "暂无记录", path: [0], enabled: false }])).toContain("disabled");
  });

  it("renders submenu parents as ordinary rows, not as dim labels", () => {
    const markup = render([{ label: "最近打开的文件夹", path: [1], enabled: true, children: [recent("luban", "~/WorkStation/agi", 0)] }]);
    expect(markup).toContain('<details class="desktop-title-submenu"');
    // Only the top-level strip is dim; a nested summary was the same colour as a
    // disabled row and read as unclickable.
    expect(css).toContain(".desktop-titlebar > details { color: var(--dim); }");
    expect(css).toContain(".desktop-title-submenu { color: var(--fg); }");
    expect(css).not.toContain(".desktop-titlebar details { position: relative; color: var(--dim); }");
  });

  it("sizes a menu by its content instead of clipping every row at one width", () => {
    expect(css).toContain("width: max-content");
    expect(css).toContain(".desktop-title-entry-detail { flex: 1 1 auto;");
  });
});
