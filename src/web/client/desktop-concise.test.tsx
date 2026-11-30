import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DesktopSessionHistory } from "./desktop";
import type { SessionDetail } from "./types";

// 极简模式 has to cover the *saved* transcript, not only the live stream: the
// desktop agent column renders a session's history above the running job, and
// that block used to ignore the switch entirely.
const session: SessionDetail = {
  id: "20261130120000-abc123",
  title: "把安装包打出来",
  project: "demo",
  workspace: "/tmp/demo",
  model: "test/model",
  mode: "agent",
  updatedAt: "2026-11-30T03:00:00.000Z",
  createdAt: "2026-11-30T02:00:00.000Z",
  messages: [
    { role: "system", content: "harness prompt" },
    { role: "user", content: "帮我打一个安装包" },
    { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "edit_file", arguments: "{}" } }] },
    { role: "tool", content: "TOOL-ROW: 写入 CMakeLists.txt", tool_call_id: "call-1" },
    { role: "assistant", content: "已经生成 CPack 配置" },
  ],
  edits: [{ id: "call-1", name: "edit_file", preview: "+++ b/CMakeLists.txt\n+install(TARGETS app)" }],
};

describe("desktop 极简模式 over saved sessions", () => {
  it("hides saved tool rows and edit records as soon as it is on", () => {
    const html = renderToStaticMarkup(<DesktopSessionHistory session={session} concise />);
    expect(html).toContain("已经生成 CPack 配置");
    expect(html).not.toContain("TOOL-ROW");
    expect(html).not.toContain("编辑记录");
    // The section header also drops the "完整" wording, matching the live run.
    expect(html).toContain('<div class="section">对话</div>');
    expect(html).toContain("极简模式：工具记录已隐藏");
  });

  it("keeps the full record when 极简模式 is off, so toggling restores it", () => {
    const html = renderToStaticMarkup(<DesktopSessionHistory session={session} />);
    expect(html).toContain("TOOL-ROW");
    expect(html).toContain("编辑记录");
    expect(html).toContain("完整对话");
  });

  it("wires the desktop agent column to the shared 极简 switch", () => {
    const source = readFileSync(new URL("./desktop.tsx", import.meta.url), "utf8");
    // Turning the switch on has to reach the saved transcript, otherwise only
    // the next job looks concise and the history above it stays busy.
    expect(source).toContain("<DesktopSessionHistory session={history} concise={store.concise} />");
  });

  it("paints the native dropdown list instead of leaving it white", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    // Chrome/Electron draw the <select> popup themselves; without explicit
    // option colours a dark page gets a white list with light text.
    expect(css).toMatch(/option, optgroup\s*\{[^}]*background-color:\s*var\(--panel-2\)/u);
    expect(css).toMatch(/option, optgroup\s*\{[^}]*color:\s*var\(--fg\)/u);
  });
});
