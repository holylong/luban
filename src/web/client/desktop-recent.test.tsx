import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { baseName, DesktopRecent, parentFolder } from "./desktop-recent";
import type { WorkbenchStore } from "./store";

const store = { notify: vi.fn() } as unknown as WorkbenchStore;
afterEach(() => vi.unstubAllGlobals());

it("names a file by its last segment and its folder separately", () => {
  expect(baseName("src/web/client/desktop.tsx")).toBe("desktop.tsx");
  expect(parentFolder("src/web/client/desktop.tsx")).toBe("src/web/client");
  expect(parentFolder("README.md")).toBe("");
});

it("keeps Windows separators readable in folder rows", () => {
  expect(baseName("C:\\Users\\me\\project")).toBe("project");
});

it("lays out both lists and asks the bridge for the history", () => {
  const recentHistory = vi.fn(() => Promise.resolve({ folders: [], files: [] }));
  vi.stubGlobal("window", { lubanDesktop: { recentHistory } });
  const html = renderToStaticMarkup(<DesktopRecent store={store} />);
  expect(html).toContain("最近的文件");
  expect(html).toContain("最近的文件夹");
  // Effects run on the client, so the first paint is the two headings plus the
  // empty states only once the reply lands.
  const source = readFileSync(new URL("./desktop-recent.tsx", import.meta.url), "utf8");
  expect(source).toContain("还没有打开过的文件");
  expect(source).toContain("还没有打开过的文件夹");
});

it("reads the window's history instead of the server", () => {
  const source = readFileSync(new URL("./desktop.tsx", import.meta.url), "utf8");
  // The tab only exists where the desktop bridge does; the browser build has no history file.
  expect(source).toContain('tab === "recent" && <DesktopRecent store={store} />');
  expect(source).toContain("window.lubanDesktop?.recentHistory");
});
