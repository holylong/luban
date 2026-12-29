import React from "react";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { Box, render, renderToString, Text } from "ink";
import stringWidth from "string-width";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../core/config.js";
import { SessionStore } from "../core/session-store.js";
import { App } from "./app.js";
import { readSystemClipboard, writeSystemClipboard } from "./clipboard.js";
import { ContextMenu } from "./context-menu.js";
import { openExternal } from "./links.js";

// Nothing in these tests should read or replace the developer's clipboard.
vi.mock("./clipboard.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./clipboard.js")>(),
  readSystemClipboard: vi.fn(), writeSystemClipboard: vi.fn(async () => true),
}));
vi.mock("./links.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./links.js")>(), openExternal: vi.fn(async () => true),
}));

const reply = "hello world\n地址 https://example.org/help";
const report = (code: number, x: number, y: number, suffix = "M") => `\x1b[<${code};${x};${y}${suffix}`;
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); vi.clearAllMocks(); });

async function harness() {
  const home = await mkdtemp(join(tmpdir(), "luban-right-click-"));
  const workspace = join(home, "ws");
  await mkdir(workspace);
  const config = { ...loadConfig({ home, workspace }), mouse: "app" as const };
  const store = new SessionStore(home);
  const record = store.create(config.project, workspace, "auto", config.model.id, [
    { role: "user", content: "history entry" }, { role: "assistant", content: reply },
  ]);
  await store.save(record);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 72, rows: 24, isTTY: true });
  let frame = "";
  stdout.on("data", data => {
    const next = stripVTControlCharacters(String(data));
    if (next.includes("\n")) frame = next;
  });
  const app = render(<App config={config} resume={record.id} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  cleanup = async () => { app.unmount(); app.cleanup(); await rm(home, { force: true, recursive: true, maxRetries: 5 }); };
  const waitFor = (text: string) => expect.poll(() => frame, { timeout: 4000 }).toContain(text);
  await waitFor("hello world");
  const locate = (text: string) => {
    const lines = frame.split("\n");
    const row = lines.findIndex(line => line.includes(text));
    expect(row, frame).toBeGreaterThanOrEqual(0);
    const line = lines[row]!;
    return { x: 1 + stringWidth(line.slice(0, line.indexOf(text))), y: row + 1 };
  };
  const click = (text: string, button = 0, column?: number) => {
    const { x, y } = locate(text);
    stdin.write(report(button, column ?? x, y) + report(button, column ?? x, y, "m"));
  };
  return { stdin, stdout, waitFor, locate, click, frame: () => frame };
}

it("keeps the menu and trailing text aligned across both halves of CJK cells", () => {
  // The left edge, right edge or both fall halfway through a two-column glyph.
  const rows = ["中中" + "x".repeat(25), "abcd" + "文".repeat(12) + "x", "中".repeat(14) + "x"];
  const frame = renderToString(<Box flexDirection="column" height={3}>
    {rows.map(line => <Text key={line}>{line}!</Text>)}
    <ContextMenu menu={{ left: 3, top: 0, width: 22, height: 3, index: 0, items: [{ label: "复制", run: vi.fn() }] }} />
  </Box>, { columns: 30 });
  const lines = stripVTControlCharacters(frame).split("\n");
  expect(lines).toHaveLength(3);
  lines.forEach((line, i) => {
    expect(stringWidth(line.slice(0, line.indexOf(["╭", "│", "╰"][i]!)))).toBe(3);
    expect(line.endsWith("!")).toBe(true);
    expect(stringWidth(line)).toBe(30);
  });
});

it("opens above the composer at the right edge; Esc and outside clicks only dismiss, Enter never submits", async () => {
  const ui = await harness();
  ui.stdin.write("a中b");
  await ui.waitFor("a中b");
  const row = ui.locate("a中b").y;
  ui.click("a中b", 2, ui.stdout.columns);
  await ui.waitFor("复制输入");
  expect(ui.locate("清空输入").y).toBeLessThan(row);
  expect(ui.locate("a中b").y).toBe(row);
  expect(readSystemClipboard).not.toHaveBeenCalled();
  ui.stdin.write("\x1b");
  await expect.poll(ui.frame).not.toContain("复制输入");
  expect(ui.frame()).toContain("a中b");
  ui.click("a中b", 2);
  await ui.waitFor("复制输入");
  ui.stdin.write(report(0, 1, 1));
  await expect.poll(ui.frame).not.toContain("复制输入");
  ui.click("a中b", 2);
  await ui.waitFor("复制输入");
  ui.stdin.write("\x1b[B\r");
  await expect.poll(() => vi.mocked(writeSystemClipboard).mock.calls).toEqual([["a中b"]]);
  await ui.waitFor("已复制到系统剪贴板");
  ui.click("a中b", 2);
  await ui.waitFor("清空输入");
  ui.click("清空输入");
  await ui.waitFor("Message luban");
  ui.click("Message luban", 2);
  await ui.waitFor("› 粘贴");
  await ui.waitFor("恢复输入");
  ui.click("恢复输入");
  await ui.waitFor("a中b");
  expect(ui.frame()).not.toContain("[<");
}, 15000);

