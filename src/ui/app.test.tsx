import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { ApprovalBroker } from "../web/approval.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { expect, it, vi } from "vitest";
import { loadConfig, readPersonalPermissions, savePersonalPermissions } from "../core/config.js";
import { AgentRunner } from "../core/agent.js";
import { MeshRuntime } from "../core/mesh/runtime.js";
import { OpenAiClient } from "../core/openai.js";
import { SessionStore } from "../core/session-store.js";
import { liveSessions } from "../core/live-session.js";
import { osc52CopySequence } from "./clipboard.js";
import { App } from "./app.js";
import * as terminal from "./terminal-capabilities.js";
import { readFrame } from "./test-frames.js";

it("follows the selected remote session without replay duplicates or local submission", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-remote-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const config = { ...loadConfig({ workspace }), home };
  const store = new SessionStore(home);
  const session = store.create(config.project, workspace, "agent", config.model.id, [{ role: "user", content: "remote original" }]);
  await store.save(session);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 40, isTTY: true });
  let frame = "";
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const run = vi.spyOn(AgentRunner.prototype, "run");
  const create = vi.spyOn(SessionStore.prototype, "create");
  const app = render(<App config={config} resume={session.id} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame).toContain("remote original");
    create.mockClear();
    liveSessions.start(home, session, "remote-job");
    const snapshots = vi.spyOn(liveSessions, "get");
    try {
      for (const text of "remote live answer") {
        liveSessions.append(home, session.project, session.id, { kind: "delta", text });
      }
      await expect.poll(() => frame).toContain("remote live answer");
      expect(snapshots).toHaveBeenCalledTimes(1);
    } finally { snapshots.mockRestore(); }
    stdin.write("should not run");
    await expect.poll(() => frame).toContain("should not run");
    expect(create).not.toHaveBeenCalled();
    stdin.write("\r");
    await expect.poll(() => frame).toContain("当前会话正在远程执行");
    expect(run).not.toHaveBeenCalled();
    session.messages.push({ role: "assistant", content: "remote live answer" });
    liveSessions.checkpoint(home, session);
    liveSessions.append(home, session.project, session.id, { kind: "delta", text: "next remote answer" });
    await expect.poll(() => frame).toContain("next remote answer");
    expect(frame.split("remote live answer")).toHaveLength(2);
    session.messages.push({ role: "assistant", content: "next remote answer" });
    await store.save(session);
    liveSessions.finish(home, session);
    await expect.poll(() => frame).toContain("next remote answer");
    expect(frame.split("next remote answer")).toHaveLength(2);
    expect(liveSessions.get(home, session.project, session.id)?.session.messages).toEqual(session.messages);
  } finally {
    app.unmount(); app.cleanup(); run.mockRestore(); create.mockRestore();
    liveSessions.remove(home, session.project, session.id);
  }
}, 10000);

it("opens a phone-dispatched job's live stream in the console", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-phone-job-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = loadConfig({ workspace });
  process.env.LUBAN_HOME = oldHome;
  const mesh = new MeshRuntime(config);
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  mesh.setJobRunner(async (_job, _signal, _log, emit) => {
    emit?.({ kind: "delta", text: "phone live output" });
    await gate;
    return { ok: true, text: "phone final answer" };
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 40, isTTY: true });
  let frame = "";
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} mesh={mesh} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame).toContain("Local |");
    await mesh.submitLocalJob({ instruction: "phone dispatched work" });
    await expect.poll(() => frame).toContain("手机/网页任务 phone dispatched work");
    await expect.poll(() => frame).toContain("phone live output");
    release();
    await expect.poll(() => frame).toContain("phone final answer");
    await expect.poll(() => frame).toContain("手机/网页任务完成");
  } finally {
    release();
    app.unmount(); app.cleanup();
    await mesh.stop();
  }
}, 10000);

