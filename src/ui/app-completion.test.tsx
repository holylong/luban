import React from "react";
import { renderToString } from "ink";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it, vi } from "vitest";
import * as terminal from "./terminal-capabilities.js";
import { argumentMatches, commandMatches, resolveCompletion, SelectDialog } from "./app.js";

describe("slash command suggestions", () => {
  it("keeps all matching commands available and puts prefix matches first", () => {
    expect(commandMatches("/s").map(([name]) => name)).toEqual(expect.arrayContaining(["/sessions", "/settings", "/status", "/sync"]));
    expect(commandMatches("/ses")[0]?.[0]).toBe("/sessions");
    expect(commandMatches("/go")[0]?.[0]).toBe("/goal");
    expect(commandMatches("/x")).toEqual([]);
    expect(commandMatches("hello")).toEqual([]);
  });

  it("suggests values for commands with a fixed first argument", () => {
    expect(argumentMatches("/mode a")).toEqual(["auto", "agent", "ask"]);
    expect(argumentMatches("/permissions e")).toEqual(["edits"]);
    expect(argumentMatches("/permissions outside-")).toEqual(["outside-off", "outside-files", "outside-shell", "outside-both"]);
    expect(argumentMatches("/permissions f")).toEqual(["forget-model"]);
    expect(argumentMatches("/permissions phone-")).toEqual(["phone-off", "phone-on"]);
    expect(argumentMatches("/permissions terminal-")).toEqual(["terminal-off", "terminal-on"]);
    expect(argumentMatches("/permissions codex-")).toEqual(["codex-off", "codex-on"]);
    expect(argumentMatches("/THEME nord")).toEqual(["nord"]);
    expect(argumentMatches("/skin ol")).toEqual(["ollobot"]);
    expect(commandMatches("/ski")[0]?.[0]).toBe("/skin");
    expect(resolveCompletion("/skin ol", 0)).toBe("/skin ollobot");
    expect(argumentMatches("/sync p")).toEqual(["push", "pull"]);
    expect(argumentMatches("/peers ")).toEqual(["lan", "relay"]);
    expect(resolveCompletion("/peers r", 0)).toBe("/peers relay");
    expect(resolveCompletion("/peers", 0)).toBe("/peers");
    expect(argumentMatches("/sessions ")).toEqual([]);
  });

  it("accepts the highlighted suggestion when Enter is pressed", () => {
    // `/mod` completes to the highlighted command; an exact or unknown command
    // and a plain message are left untouched.
    expect(resolveCompletion("/mod", 0)).toBe("/models");
    expect(resolveCompletion("/mod", 1)).toBe("/mode");
    expect(resolveCompletion("/mode", 0)).toBe("/mode");
    expect(resolveCompletion("/mode agent", 0)).toBe("/mode agent");
    expect(resolveCompletion("/mode a", 0)).toBe("/mode auto");
    expect(resolveCompletion("/mode a", 1)).toBe("/mode agent");
    expect(resolveCompletion("/x", 0)).toBe("/x");
    expect(resolveCompletion("hello", 0)).toBe("hello");
  });
});

it("keeps the full-width end of a title when a long MCP command wraps", () => {
  const rows = [{ key: "demo", title: "demo（停用）", detail: `/bin/node ${"long-path/".repeat(12)}server.mjs` }];
  const output = renderToString(<SelectDialog title="MCP" rows={rows} index={0} />, { columns: 80 });
  const plain = stripVTControlCharacters(output);
  expect(plain).toContain("› demo（停用）  /bin/node");
  expect(plain.replace(/\s+/gu, "")).toContain(rows[0]!.detail.replace(/\s+/gu, ""));
});

it("keeps the selected session visible and colors its metadata", () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    key: `s${index}`, title: `Session ${index}`, detail: "project · date",
    project: "project", date: "2026-09-28 09:00", turns: index,
  }));
  const output = renderToString(<SelectDialog title="Sessions" rows={rows} index={15} activeKey="s15" />, { columns: 120 });
  const plain = stripVTControlCharacters(output);
  expect(plain).toContain("Session 15 ●当前");
  expect(plain).not.toContain("Session 0 ");
  expect(plain).toContain("15轮");
});

it("keeps the active item and navigation visible in a short conhost picker", () => {
  const consoleMode = vi.spyOn(terminal, "terminalCapabilities").mockReturnValue(
    terminal.detectTerminalCapabilities({}, { isTTY: true, platform: "win32" }));
  try {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      key: String(i), title: `模型·${i}`, detail: "很长的模型说明".repeat(20),
    }));
    const output = renderToString(<SelectDialog title="Models" rows={rows} index={17} activeKey="17" height={12} />, { columns: 80 });
    const plain = stripVTControlCharacters(output);
    expect(plain.split("\n").length).toBeLessThanOrEqual(12);
    expect(plain).toContain("> 模型·17 *当前");
    expect(plain).toContain("Up/Down navigate | enter select");
    expect(plain).not.toMatch(/[›●↑↓]/u);

    const narrow = stripVTControlCharacters(renderToString(
      <SelectDialog title="Models" rows={rows} index={29} query={"中文".repeat(16) + "end"} width={36} height={4} />,
      { columns: 40 },
    ));
    expect(narrow.split("\n").length).toBeLessThanOrEqual(4);
    expect(narrow).toContain("end");
    expect(narrow).toContain("> 模型·29");
    expect(narrow).toContain("Esc 关闭");
    expect(narrow).not.toContain("…");
  } finally {
    consoleMode.mockRestore();
  }
});
