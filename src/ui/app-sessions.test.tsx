import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../core/config.js";
import { liveSessions } from "../core/live-session.js";
import { OpenAiClient } from "../core/openai.js";
import { SessionStore } from "../core/session-store.js";
import { App } from "./app.js";

it.each(["read", "chat"] as const)("retains Desktop %s when enabling outside review until an explicit mode switch", async webMode => {
  const home = await mkdtemp(join(tmpdir(), "luban-session-permissions-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  await writeFile(join(workspace, "sample.txt"), "workspace-only-content");
  const base = loadConfig({ workspace, home });
  const model = { ...base.model, id: "mock/local", provider: "mock", api: "openai" as const, model: "local", name: "Local",
    apiKey: "", headers: {}, baseUrl: "http://127.0.0.1/v1" };
  const config = { ...base, model, models: [model] };
  const store = new SessionStore(home);
  const session = store.create(config.project, workspace, "agent", model.id, [{ role: "user", content: "Desktop" }]);
  session.titleSource = "model";
  session.webMode = webMode;
  if (webMode === "read") session.preset = "minimal";
  await store.save(session);
  const complete = vi.spyOn(OpenAiClient.prototype, "complete").mockResolvedValue({
    content: "Profile checked", reasoning: "", toolCalls: [], usage: { input: 1, output: 1 },
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 124, rows: 42, isTTY: true });
  let frame = "";
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} resume={session.id} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const submit = async (line: string, expected: string) => {
    stdin.write(line);
    await expect.poll(() => frame).toContain(line);
    stdin.write("\r");
    await expect.poll(() => frame, { timeout: 5000 }).toContain(expected);
  };
  try {
    await expect.poll(() => frame, { timeout: 5000 }).toContain("Resumed Desktop");
    expect(frame).toContain(webMode === "read" ? "Ask ❯" : "Chat ❯");
    await submit("/permissions outside-both", "已保存工作区外访问");
    await submit("/queue inspect @sample.txt", "Profile checked");
    const [messages, tools] = complete.mock.calls[0]!;
    const names = tools.map(tool => (tool.function as { name: string }).name).sort();
    expect(names).toEqual(webMode === "read" ? ["attach_image", "get_background_task", "read_image"] : ["web_fetch"]);
    expect(JSON.stringify(messages).includes("workspace-only-content")).toBe(webMode !== "chat");
    await expect.poll(() => liveSessions.status(home, config.project, session.id)?.running).toBe(false);
    await submit("!echo blocked > blocked.txt", webMode === "read" ? "ASK mode is read-only" : "Shell is unavailable");
    await expect(readFile(join(workspace, "blocked.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await submit("/mode agent", "Mode switched to AGENT");
    await submit("!cd .. && echo allowed > sibling.txt", "命令将访问工作区外路径");
    stdin.write("y");
    await expect.poll(async () => (await readFile(join(home, "sibling.txt"), "utf8").catch(() => "")).trim()).toBe("allowed");
    await expect.poll(() => liveSessions.status(home, config.project, session.id)?.running).toBe(false);
    expect((await store.load(session.id, config.project, workspace))?.webMode).toBeUndefined();
  } finally {
    app.unmount(); app.cleanup(); complete.mockRestore();
    liveSessions.remove(home, config.project, session.id);
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}, 20000);

it("lists only other nonempty sessions and resumes the displayed selection", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-session-picker-"));
  const oldHome = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const config = loadConfig({ workspace });
  const store = new SessionStore(home);
  const current = store.create(config.project, workspace, "auto", config.model.id, [{ role: "user", content: "Current parser task" }]);
  const target = store.create(config.project, workspace, "auto", config.model.id, [{ role: "user", content: "Historical robot task" }]);
  const empty = store.create(config.project, workspace, "auto", config.model.id, [{ role: "system", content: "instructions" }]);
  empty.inputHistory = ["/models", "/sessions"];
  await store.save(current);
  await store.save(target);
  await store.save(empty);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 32, isTTY: true });
  let frame = "";
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} resume={current.id} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const command = async (text: string) => {
    stdin.write(text);
    await expect.poll(() => frame).toContain(text);
    stdin.write("\r");
  };
  try {
    await expect.poll(() => frame, { timeout: 5000 }).toContain("Resumed Current parser task");
    await command("/sessions");
    await expect.poll(() => frame).toContain("Sessions · 1 条");
    expect(frame).toContain("Historical robot task");
    expect(frame).not.toContain("●当前");
    expect(frame).not.toContain("New session");
    let query = "";
    for (const character of target.updatedAt.slice(0, 4)) {
      query += character;
      stdin.write(character);
      await expect.poll(() => frame).toContain(`filter: ${query}`);
    }
    stdin.write("\r");
    await expect.poll(() => frame).toContain("Opened Historical robot task");
    await command("/sessions");
    await expect.poll(() => frame).toContain("Sessions · 1 条");
    expect(frame).toContain("› Current parser task");
    stdin.write("\u001b");
    await expect.poll(() => frame).not.toContain("Sessions · 1 条");
    await command("/new");
    await expect.poll(() => frame).toContain("New session");
    await command("/sessions");
    await expect.poll(() => frame).toContain("Sessions · 2 条");
    expect(frame).toContain("Current parser task");
    expect(frame).toContain("Historical robot task");
    expect((await store.load(empty.id, config.project))?.inputHistory).toEqual(empty.inputHistory);
  } finally {
    app.unmount();
    app.cleanup();
    if (oldHome === undefined) delete process.env.LUBAN_HOME; else process.env.LUBAN_HOME = oldHome;
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}, 10000);
