import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Composer } from "./app";
import type { WorkbenchStore } from "./store";

const model = { id: "test/model", name: "Test Model", provider: "test", model: "model" };
function render(overrides: Partial<WorkbenchStore> = {}): string {
  const store = {
    connected: true, busy: false, events: [], queued: [], mode: "edits", project: "test",
    node: { model_id: model.id, models: [model], projects: {} }, ...overrides,
  } as unknown as WorkbenchStore;
  return renderToStaticMarkup(<Composer store={store} />);
}
// The picker is the themed dropdown from select.tsx, not a native <select>:
// Electron/GTK paints the native popup white and ignores the page palette.
function selector(html: string): string {
  return html.match(/<button[^>]*aria-label="模型"[^>]*>/u)![0];
}

describe("model selector availability", () => {
  it("enables the configured list when the node is connected", () => {
    const html = render();
    expect(selector(html)).not.toContain("disabled");
    expect(html).toContain("Test Model · test");
  });
  it("explains initial loading instead of silently ignoring clicks", () => {
    const html = render({ connected: false, node: undefined });
    expect(selector(html)).toContain("disabled");
    expect(html).toContain('<span class="note-text">正在连接服务以加载模型列表');
  });
  it("shows the actual connection failure even when an old model is displayed", () => {
    const html = render({ connected: false, connectionError: "missing or invalid access token" });
    // The hint is clipped to one line, so the full sentence lives in the title.
    expect(html).toContain('<span class="note-text">模型列表连接失败：missing or invalid access token</span>');
    expect(html).toContain('title="模型列表连接失败：missing or invalid access token"');
    expect(selector(html)).toContain("disabled");
  });
  it("explains an empty configuration", () => {
    const html = render({ node: { models: [], projects: {} } as WorkbenchStore["node"] });
    expect(html).toContain("未配置可用模型");
    expect(selector(html)).toContain("disabled");
  });
  it("explains the temporary submission lock", () => {
    const html = render({ busy: true });
    expect(html).toContain("正在提交任务，完成后可切换模型");
    expect(selector(html)).toContain("disabled");
  });
  it("does not lock model selection for a running task", () => {
    const html = render({ job: { status: "working" } as WorkbenchStore["job"] });
    expect(selector(html)).not.toContain("disabled");
  });
  it("opens a filterable model list, because scrolling sixty entries is slow", () => {
    const source = readFileSync(new URL("./app.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/<Select label="模型"[\s\S]{0,400}?searchable/u);
  });
  // A node may report the active model by catalog id, `provider/model`, or the bare
  // name; an id-only match showed the placeholder after a pick the server had saved.
  it("labels the trigger when the node reports the model by bare name", () => {
    const html = render({ node: { model_id: "model", model: "model", provider: "test", models: [model], projects: {} } as WorkbenchStore["node"] });
    expect(html).toContain("Test Model · test");
  });
  it("labels a saved model that the catalog lists under a different id", () => {
    const html = render({ node: { model_id: "custom/thing", model: "thing", provider: "custom", models: [model], projects: {} } as WorkbenchStore["node"] });
    expect(html).toContain("thing · custom");
  });
  // The picker renders from `node`, so the pick has to land in local state before
  // the overview fetch, otherwise the closed trigger keeps the previous label.
  it("applies a pick locally before the overview round-trip", () => {
    const source = readFileSync(new URL("./store.ts", import.meta.url), "utf8");
    const pick = source.slice(source.indexOf("const setModel = useCallback"));
    expect(pick.indexOf("setNode(current =>")).toBeGreaterThan(0);
    expect(pick.indexOf("setNode(current =>")).toBeLessThan(pick.indexOf("await api.setModel"));
    expect(pick).toContain("setNode(previous)");
  });
});