it("pastes Chinese and multiline clipboard text at the caret, without running commands or dropping the suffix", async () => {
  const ui = await harness();
  ui.stdin.write("AC");
  await ui.waitFor("AC");
  ui.stdin.write("\x1b[D");
  vi.mocked(readSystemClipboard).mockResolvedValueOnce("\x1b[31m你好\x1b[0m\r\n/exit\r\n\x1b[<2;2;2MB");
  ui.click("AC", 2, 40);
  await ui.waitFor("复制输入");
  ui.click("粘贴");
  await ui.waitFor("A你好");
  expect(ui.frame()).toContain("/exit");
  expect(ui.frame()).toContain("BC");
  expect(ui.frame()).not.toContain("2;2;2M");
  ui.stdin.write("!");
  await ui.waitFor("B!C");
  expect(readSystemClipboard).toHaveBeenCalledTimes(1);
  expect(ui.frame()).not.toContain("[<");
}, 10000);

it("keeps Ctrl+C focused on the dragged text without changing Ctrl+Y", async () => {
  const ui = await harness();
  const writes = vi.mocked(writeSystemClipboard).mock.calls;
  ui.stdin.write("\x03");
  await expect.poll(() => writes[0]?.[0]).toContain(reply);
  const { x, y } = ui.locate("hello world");
  ui.stdin.write(report(0, x, y) + report(32, x + 5, y) + report(0, x + 5, y, "m"));
  await expect.poll(() => writes[1]).toEqual(["hello"]);
  ui.stdin.write("\x03");
  await expect.poll(() => writes[2]).toEqual(["hello"]);
  ui.stdin.write("\x19");
  await expect.poll(() => writes[3]?.[0]).toContain(reply);
}, 10000);

it("copies the clicked URL, visible text and previous answer without opening links, and preserves a drag selection", async () => {
  const ui = await harness();
  ui.click("https://", 2);
  await ui.waitFor("复制链接地址");
  ui.click("复制链接地址");
  await expect.poll(() => vi.mocked(writeSystemClipboard).mock.lastCall).toEqual(["https://example.org/help"]);
  expect(openExternal).not.toHaveBeenCalled();
  await ui.waitFor("已复制到系统剪贴板");
  ui.click("hello world", 2);
  await ui.waitFor("复制当前行");
  ui.click("复制当前行");
  await expect.poll(() => vi.mocked(writeSystemClipboard).mock.lastCall?.[0].trim()).toBe("hello world");
  ui.click("hello world", 2);
  await ui.waitFor("复制上次回答");
  ui.click("复制上次回答");
  await expect.poll(() => vi.mocked(writeSystemClipboard).mock.lastCall).toEqual([reply]);
  ui.click("hello world", 2);
  await ui.waitFor("复制可见输出");
  ui.click("复制可见输出");
  await expect.poll(() => vi.mocked(writeSystemClipboard).mock.lastCall?.[0]).toContain("history entry");
  const { x, y } = ui.locate("hello world");
  ui.stdin.write(report(0, x, y) + report(32, x + 5, y) + report(0, x + 5, y, "m"));
  await ui.waitFor("已复制选中内容");
  ui.click("hello world", 2);
  // The drag notice also contains “复制选中内容”; wait for the menu row itself.
  await ui.waitFor("› 复制选中内容");
  ui.click("› 复制选中内容");
  await expect.poll(() => vi.mocked(writeSystemClipboard).mock.calls.slice(-2)).toEqual([["hello"], ["hello"]]);
}, 15000);

it("closes on wheel or resize, and ignores a delayed clipboard read after an edit", async () => {
  const ui = await harness();
  ui.click("hello world", 2);
  await ui.waitFor("粘贴到输入框");
  ui.stdin.write(report(64, 20, 5));
  await expect.poll(ui.frame).not.toContain("粘贴到输入框");
  ui.click("hello world", 2);
  await ui.waitFor("粘贴到输入框");
  ui.stdout.columns = 60;
  ui.stdout.emit("resize");
  await expect.poll(ui.frame).not.toContain("粘贴到输入框");
  let resolve!: (text: string) => void;
  vi.mocked(readSystemClipboard).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  ui.click("hello world", 2);
  await ui.waitFor("粘贴到输入框");
  ui.click("粘贴到输入框");
  await expect.poll(ui.frame).not.toContain("粘贴到输入框");
  ui.stdin.write("new draft");
  await ui.waitFor("new draft");
  resolve("stale");
  vi.mocked(readSystemClipboard).mockResolvedValueOnce(null);
  ui.click("new draft", 2);
  await ui.waitFor("复制输入");
  ui.stdin.write("\r");
  await ui.waitFor("无法读取剪贴板");
  expect(ui.frame()).toContain("new draft");
  expect(ui.frame()).not.toContain("stale");
}, 15000);
