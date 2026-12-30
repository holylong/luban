import React from "react";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "../core/config.js";
import { App } from "./app.js";

const originalHome = process.env.LUBAN_HOME;
const originalBin = process.env.LUBAN_CODEX_BIN;
const originalLog = process.env.LUBAN_CODEX_ACCOUNT_TEST_LOG;
const originalMode = process.env.LUBAN_CODEX_MODE;
// These cases drive a fake CLI. Auto transport would first try the real ChatGPT
// backend with the developer's ~/.codex login, which is slow and machine
// dependent, so pin the transport to the CLI under test.
process.env.LUBAN_CODEX_MODE = "cli";
afterEach(() => {
  if (originalHome === undefined) delete process.env.LUBAN_HOME;
  else process.env.LUBAN_HOME = originalHome;
  if (originalBin === undefined) delete process.env.LUBAN_CODEX_BIN;
  else process.env.LUBAN_CODEX_BIN = originalBin;
  if (originalLog === undefined) delete process.env.LUBAN_CODEX_ACCOUNT_TEST_LOG;
  else process.env.LUBAN_CODEX_ACCOUNT_TEST_LOG = originalLog;
  if (originalMode === undefined) delete process.env.LUBAN_CODEX_MODE;
  else process.env.LUBAN_CODEX_MODE = originalMode;
});

it("shows real Codex input/output and cache usage after a task", async () => {
  process.env.LUBAN_CODEX_MODE = "cli";
  const home = await mkdtemp(join(tmpdir(), "luban-codex-tokens-ui-"));
  const fake = join(home, "codex");
  await writeFile(fake, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on('end', () => {
  fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({content:'Task complete',tool_calls:[]}));
  process.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:120,cached_input_tokens:100,output_tokens:30,reasoning_output_tokens:20}}) + '\\n');
});
`, { mode: 0o755 });
  process.env.LUBAN_HOME = home;
  process.env.LUBAN_CODEX_BIN = fake;
  const config = loadConfig({ workspace: home, model: "codex/gpt-6.1-sol" });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 150, rows: 40, isTTY: true });
  let frame = "";
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await expect.poll(() => frame).toContain("Auto");
    stdin.write("hello");
    await new Promise(resolve => setTimeout(resolve, 80));
    stdin.write("\r");
    await expect.poll(() => frame).toContain("https://chatgpt.com/backend-api/codex");
    stdin.write("y");
    // The CLI child needs a moment to boot and finish its turn; one second is
    // not enough on a loaded CI runner, and the test must outlive the poll.
    await expect.poll(() => frame, { timeout: 10000 }).toContain("120↑ 30↓ · cache 83%");
    await expect.poll(() => frame, { timeout: 10000 }).toContain("Task complete");
  } finally { app.unmount(); app.cleanup(); }
}, 30000);

it.each([false, true])("shows quota and confirms exactly one reset (usage/refresh failures: %s)", async (failReads) => {
  process.env.LUBAN_CODEX_MODE = "cli";
  const home = await mkdtemp(join(tmpdir(), "luban-codex-usage-ui-"));
  const workspace = join(home, "workspace");
  const fake = join(home, "codex");
  const log = join(home, "requests.jsonl");
  await mkdir(workspace);
  await writeFile(fake, `#!/usr/bin/env node
const fs = require('fs');
let buffer = '';
process.stdin.on('data', part => {
  buffer += part;
  let newline = buffer.indexOf('\\n');
  while (newline >= 0) {
    const request = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    if (request.id === 0) process.stdout.write(JSON.stringify({ id: 0, result: {} }) + '\\n');
    if (request.id === 1) {
      fs.appendFileSync(process.env.LUBAN_CODEX_ACCOUNT_TEST_LOG, request.method + '\\n');
      const consumed = fs.readFileSync(process.env.LUBAN_CODEX_ACCOUNT_TEST_LOG, 'utf8').includes('account/rateLimitResetCredit/consume');
      if (${failReads} && (request.method === 'account/usage/read' || (consumed && request.method === 'account/rateLimits/read'))) {
        process.stdout.write(JSON.stringify({ id: 1, error: { message: 'temporary read failure' } }) + '\\n');
        newline = buffer.indexOf('\\n');
        continue;
      }
      const result = request.method === 'account/rateLimits/read' ? {
        rateLimits: { limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 300 } },
        rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'card-1', status: 'available' }] },
      } : request.method === 'account/usage/read' ? {
        summary: { lifetimeTokens: 1234 }, dailyUsageBuckets: [{ startDate: '2026-09-28', tokens: 100 }],
      } : { outcome: 'reset' };
      process.stdout.write(JSON.stringify({ id: 1, result }) + '\\n');
    }
    newline = buffer.indexOf('\\n');
  }
});
`, { mode: 0o755 });
  process.env.LUBAN_HOME = home;
  process.env.LUBAN_CODEX_BIN = fake;
  process.env.LUBAN_CODEX_ACCOUNT_TEST_LOG = log;
  const config = loadConfig({ workspace, model: "codex/default" });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 40, isTTY: true });
  let frame = "";
  stdout.on("data", (data) => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const type = async (value: string) => {
    stdin.write(value);
    await new Promise((resolve) => setTimeout(resolve, 80));
    stdin.write("\r");
  };
  const requests = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  try {
    await expect.poll(() => frame, { timeout: 5000 }).toContain("Auto");
    await type("/status");
    await expect.poll(() => frame, { timeout: 5000 }).toContain("剩余 75.0%");
    stdin.write("\r");
    await expect.poll(() => frame).not.toContain("状态与 Codex 额度");
    await type("/usage");
    await expect.poll(() => frame, { timeout: 5000 }).toContain(failReads ? "用量统计暂不可用" : "累计 token：1,234");
    expect(frame).toContain("可用重置卡：1 张");
    expect(await requests()).not.toContain("account/rateLimitResetCredit/consume");
    // Reset is reachable from /usage itself, without closing the page first.
    stdin.write("r");
    await expect.poll(() => frame).toContain("使用 Codex 重置卡？");
    stdin.write("\u001b");
    await expect.poll(() => frame).not.toContain("使用 Codex 重置卡？");
    expect(await requests()).not.toContain("account/rateLimitResetCredit/consume");
    await type("/usage reset");
    await expect.poll(() => frame).toContain("使用 Codex 重置卡？");
    await new Promise(resolve => setTimeout(resolve, 100));
    stdin.write("\r");
    await new Promise(resolve => setTimeout(resolve, 50));
    stdin.write("\r"); // Repeated confirmation must never consume two cards.
    await expect.poll(() => frame, { timeout: 5000 }).toContain("已使用一张重置卡");
    if (failReads) expect(frame).toContain("兑换结果已返回");
    expect((await requests()).filter((method) => method === "account/rateLimitResetCredit/consume")).toHaveLength(1);
  } finally {
    app.unmount();
    app.cleanup();
  }
}, 20000);
