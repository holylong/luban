import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DesktopStatusBar } from "./desktop";

type Store = Parameters<typeof DesktopStatusBar>[0]["store"];

/** One turn reported its token usage: 10k input, 9k of it served from cache. */
const usage = { id: "u1", kind: "usage" as const, input: 10_000, output: 500, cached: 9_000 };
const store = {
  connected: true, project: "luban", node: { workspace: "/w/luban", version: "2.11.13" },
  file: { lines: 12, language: "TypeScript" }, events: [{ event: usage }],
} as unknown as Store;

const html = (state: Store = store): string => renderToStaticMarkup(<DesktopStatusBar store={state} />);
/** The right-aligned group only: what the bar shows at its right end. */
const rightGroup = (markup: string): string => /<div class="desktop-status-right">([\s\S]*?)<\/div>/.exec(markup)?.[1] ?? "";

describe("desktop status bar layout", () => {
  // The cache hit rate used to sit right after the connection light, so the
  // one number that describes the conversation competed with luban's own
  // state. It belongs to the project/file group at the right end.
  it("keeps the cache hit rate in the right-hand group", () => {
    const markup = html();
    const right = rightGroup(markup);
    expect(right).toContain("desktop-cache-rate");
    expect(right).toContain("缓存命中 90.0%");
    expect(right).toContain("luban");
    expect(right).toContain("12 行 · TypeScript");
    // The connection light and the docks keep the left end of the bar.
    const left = markup.slice(0, markup.indexOf('<div class="desktop-status-right">'));
    expect(left).toContain("本地 Agent 已连接");
    expect(left).toContain("update-dock");
    expect(left).not.toContain("desktop-cache-rate");
  });

  it("pushes that group to the right end with an auto margin", () => {
    const css = readFileSync(new URL("./desktop.css", import.meta.url), "utf8");
    const block = /\.desktop-status-right \{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(block).toContain("margin-left: auto");
    // The old direct-child rule would leave the group anchored to the left
    // whenever the bar has no cache numbers to show. It must be gone.
    expect(css).not.toContain(".desktop-status > span:nth-last-child(2)");
    expect(css).toContain(".desktop-status > span:not(.dot)");
  });

  it("shows no cache chip before a model reports usage", () => {
    const markup = html({ ...store, events: [] } as Store);
    expect(markup).not.toContain("desktop-cache-rate");
    // The project and file cells keep their slot without it.
    expect(rightGroup(markup)).toContain("12 行 · TypeScript");
  });
});