it("keeps the composer visible when a terminal reconnects at a smaller size", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-resize-ui-"));
  const workspace = join(home, "中文目录".repeat(10) + "工作区");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = loadConfig({ workspace });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 40, isTTY: true });
  let frame = "";
  stdout.on("data", data => {
    const text = stripVTControlCharacters(String(data));
    if (text.includes("Auto")) frame = text;
  });
  const app = render(<App config={config} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame, { timeout: 5000 }).toContain("Message luban");
    stdout.rows = 25;
    stdout.columns = 80;
    stdout.emit("resize");
    await expect.poll(() => frame.split("\n").length).toBeLessThanOrEqual(26);
    const body = frame.split("\n").slice(5).map(line => line.replace(/[ │]+$/u, "").trim());
    const path = body.findIndex(line => line.endsWith("工作区"));
    expect(path).toBeGreaterThanOrEqual(0);
    expect(body[path]).not.toContain(config.model.id);
    expect(body[path + 1]).toBe(config.model.id);
    expect(body).toContain("Ask a question or describe a task");
    stdout.rows = 18;
    stdout.emit("resize");
    await expect.poll(() => frame.split("\n").length).toBeLessThanOrEqual(19);
    expect(frame).toContain("Message luban");
    expect(frame).toContain("Ask a question");
    stdin.write("restored input");
    await expect.poll(() => frame).toContain("restored input");
  } finally {
    app.unmount();
    app.cleanup();
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 10000);

it("keeps the theme picker and paged help inside a short classic Windows console", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-conhost-ui-"));
  const config = loadConfig({ workspace: home, home });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 25, isTTY: true });
  let frame = "";
  stdout.on("data", data => {
    const text = stripVTControlCharacters(String(data));
    if (text.includes("Auto")) frame = text;
  });
  const capabilities = vi.spyOn(terminal, "terminalCapabilities").mockReturnValue(
    terminal.detectTerminalCapabilities({}, { isTTY: true, platform: "win32" }));
  const app = render(<App config={config} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const checkFrame = () => {
    expect(frame).not.toMatch(/[·↑↓…✦❯■●▸]/u);
    expect(frame).toContain("Enter 发送");
    expect(frame.split("\n").length).toBeLessThanOrEqual(stdout.rows);
  };
  const command = async (text: string) => {
    stdin.write(text);
    await expect.poll(() => frame).toContain(`Auto > ${text}`);
    stdin.write("\r");
  };
  try {
    await expect.poll(() => frame, { timeout: 5000 }).toContain("Message luban");
    checkFrame();
    await command("/theme");
    await expect.poll(() => frame).toContain("Up/Down 预览");
    checkFrame();
    stdin.write("\u001b");
    await expect.poll(() => frame).toContain("主题保持不变 |");
    await command("/help");
    await expect.poll(() => frame).toContain("快捷键与命令");
    expect(frame).toContain("Shift+Tab 模式");
    checkFrame();
    stdin.write("\u001b[6~");
    await expect.poll(() => frame).toContain("常用命令：");
    checkFrame();
    stdout.rows = 18;
    stdout.emit("resize");
    await expect.poll(() => frame.split("\n").length).toBeLessThanOrEqual(18);
    stdin.write("\u001b[5~");
    await expect.poll(() => frame).not.toContain("常用命令：");
    expect(frame).toContain("快捷键与命令");
    checkFrame();
    stdin.write("\u001b");
    await expect.poll(() => frame).not.toContain("快捷键与命令");
    await command("/mode");
    await expect.poll(() => frame).toContain("Mode: AUTO | use /mode");
    checkFrame();
    stdin.write("中文·原文");
    await expect.poll(() => frame).toContain("Auto > 中文·原文");
  } finally {
    app.unmount(); app.cleanup(); capabilities.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
}, 15000);

