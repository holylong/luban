import React from "react";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { readProviderKeys } from "../core/provider-auth.js";
import { ProviderAddDialog, parseModelInput } from "./provider-add-dialog.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.clearAllMocks();
});

function providerStub(ids: string[]): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      if (request.url?.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: ids.map(id => ({ id })) }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") { reject(new Error("no port")); return; }
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}/v1` });
    });
  });
}

async function setup() {
  const home = await mkdtemp(join(tmpdir(), "luban-add-dialog-"));
  const workspace = await mkdtemp(join(tmpdir(), "luban-add-workspace-"));
  const stub = await providerStub(["gpt-6-luna", "text-embedding-3-small", "claude-sonnet-4"]);
  cleanups.push(async () => {
    await new Promise<void>(resolve => stub.server.close(() => resolve()));
  });
  const added = vi.fn();
  const closed = vi.fn();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 140, rows: 40, isTTY: true });
  let frame = "";
  stdout.on("data", data => { frame = stripVTControlCharacters(String(data)); });
  const app = render(<ProviderAddDialog home={home} workspace={workspace} onAdded={added} onClose={closed} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  cleanups.push(async () => { app.unmount(); app.cleanup(); });
  await expect.poll(() => frame).toContain("新增 Provider");
  return { home, workspace, baseUrl: stub.baseUrl, added, closed, stdin, frame: () => frame };
}

it("adds a provider from name, base URL and key without typing any model name", async () => {
  const ui = await setup();
  ui.stdin.write("local-gateway");
  await expect.poll(ui.frame).toContain("名称: local-gateway");
  ui.stdin.write("\u001b[B");
  await expect.poll(ui.frame).toContain("› 接口地址");
  ui.stdin.write(ui.baseUrl);
  await expect.poll(ui.frame).toContain(`接口地址: ${ui.baseUrl}`);
  ui.stdin.write("\u001b[B");
  await expect.poll(ui.frame).toContain("› API Key");
  ui.stdin.write("sk-tui-secret");
  await expect.poll(ui.frame).toContain("API Key: •••••••••••••");
  expect(ui.frame()).not.toContain("sk-tui-secret");
  ui.stdin.write("\r");

  await expect.poll(() => ui.added.mock.calls, { timeout: 5000 }).toHaveLength(1);
  expect(ui.added.mock.calls[0]?.[0]).toMatchObject({
    provider: "local-gateway",
    models: ["gpt-6-luna", "claude-sonnet-4"],
    discovered: true,
  });
  expect(readProviderKeys(ui.home)["local-gateway"]).toBe("sk-tui-secret");
  const raw = await readFile(join(ui.home, "config.json"), "utf8");
  expect(raw).not.toContain("sk-tui-secret");
  expect(JSON.parse(raw).providers["local-gateway"]).toMatchObject({ base_url: ui.baseUrl });
});

it("requires name and base URL, and Esc closes the dialog", async () => {
  const ui = await setup();
  ui.stdin.write("\r");
  await expect.poll(ui.frame).toContain("请填写服务商名称和接口地址");
  expect(ui.added).not.toHaveBeenCalled();
  ui.stdin.write("\u001b");
  await expect.poll(() => ui.closed).toHaveBeenCalled();
});

it("splits model names on commas and newlines", () => {
  expect(parseModelInput("a, b\nc, ,a")).toEqual(["a", "b", "c"]);
});
