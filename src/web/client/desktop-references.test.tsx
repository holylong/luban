import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "./app";
import type { WorkbenchStore } from "./store";
import { addReference, codeReference, formatReference, pathReference, referencePaths, terminalReference, webReference, withReferences } from "./desktop-references";

afterEach(() => vi.unstubAllGlobals());

describe("desktop references", () => {
  it("only offers the picker in workspace modes and waits for a source before listing paths", () => {
    const listFiles = vi.fn();
    const store = { project: "p", mode: "read", queued: [], jobs: [], events: [] } as unknown as WorkbenchStore;
    const html = () => renderToStaticMarkup(<Composer store={store} />);
    vi.stubGlobal("window", {});
    expect(html()).not.toContain("引用上下文");
    vi.stubGlobal("window", { lubanDesktop: { listFiles } });
    expect(html()).toContain("引用上下文");
    store.mode = "chat";
    expect(html()).not.toContain("引用上下文");
    expect(listFiles).not.toHaveBeenCalled();
  });

  it("deduplicates nested folders and filters documents without reading their contents", () => {
    const files = ["src/index.ts", "src/ui/menu.tsx", "src/ui/指南.md", "README", "data/表格.CSV"];
    expect(referencePaths(files, "文件夹")).toEqual(["src", "src/ui", "data"]);
    expect(referencePaths(files, "文档")).toEqual(files.slice(2));
    expect(referencePaths(files, "文件")).toEqual(files);
    expect(pathReference("src/ui", true)).toEqual({ kind: "文件夹", label: "src/ui" });
    expect(pathReference("文档.md").kind).toBe("文档");
    expect(formatReference(pathReference("src/a\nb.js"))).toBe('文件："src/a\\nb.js"');
  });

  it("uses the selected lines, not the saved document or the next line after a newline", () => {
    const value = "开头\nconst x = 1;\nreturn x;\n结尾";
    const selected = codeReference("src/a.ts", { value, selectionStart: 3, selectionEnd: value.indexOf("结尾") })!;
    expect(selected).toEqual({ kind: "代码选区", label: "src/a.ts:2-3", text: "const x = 1;\nreturn x;\n" });
    expect(codeReference("a", { value, selectionStart: 0, selectionEnd: 3 })?.label).toBe("a:1");
    expect(codeReference("a", { value, selectionStart: 2, selectionEnd: 3 })).toBeUndefined();
    expect(withReferences("/goal 测试", [selected])).toContain(formatReference(selected));
    expect(withReferences("请检查", [])).toBe("请检查");
  });

  it("quotes multiline shell text, redacts common credentials and rejects unsafe links", () => {
    expect(terminalReference(" \n")).toBeUndefined();
    const ref = terminalReference("编译失败\nTOKEN=private-value\n# restart")!;
    expect(formatReference(ref)).toContain("> 编译失败\n> TOKEN=[REDACTED]\n> # restart");
    expect(webReference(" https://example.org/?token=example ")?.label).toBe("https://example.org/?token=[REDACTED]");
    for (const url of ["file:///a", "javascript:alert(0)", "https://u:p@example.org", "not a link"]) expect(webReference(url)).toBeUndefined();
  });

  it("limits the total formatted size and count without silently truncating or duplicating a chip", () => {
    const items = Array.from({ length: 8 }, (_, i) => pathReference(`src/${i}.ts`));
    expect(addReference(items, pathReference("src/0.ts"))).toBe(items);
    expect(addReference(items, pathReference("src/8.ts"))).toContain("8 项");
    expect(addReference([], terminalReference("x\n".repeat(2000))!)).toContain("过长");
    const a = terminalReference("first")!, b = terminalReference("second")!;
    expect(addReference([a], b)).toEqual([a, b]);
  });
});