it("never erases the whole screen while repainting frames", async () => {
  // Ink treats a frame that fills the terminal as fullscreen and prefixes every
  // repaint with ESC[2J/ESC[3J. That erase-per-keystroke is what users see as
  // flicker, so the root frame must stay one row short of the terminal height.
  const home = await mkdtemp(join(tmpdir(), "luban-flicker-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = loadConfig({ workspace });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 24, isTTY: true });
  let raw = "";
  let frame = "";
  stdout.on("data", data => {
    raw += String(data);
    const text = stripVTControlCharacters(String(data));
    if (text.includes("Auto")) frame = text;
  });
  // debug:false is required here: Ink's debug mode writes the raw frame and
  // returns before the fullscreen detection runs, which would make this pass
  // even with the bug present.
  const app = render(<App config={config} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: false, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame, { timeout: 5000 }).toContain("Message luban");
    for (const ch of "abcdefghij") {
      stdin.write(ch);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    await expect.poll(() => raw).toContain("abcdefghij");
    expect(raw).not.toContain("\u001b[2J");
    expect(raw).not.toContain("\u001b[3J");
    expect(raw).toContain("abcdefghij");
  } finally {
    app.unmount();
    app.cleanup();
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 10000);

// Replays just enough of the escape stream to know which terminal row each
// write landed on: cursor moves (A/B/E/F), line feeds and the literal marker.
// SGR, cursor-show/hide and sync markers carry no position, so they are skipped.
const markerRows = (raw: string, marker: string): number[] => {
  let y = 0;
  const rows: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\u001b") {
      const match = /^\u001b\[([0-9;?]*)([A-Za-z])/.exec(raw.slice(i));
      if (!match) continue;
      const count = match[1]!.includes("?") || match[1]!.split(";")[0] === "" ? 1 : Number(match[1]!.split(";")[0]);
      if (match[2] === "A" || match[2] === "F") y -= count;
      else if (match[2] === "B" || match[2] === "E") y += count;
      i += match[0].length - 1;
      continue;
    }
    if (raw[i] === "\n") y += 1;
    else if (raw.startsWith(marker, i)) rows.push(y);
  }
  return rows;
};

it("keeps the composer on one row while typing", async () => {
  // Regression: with incrementalRendering on, Ink assumes a fullscreen frame
  // (cursor resting on the last line) and rewrites each changed row one row too
  // low, so every keystroke stamped the composer onto a new line. The frame is
  // deliberately one row short, so the standard renderer must be used. The test
  // drives both renderers: the incremental one must show the drift, which proves
  // the row tracker detects the bug rather than passing vacuously.
  const home = await mkdtemp(join(tmpdir(), "luban-composer-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = loadConfig({ workspace });

  const composerRows = async (incrementalRendering: boolean): Promise<number[]> => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    // Wide enough that no frame line wraps, so a row change means a real drift.
    const stdout = Object.assign(new PassThrough(), { columns: 200, rows: 24, isTTY: true });
    let raw = "";
    let frame = "";
    stdout.on("data", data => {
      raw += String(data);
      const text = stripVTControlCharacters(String(data));
      if (text.includes("Auto")) frame = text;
    });
    const app = render(<App config={config} />, {
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      debug: false, patchConsole: false, exitOnCtrlC: false, incrementalRendering,
    });
    try {
      await expect.poll(() => frame, { timeout: 5000 }).toContain("Message luban");
      for (const ch of "abcdef") {
        stdin.write(ch);
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      expect(raw).not.toContain("\u001b[2J");
      expect(raw).not.toContain("\u001b[3J");
      return markerRows(raw, "\u276f");
    } finally {
      app.unmount();
      app.cleanup();
    }
  };

  try {
    const incremental = await composerRows(true);
    // Sanity: the tracker sees the composer, and the bug shows up as drift.
    expect(incremental.length).toBeGreaterThan(1);
    expect(new Set(incremental).size).toBeGreaterThan(1);

    const standard = await composerRows(false);
    expect(standard.length).toBeGreaterThan(0);
    expect(new Set(standard).size).toBe(1);
  } finally {
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 15000);

it("starts the TUI with the drift-free renderer", async () => {
  // The composer test above proves the standard renderer is the correct one for
  // this frame; this pins the production entry point to it so a future edit
  // cannot silently switch back to the incremental renderer and reintroduce the
  // per-keystroke row growth.
  const cli = await readFile(new URL("../cli.tsx", import.meta.url), "utf8");
  expect(cli).toContain("incrementalRendering: false");
  expect(cli).not.toContain("incrementalRendering: true");
  expect(cli).toContain("stdout: mascotOutput(terminalOutput(process.stdout))");
});

it("migrates legacy off settings from /permissions and keeps !command confirmation local", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-permissions-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const path = join(home, "config.json");
  await writeFile(path, JSON.stringify({ sandbox: { mode: "off", allow_outside_workspace: true }, updates: { check: false } }));
  const config = loadConfig({ home, workspace, allow: true });
  const approvals = new ApprovalBroker();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 126, rows: 46, isTTY: true });
  let frame = "";
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} approvals={approvals} initialPrompt="/permissions" />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const submit = async (line: string) => {
    stdin.write(line);
    await expect.poll(() => frame).toContain(line);
    stdin.write("\r");
  };
  try {
    await expect.poll(() => frame).toContain("allow_outside_workspace");
    expect(frame).toContain("默认设置");
    expect(frame).toContain("恢复 soft");
    expect(frame).toContain("/permissions outside-both");
    stdin.write("\u001b");
    await expect.poll(() => frame).not.toContain("allow_outside_workspace");
    await submit("/permissions outside-both");
    await expect.poll(() => frame).toContain("已恢复 soft");
    expect(JSON.parse(await readFile(path, "utf8")).sandbox).toEqual({ mode: "soft", ask_outside_workspace: true, ask_outside_shell: true });
    expect(config.sandbox.mode).toBe("off");
    await submit("!cd .. && echo reviewed > result.txt");
    await expect.poll(() => frame).toContain("命令将访问工作区外路径");
    expect(frame).toContain("cd .. && echo reviewed > result.txt");
    expect(approvals.pending()).toEqual([]);
    await expect(readFile(join(home, "result.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    stdin.write("y");
    await expect.poll(async () => (await readFile(join(home, "result.txt"), "utf8").catch(() => "")).trim()).toBe("reviewed");
    await expect.poll(() => frame).not.toContain("命令将访问工作区外路径");
  } finally {
    app.unmount(); app.cleanup();
    await rm(home, { recursive: true, force: true, maxRetries: 10 });
  }
}, 15000);

it("confirms global permissions only in the terminal and reloads Desktop changes before the next command", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-permissions-global-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  await writeFile(join(home, "config.json"), JSON.stringify({ updates: { check: false } }));
  const config = loadConfig({ home, workspace });
  const approvals = new ApprovalBroker();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 132, rows: 46, isTTY: true });
  let frame = "";
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} approvals={approvals} initialPrompt="/permissions phone-on" />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const submit = async (line: string, expected: string) => {
    stdin.write(line);
    // A previous permission notice can already contain the next command.
    await expect.poll(() => frame).toContain(`❯ ${line}`);
    stdin.write("\r");
    await expect.poll(() => frame).toContain(expected);
  };
  try {
    await expect.poll(() => frame).toContain("请先用 /permissions ask");
    await submit("/permissions edits", "已保存到个人配置");
    await submit("/permissions phone-on", "同意并保存到个人配置");
    expect(approvals.pending()).toEqual([]);
    stdin.write("n");
    await expect.poll(() => frame).toContain("未更改默认设置");
    expect(readPersonalPermissions(home).shareWithPhone).toBe(false);
    await submit("/permissions phone-on", "同意并保存到个人配置");
    stdin.write("y");
    await expect.poll(() => frame).toContain("已共享普通工具权限");
    await submit("/permissions codex-on", "https://chatgpt.com/backend-api/codex");
    expect(approvals.pending()).toEqual([]);
    stdin.write("y");
    await expect.poll(() => frame).toContain("已全局授权");
    expect(readPersonalPermissions(home)).toMatchObject({ shareWithPhone: true, trustCodex: true });
    await submit("/permissions phone-off", "已关闭手机权限共享");
    await submit("/permissions codex-off", "已撤销全局 Codex 授权");
    expect(readPersonalPermissions(home)).toMatchObject({ shareWithPhone: false, trustCodex: false });
    await savePersonalPermissions(home, { outside: "shell" });
    await submit("/permissions terminal-on", "请先在交互终端");
    await submit("/permissions allow", "已保存到个人配置");
    await savePersonalPermissions(home, { allow_all_commands: true });
    await submit("/permissions terminal-on", "同意并保存到个人配置");
    expect(approvals.pending()).toEqual([]);
    stdin.write("n");
    await expect.poll(() => frame).toContain("未更改默认设置");
    expect(readPersonalPermissions(home).terminalCommandGrantId).toBeUndefined();
    await submit("/permissions terminal-on", "同意并保存到个人配置");
    stdin.write("y");
    await expect.poll(() => frame).toContain("交互终端已允许所有命令");
    await submit("!cd .. && echo terminal > terminal.txt", "terminal.txt");
    await expect.poll(async () => (await readFile(join(home, "terminal.txt"), "utf8").catch(() => "")).trim()).toBe("terminal");
    await submit("/permissions terminal-off", "已恢复交互终端命令检查");
    expect(readPersonalPermissions(home)).toMatchObject({ allowAllCommands: true, terminalCommandGrantId: undefined });
    await submit("!cd .. && echo pending", "命令将访问工作区外路径");
    expect(approvals.pending()).toEqual([]);
    stdin.write("n");
    await expect.poll(() => frame).not.toContain("命令将访问工作区外路径");
  } finally {
    app.unmount(); app.cleanup();
    await rm(home, { recursive: true, force: true, maxRetries: 10 });
  }
}, 20000);

it("accepts a clicked model question option without inserting mouse bytes", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-question-mouse-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  // Clicking a question option needs the mouse, which the TUI only takes in
  // app mode; the native default leaves every report to the terminal.
  const config = { ...loadConfig({ workspace }), mouse: "app" as const };
  let answer = "";
  const run = vi.spyOn(AgentRunner.prototype, "run").mockImplementation(async (messages, _mode, signal, _onEvent, _approve, _persist, _inbox, askUser) => {
    answer = await askUser!({ question: "Choose a database", options: [{ label: "SQLite" }, { label: "Postgres" }] }, signal);
    messages.push({ role: "assistant", content: `Selected ${answer}` });
    return { ok: true, text: `Selected ${answer}`, steps: 1, modelCalls: 1, elapsedMs: 1, messages };
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true });
  let frame = "";
  // readFrame rebuilds the newest repaint from the raw tail: on a loaded runner
  // the first frame can arrive split, and keying on the header text ("Auto")
  // then finds nothing to record and the whole test times out.
  stdout.on("data", (data) => { frame = readFrame(stdout, data); });
  const app = render(<App config={config} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: false, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame, { timeout: 10_000 }).toContain("Message luban");
    stdin.write("choose");
    await expect.poll(() => frame).toContain("choose");
    stdin.write("\r");
    await expect.poll(() => frame).toContain("Choose a database");
    const lines = frame.split("\n");
    const draftRow = lines.findIndex(line => line.includes("其他答案…")) + 1;
    const optionRow = lines.findIndex(line => line.includes("2. Postgres")) + 1;
    expect(draftRow).toBeGreaterThan(0);
    expect(optionRow).toBeGreaterThan(0);
    // A mouse report in the free-text field must not become part of the answer.
    stdin.write(`\u001b[<0;10;${draftRow}M`);
    stdin.write(`\u001b[<0;10;${draftRow}m`);
    stdin.write(`\u001b[32;10;${draftRow}M`);
    stdin.write(Buffer.from([0x1b, 0x5b, 0x4d, 32, 42, draftRow + 32]));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(frame).toContain("其他答案…");
    expect(frame).not.toContain("[<0;");
    expect(frame).not.toContain("[32;");
    // Clicking the option row resolves the model's question.
    stdin.write(`\u001b[<0;10;${optionRow}M`);
    await expect.poll(() => answer).toBe("Postgres");
    await expect.poll(() => frame).toContain("Selected Postgres");
  } finally {
    app.unmount();
    app.cleanup();
    run.mockRestore();
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 10000);

it("pages a long restart command and accepts only a single approval", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-restart-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = loadConfig({ workspace });
  let answer = "";
  const command = ["python3 - <<'PY'", ...Array.from({ length: 20 }, (_, i) => `# review line ${i}`), "# reboot target: robot", "PY"].join("\n");
  const run = vi.spyOn(AgentRunner.prototype, "run").mockImplementation(async (messages, _mode, _signal, _events, approve) => {
    answer = await approve({ name: "bash", description: "shell", risk: "execute", parameters: {}, approvalOnceOnly: true,
      approvalReason: "重启操作仅可允许本次执行", async execute() { return "unused"; } }, { command });
    return { ok: true, text: "approved", steps: 1, modelCalls: 1, elapsedMs: 1, messages };
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 30, isTTY: true });
  let frame = "";
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame).toContain("Message luban");
    stdin.write("test restart");
    await expect.poll(() => frame).toContain("test restart");
    stdin.write("\r");
    await expect.poll(() => frame).toContain("重启操作仅可允许本次执行");
    expect(frame).toContain("1–6/23");
    expect(frame).toContain("允许一次");
    expect(frame).not.toContain("本次会话不再询问");
    stdin.write("t");
    stdin.write("a");
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(answer).toBe("");
    for (let page = 0; page < 3; page++) {
      stdin.write("\u001b[6~");
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    await expect.poll(() => frame).toContain("# reboot target: robot");
    expect(frame.split("\n").length).toBeLessThanOrEqual(31);
    stdin.write("y");
    await expect.poll(() => answer).toBe("once");
  } finally {
    app.unmount();
    app.cleanup();
    run.mockRestore();
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 10000);

it("shows a saved, actionable conclusion when a model run still times out", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-timeout-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = loadConfig({ workspace });
  const run = vi.spyOn(AgentRunner.prototype, "run").mockRejectedValue(new Error("model stream idle timeout after 1s"));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true });
  let frame = "";
  // readFrame rebuilds the newest repaint from the raw tail: on a loaded runner
  // the first frame can arrive split, and keying on the header text ("Auto")
  // then finds nothing to record and the whole test times out.
  stdout.on("data", (data) => { frame = readFrame(stdout, data); });
  const app = render(<App config={config} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: false, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame, { timeout: 10_000 }).toContain("Message luban");
    stdin.write("do work");
    await expect.poll(() => frame).toContain("do work");
    stdin.write("\r");
    await expect.poll(() => frame).toContain("任务执行失败");
    expect(frame).toContain("模型请求重试后仍超时");
    expect(frame).toContain("当前执行记录已保留");
    expect(frame).toContain("继续");
  } finally {
    app.unmount();
    app.cleanup();
    run.mockRestore();
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 10000);

