import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DesktopGit, DesktopSearch } from "./desktop-workspace-tools";

// Both panels read the preload bridge off window; the node test environment has
// no window, so the stub stands in for it. Effects do not run in static markup.
function withBridge<T>(bridge: Record<string, unknown>, render: () => T): T {
  const scope = globalThis as { window?: unknown };
  const previous = scope.window;
  scope.window = { lubanDesktop: bridge };
  try { return render(); } finally { scope.window = previous; }
}
const openFile = (): Promise<void> => Promise.resolve();

describe("desktop git panel", () => {
  const html = withBridge({ gitChanges: () => Promise.resolve([]), gitInfo: () => Promise.resolve({ branch: "main", upstream: "", ahead: 0, behind: 0, detached: false }),
    gitStage: () => Promise.resolve(""), gitDiff: () => Promise.resolve(""), gitCommit: () => Promise.resolve({ output: "", info: {} }), gitPush: () => Promise.resolve({ output: "", info: {} }) },
    () => renderToStaticMarkup(<DesktopGit openFile={openFile} />));

  it("offers a commit box and a push button next to the staged rows", () => {
    expect(html).toContain('aria-label="提交信息"');
    expect(html).toContain("提交");
    expect(html).toContain("推送");
  });

  it("keeps 提交 disabled until something is staged and a message is typed", () => {
    expect(html).toMatch(/<button disabled="">提交<\/button>/u);
  });

  it("hides the commit box when the bridge cannot commit", () => {
    const bare = withBridge({}, () => renderToStaticMarkup(<DesktopGit openFile={openFile} />));
    expect(bare).not.toContain('aria-label="提交信息"');
  });
});

describe("desktop search panel", () => {
  it("searches while typing instead of waiting for the button", () => {
    const source = readSource();
    expect(source).toMatch(/window\.setTimeout\(\(\) => \{ void run\(terms\); \}, 250\)/u);
    expect(source).not.toMatch(/onSubmit=\{event => \{ event\.preventDefault\(\); void search\(\); \}\}/u);
  });

  it("renders the search box and the manual shortcut", () => {
    const html = withBridge({ searchFiles: () => Promise.resolve({ results: [], truncated: false }) },
      () => renderToStaticMarkup(<DesktopSearch openFile={openFile} />));
    expect(html).toContain("搜索项目内容");
    expect(html).toContain(">搜索</button>");
  });
});

function readSource(): string {
  return require("node:fs").readFileSync(new URL("./desktop-workspace-tools.tsx", import.meta.url), "utf8");
}
