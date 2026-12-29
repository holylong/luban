import React from "react";
import { renderToString } from "ink";
import { stripVTControlCharacters } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { displayWidth } from "./input-layout.js";
import { StatusBar } from "./status-bar.js";
import * as terminal from "./terminal-capabilities.js";
import { ui } from "./terminal-label.js";

const props = {
  model: "Local", usage: { input: 120, output: 30, cached: 100 }, contextPct: 4,
  running: false, mouseMode: "app" as const, pendingCount: 0, history: "",
};
function bar(columns: number, options: Partial<typeof props> = {}) {
  return stripVTControlCharacters(renderToString(<StatusBar columns={columns} {...props} {...options} />, { columns }));
}
afterEach(() => { vi.restoreAllMocks(); });

it("fits complete shortcut groups in narrow or wide terminals", () => {
  vi.spyOn(terminal, "terminalCapabilities").mockReturnValue(terminal.detectTerminalCapabilities({}, { isTTY: true, platform: "linux" }));
  for (const width of [40, 60, 80, 100, 110, 120, 150, 200]) {
    const line = bar(width, { model: "模型".repeat(24) });
    expect(line).not.toContain("\n");
    expect(displayWidth(line)).toBeLessThanOrEqual(width - 2);
    expect(line).toContain("  Enter 发送");
    expect(line).toMatch(/(?:发送|换行|模式|模型|清空|Ctrl\+C 复制|右键菜单|拖选即复制)\s*$/u);
  }
  expect(bar(200, { running: true })).toContain("Ctrl+C 复制 · 拖选即复制 · 右键菜单");
  expect(bar(120)).toContain("120↑ 30↓ · cache 83% · ctx 4%");
  expect(bar(120)).toContain("Ctrl+J 换行 · Shift+Tab 模式");
  expect(bar(80, { running: true, pendingCount: 12 })).toContain("12 pending");
  const history = "历史 0% · 本会话 13 轮 · 已到最早";
  expect(bar(60, { history })).toContain(history);
});

it("uses only safe decorations on conhost, preserving interpolated values", () => {
  vi.spyOn(terminal, "terminalCapabilities").mockReturnValue(terminal.detectTerminalCapabilities({}, { isTTY: true, platform: "win32" }));
  const name = "甲·乙↑…";
  expect(ui`✦ ${name} · ❯`).toBe("* 甲·乙↑… | >");
  expect(bar(120, { model: name })).toContain(name);
  expect(bar(120)).toContain("in 120 out 30 | cache 83% | ctx 4%");
  expect(bar(80, { running: true })).toContain("Esc 中断 | /queue 排队");
  expect(bar(120)).not.toMatch(/[·↑↓…]/u);
  expect(bar(160)).toContain("Esc/Down 清空");
  expect(ui`↑↓ 选择 · ←/→ 切换`).toBe("Up/Down 选择 | Left/Right 切换");
});