it("copies the last answer with Ctrl+Y", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-copy-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = loadConfig({ workspace });
  const store = new SessionStore(home);
  const session = store.create(config.project, workspace, "auto", config.model.id, [
    { role: "user", content: "prompt" },
    { role: "assistant", content: "previous answer" },
  ]);
  await store.save(session);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let frame = "";
  let raw = "";
  stdout.on("data", data => {
    raw += String(data);
    const text = stripVTControlCharacters(String(data));
    if (text.includes("Auto")) frame = text;
  });
  const app = render(<App config={config} resume={session.id} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame).toContain("previous answer");
    // Ctrl+Y is the keyboard copy (opencode-style); selection itself is the
    // terminal's Shift+drag, so there is no in-app selection mode.
    stdin.write("\u0019");
    await expect.poll(() => raw).toContain("\u001b]52;c;");
    const payload = /\]52;c;([A-Za-z0-9+/=]+)\u0007/u.exec(raw);
    expect(Buffer.from(payload![1]!, "base64").toString("utf8")).toContain("previous answer");
    await expect.poll(() => frame).toMatch(/已复制到系统剪贴板|已发送 OSC52|OSC52 已发送/u);
  } finally {
    app.unmount();
    app.cleanup();
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 10000);

it("copies a dragged output selection on release", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-drag-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  // A plain drag only selects in-app in app mode; native mode hands the drag to
  // the terminal, which app-mouse-mode.test.tsx covers.
  const config = { ...loadConfig({ workspace }), mouse: "app" as const };
  const store = new SessionStore(home);
  const session = store.create(config.project, workspace, "auto", config.model.id, [
    { role: "user", content: "prompt" },
    { role: "assistant", content: "previous answer" },
  ]);
  await store.save(session);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let frame = "";
  let raw = "";
  stdout.on("data", data => {
    raw += String(data);
    const text = stripVTControlCharacters(String(data));
    if (text.includes("Auto")) frame = text;
  });
  const app = render(<App config={config} resume={session.id} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame).toContain("previous answer");
    const displayed = frame.split("\n");
    const row = displayed.findIndex(line => line.includes("previous answer")) + 1;
    const column = displayed[row - 1]!.indexOf("previous answer") + 1;
    expect(row).toBeGreaterThan(0);
    const report = (code: number, x: number, end = "M") => `\u001b[<${code};${x};${row}${end}`;
    stdin.write(report(0, column));
    stdin.write(report(32, column + 8));
    stdin.write(report(0, column + 8, "m"));
    // A plain drag selects in-app and copies on release, like OpenCode.
    await expect.poll(() => raw).toContain(osc52CopySequence("previous"));
    await expect.poll(() => frame).toMatch(/已复制选中内容|已发送 OSC52/u);
    expect(frame).toContain("previous answer");
  } finally {
    app.unmount();
    app.cleanup();
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 10000);

