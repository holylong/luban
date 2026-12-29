import React from "react";
import { Box, Text } from "ink";
import { displayWidth, fitCells } from "./input-layout.js";
import { terminalCapabilities } from "./terminal-capabilities.js";
import { ui } from "./terminal-label.js";
import { theme } from "./theme.js";

interface StatusBarProps {
  columns: number;
  model: string;
  usage: { input: number; output: number; cached: number };
  contextPct: number;
  running: boolean;
  mouseMode: "app" | "native";
  pendingCount: number;
  history: string;
}

/** Budget actual cells, not a breakpoint: model names and counters vary in
 * length. Never show a partial shortcut or let two hints run together. */
export function StatusBar({ columns, model, usage, contextPct, running, mouseMode, pendingCount, history }: StatusBarProps) {
  const width = Math.max(1, columns - 4);
  const separator = ui` · `;
  const marker = ui`…`;
  const pending = pendingCount ? `${pendingCount} pending` : "";
  const primary = running ? "Esc 中断" : "Enter 发送";
  let right = history ? fitCells(history, width, marker, true) : displayWidth(primary) <= width ? primary : "";
  let available = width - (right ? displayWidth(right) + 2 : 0);
  const queued = displayWidth(pending) <= available ? pending : "";
  if (queued) available -= displayWidth(queued) + 2;

  const tokens = terminalCapabilities().plainGlyphs ? `in ${usage.input} out ${usage.output}` : `${usage.input}↑ ${usage.output}↓`;
  const cache = usage.cached ? ui` · cache ${Math.round(usage.cached / Math.max(1, usage.input) * 100)}%` : "";
  const context = `ctx ${contextPct}%`;
  const stats = [tokens + cache + separator + context, tokens + separator + context, context].find(text => displayWidth(text) <= available) ?? "";
  const nameSpace = Math.min(Math.floor(width / 3), available - displayWidth(stats) - 2);
  const name = nameSpace >= 5 ? fitCells(model, nameSpace, marker) : "";
  const left = [name, stats].filter(Boolean).join("  ");
  available -= displayWidth(left);
  if (!history) {
    const shortcuts = running ? ["/queue 排队", "/pending 撤回", "Ctrl+J 换行"]
      : ["Ctrl+J 换行", "Shift+Tab 模式", "Ctrl+P 模型", ui`Esc/↓ 清空`];
    if (mouseMode === "app") shortcuts.push("Ctrl+C 复制", "拖选即复制", "右键菜单");
    else shortcuts.push("Ctrl+Y 复制回答", "拖选走终端原生", "/mouse app 换回 luban");
    for (const shortcut of shortcuts) {
      const cost = displayWidth(separator + shortcut);
      if (cost > available) break;
      right += separator + shortcut;
      available -= cost;
    }
  }
  return <Box justifyContent="space-between" paddingX={2} height={1} flexShrink={0} overflow="hidden">
    <Text wrap="truncate-end" color={theme.muted}>{left}{queued ? <Text color={theme.accent}>{left ? "  " : ""}{queued}</Text> : null}</Text>
    <Text wrap="truncate-end" color={history ? theme.accent : theme.dim} bold={Boolean(history)}>{right}</Text>
  </Box>;
}
