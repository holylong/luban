import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { fileMenuEntries, FileMenu, joinPath, menuPosition, nameProblem, parentPath } from "./desktop-file-menu";
import type { DesktopBridge } from "./desktop-bridge";

const bridge = {} as DesktopBridge;
const actions = (target: Parameters<typeof fileMenuEntries>[0], options?: Parameters<typeof fileMenuEntries>[1]): string[] =>
  fileMenuEntries(target, options).map(entry => entry.action);

describe("file menu contents", () => {
  it("offers the VS Code edit group on a file", () => {
    expect(actions({ path: "src/app.ts", type: "file" }))
      .toEqual(["open", "reference", "reveal", "terminal", "cut", "copy", "paste", "duplicate", "copy-path", "copy-relative", "copy-name", "rename", "trash"]);
  });

  it("adds the create actions only for a folder", () => {
    expect(actions({ path: "src", type: "dir" }))
      .toEqual(["open", "reference", "reveal", "terminal", "new-file", "new-folder", "cut", "copy", "paste", "duplicate", "copy-path", "copy-relative", "copy-name", "rename", "trash"]);
  });

  it("creates, pastes and refreshes on empty space", () => {
    expect(actions(undefined)).toEqual(["new-file", "new-folder", "paste", "refresh"]);
  });

  it("disables paste until the tree holds a copy or a cut", () => {
    expect(fileMenuEntries({ path: "src/app.ts", type: "file" }).find(entry => entry.action === "paste")?.disabled).toBe(true);
    expect(fileMenuEntries({ path: "src/app.ts", type: "file" }, { canPaste: true }).find(entry => entry.action === "paste")?.disabled).toBe(false);
    expect(fileMenuEntries(undefined, { canPaste: true }).find(entry => entry.action === "paste")?.disabled).toBe(false);
  });

  it("marks every disk action as desktop-only", () => {
    const needsDesktop = fileMenuEntries({ path: "src", type: "dir" }).filter(entry => entry.needsDesktop).map(entry => entry.action);
    expect(needsDesktop).toEqual(["reveal", "terminal", "new-file", "new-folder", "cut", "copy", "paste", "duplicate", "copy-path", "copy-relative", "copy-name", "rename", "trash"]);
  });

  it("groups the entries the way a code editor does", () => {
    const entries = fileMenuEntries({ path: "src", type: "dir" });
    expect(entries.filter(entry => entry.gap).map(entry => entry.action))
      .toEqual(["new-file", "copy-path", "rename"]);
  });

  it("names the path and rename actions the way VS Code labels them", () => {
    const labels = fileMenuEntries({ path: "src/app.ts", type: "file" }).map(entry => entry.label);
    expect(labels).toContain("复制路径");
    expect(labels).toContain("复制相对路径");
    expect(labels).toContain("复制文件名");
    expect(labels).toContain("复制副本");
    expect(labels).toContain("在文件管理器中显示");
    expect(labels).toContain("在终端中打开所在文件夹");
  });
});

describe("file menu paths", () => {
  it("splits a workspace path into parent and name", () => {
    expect(parentPath("src/app.ts")).toBe("src");
    expect(parentPath("README.md")).toBe("");
    expect(parentPath("a/b/c.ts")).toBe("a/b");
    expect(joinPath("src", "app.ts")).toBe("src/app.ts");
    expect(joinPath("", "app.ts")).toBe("app.ts");
  });

  it("refuses the names the workspace service would reject", () => {
    expect(nameProblem("app.ts")).toBeUndefined();
    expect(nameProblem("  ")).toMatch(/不能为空/);
    expect(nameProblem("a/b.ts")).toMatch(/斜杠/);
    expect(nameProblem("..")).toMatch(/不可用/);
    expect(nameProblem("node_modules")).toMatch(/保留/);
  });
});

describe("file menu placement", () => {
  it("keeps the menu inside the window", () => {
    expect(menuPosition(40, 60, 5, { width: 1200, height: 800 })).toEqual({ left: 40, top: 60 });
    expect(menuPosition(1180, 790, 5, { width: 1200, height: 800 })).toEqual({ left: 1010, top: 640 });
    expect(menuPosition(-5, -5, 2, { width: 1200, height: 800 })).toEqual({ left: 4, top: 4 });
  });
});

describe("file menu rendering", () => {
  it("disables disk actions in a browser without the desktop bridge", () => {
    const html = renderToStaticMarkup(<FileMenu x={10} y={10} target={{ path: "src", type: "dir" }} onAction={vi.fn()} onClose={vi.fn()} />);
    expect(html).toContain('role="menu"');
    expect(html).toContain("在文件管理器中显示");
    expect(html).toContain("disabled");
  });

  it("enables them when the bridge exists", () => {
    const html = renderToStaticMarkup(<FileMenu x={10} y={10} target={{ path: "src/app.ts", type: "file" }} bridge={bridge} canPaste onAction={vi.fn()} onClose={vi.fn()} />);
    expect(html).not.toContain("disabled");
    expect(html).toContain("移到废纸篓");
    expect(html).toContain("复制路径");
  });

  it("keeps paste disabled with a bridge but an empty clipboard", () => {
    const html = renderToStaticMarkup(<FileMenu x={10} y={10} target={{ path: "src/app.ts", type: "file" }} bridge={bridge} onAction={vi.fn()} onClose={vi.fn()} />);
    expect(html).toContain("disabled");
    expect(html).toContain("粘贴到所在文件夹");
  });

  it("draws a divider between the groups", () => {
    const html = renderToStaticMarkup(<FileMenu x={10} y={10} target={{ path: "src", type: "dir" }} bridge={bridge} onAction={vi.fn()} onClose={vi.fn()} />);
    expect(html).toContain('role="separator"');
  });
});