it("keeps the live composer on screen and pages inside a restored long reply", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = loadConfig({ workspace });
  const store = new SessionStore(home);
  const session = store.create(config.project, workspace, "auto", config.model.id, [
    { role: "user", content: "previous prompt" },
    { role: "assistant", content: Array.from({ length: 100 }, (_, i) => `answer-line-${i}`).join("\n") },
  ]);
  await store.save(session);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let frame = "";
  stdout.on("data", data => { const text = stripVTControlCharacters(String(data)); if (text.includes("Auto")) frame = text; });
  const app = render(<App config={config} resume={session.id} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame, { timeout: 5000 }).toContain("answer-line-99");
    expect(frame.split("\n").length).toBeLessThanOrEqual(25);
    stdin.write("\u001b[5~");
    await expect.poll(() => frame).not.toContain("answer-line-99");
    expect(frame).toContain("answer-line-");
    stdin.write(Array.from({ length: 30 }, (_, i) => `paste-${i}`).join("\n"));
    await expect.poll(() => frame).toContain("paste-29");
    expect(frame).not.toContain("paste-0\n");
    expect(frame.split("\n").length).toBeLessThanOrEqual(25);
    stdin.write("\u0001");
    await expect.poll(() => frame).toContain("paste-0");
    stdin.write("\u0005");
    await expect.poll(() => frame).toContain("paste-29");
  } finally {
    app.unmount();
    app.cleanup();
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 15000);

it("confirms the export filename in a dialog and writes the edited name", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-export-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = loadConfig({ workspace });
  const store = new SessionStore(home);
  const session = store.create(config.project, workspace, "auto", config.model.id, [
    { role: "user", content: "previous prompt" },
    { role: "assistant", content: "previous answer" },
  ]);
  await store.save(session);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 24, isTTY: true });
  let frame = "";
  stdout.on("data", data => { const text = stripVTControlCharacters(String(data)); if (text.includes("Auto")) frame = text; });
  const app = render(<App config={config} resume={session.id} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame, { timeout: 5000 }).toContain("previous answer");
    await new Promise(resolve => setTimeout(resolve, 300));
    stdin.write("/export");
    await new Promise(resolve => setTimeout(resolve, 100));
    stdin.write("\r");
    // The dialog shows the default name and the resolved destination before writing.
    await expect.poll(() => frame).toContain("导出 Markdown");
    expect(frame).toContain("luban-export-");
    expect(frame).toContain("保存到");
    // Edit the name to an absolute path inside the temp home, then confirm.
    stdin.write("\u0015");
    const target = join(home, "renamed-export.md");
    stdin.write(target);
    await expect.poll(() => frame).toContain("renamed-export.md");
    stdin.write("\r");
    await expect.poll(() => frame).not.toContain("导出 Markdown");
    await expect.poll(async () => {
      try { return await readFile(target, "utf8"); } catch { return ""; }
    }, { timeout: 5000 }).toContain("previous answer");
  } finally {
    app.unmount();
    app.cleanup();
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 15000);

it("keeps the first exchange in view when a compacted follow-up finishes", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-wheel-compaction-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const base = loadConfig({ workspace, home });
  const model = { ...base.model, id: "mock/local", provider: "mock", api: "openai" as const, model: "local", name: "Local", apiKey: "", headers: {}, baseUrl: "http://127.0.0.1/v1" };
  const config = { ...base, model, models: [model], mouse: "app" as const,
    contextWindow: 24_576, contextReserve: 1024, maxTokens: 1024, semanticCompaction: false };
  const store = new SessionStore(home);
  const turns = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, "0"));
  const session = store.create(config.project, workspace, "auto", model.id, turns.flatMap(id => [
    { role: "user" as const, content: `question-${id}` },
    // Force request compaction with saved reasoning, without adding visible rows.
    { role: "assistant" as const, content: `answer-${id}`, reasoning_content: id === "04" ? "x".repeat(100_000) : "" },
  ]));
  session.title = "Wheel test"; // Do not mistake a title for the first question.
  session.titleSource = "model";
  await store.save(session);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const complete = vi.spyOn(OpenAiClient.prototype, "complete").mockImplementation(async () => {
    await gate;
    return { content: "answer-13", reasoning: "", toolCalls: [], usage: { input: 1, output: 1 } };
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 90, rows: 28, isTTY: true });
  let frame = "";
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} resume={session.id} initialPrompt="question-13" />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => complete.mock.calls.length).toBe(1);
    const request = complete.mock.calls[0]![0];
    expect(request.some(m => m.content?.startsWith("[luban context summary]"))).toBe(true);
    expect(request.some(m => m.content === "question-01")).toBe(false);
    expect(frame).not.toContain("question-01");
    stdin.write("\x1b[<64;20;10M".repeat(60));
    await expect.poll(() => frame).toContain("answer-01");
    expect(frame).toContain("question-01");
    expect(frame).toContain("本会话 13 轮 · 已到最早");
    finish();
    await expect.poll(() => frame).toContain("Completed in 1 step");
    await expect.poll(() => liveSessions.status(home, config.project, session.id)?.running).toBe(false);
    await expect.poll(() => frame).toContain("Auto ❯");
    expect(frame).toContain("question-01");
    expect(frame).toContain("answer-01");
    expect(frame).toContain("本会话 13 轮 · 已到最早");
    stdin.write("\x1b[<65;20;10M".repeat(60));
    await expect.poll(() => frame).toContain("answer-13");
    expect(frame).not.toContain("已到最早");
    const saved = await store.load(session.id, config.project, workspace);
    expect(saved?.messages.filter(m => m.role !== "system").map(m => m.content))
      .toEqual([...turns, "13"].flatMap(id => [`question-${id}`, `answer-${id}`]));
  } finally {
    finish();
    app.unmount(); app.cleanup(); complete.mockRestore();
    liveSessions.remove(home, config.project, session.id);
    await rm(home, { recursive: true, force: true });
  }
}, 15000);

it("scrolls the transcript with the wheel without expanding execution details", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-wheel-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = { ...loadConfig({ workspace }), mouse: "app" as const };
  const store = new SessionStore(home);
  const output = Array.from({ length: 40 }, (_, index) => `OUTPUT-${String(index + 1).padStart(2, "0")}`).join("\n");
  const session = store.create(config.project, workspace, "auto", config.model.id, [
    ...Array.from({ length: 12 }, (_, index) => ({ role: "user" as const, content: `history-line-${String(index + 1).padStart(2, "0")}` })),
    { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function" as const, function: { name: "bash", arguments: JSON.stringify({ command: "seq 40" }) } }] },
    { role: "tool", tool_call_id: "call-1", content: output },
    { role: "assistant", content: "final answer" },
  ]);
  await store.save(session);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 40, isTTY: true });
  let frame = "";
  // Ink debug writes whole screens without erasing the previous one. Keep only
  // the latest screen; readFrame's erase-delimited history retains stale rows.
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} resume={session.id} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const wheel = (code: number, count = 1): void => {
    for (let index = 0; index < count; index += 1) stdin.write(`\u001b[<${code};20;20M`);
  };
  const visible = (text: string) => expect.poll(() => frame, { timeout: 5000 }).toContain(text);
  const collapsed = async () => {
    await visible("… /details 展开更多输出");
    expect(frame).toContain("OUTPUT-01");
    expect(frame).not.toContain("OUTPUT-40");
  };
  const scrollRoundTrip = async () => {
    // Line 01 is also the title, so it cannot prove that the viewport moved.
    expect(frame).not.toContain("history-line-02");
    wheel(64, 50);
    await visible("history-line-02");
    expect(frame).not.toContain("final answer");
    wheel(65, 60);
    await visible("final answer");
  };
  const toggleDetails = async () => {
    stdin.write("/details");
    await visible("❯ /details");
    stdin.write("\r");
  };
  try {
    await collapsed();
    const bottom = frame;
    wheel(64);
    await expect.poll(() => frame).not.toBe(bottom);
    await collapsed();
    await scrollRoundTrip();
    await collapsed();

    await toggleDetails();
    await visible("OUTPUT-40");
    await scrollRoundTrip();
    await visible("OUTPUT-40");

    await toggleDetails();
    await collapsed();
    await scrollRoundTrip();
    await collapsed();
  } finally {
    app.unmount();
    app.cleanup();
    if (oldHome === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = oldHome;
  }
}, 15000);
