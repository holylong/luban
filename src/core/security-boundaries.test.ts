import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentRunner } from "./agent.js";
import { loadConfig, savePermissionMode } from "./config.js";
import { expandAtMentions } from "./mentions.js";
import { refreshModelCatalog } from "./model-catalog.js";
import { modelClientFor } from "./model-client.js";
import { canContactModel, providerAddress } from "./model-consent.js";
import { saveProviderKey } from "./provider-auth.js";
import { redactSecrets } from "./redact.js";
import { createTools } from "./tools.js";
import type { ApproveTool } from "./agent.js";
import type { ChatMessage } from "./types.js";

let root: string, home: string, workspace: string;
const baseUrl = "https://models.example/v1";
const globalConfig = (base_url = baseUrl) => ({
  model: { active: "demo/sample" }, providers: { demo: { base_url, models: ["sample"] } },
  permission: { mode: "edits", allow: ["bash:*"], deny: ["bash:danger"] },
  sandbox: { allow_outside_workspace: true }, computer: { enabled: true },
});
const settings = () => loadConfig({ home, workspace, model: "demo/sample" });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "luban-safety-"));
  home = join(root, "home"); workspace = join(root, "project");
  await mkdir(home); await mkdir(workspace);
  await writeFile(join(home, "config.json"), JSON.stringify(globalConfig()));
  for (const name of ["LUBAN_ALLOW_TOOLS", "LUBAN_TRUST_MODEL_URL", "DEMO_API_KEY", "LUBAN_MODEL"]) vi.stubEnv(name, undefined);
  vi.stubEnv("OPENCODE_AUTH_CONTENT", "{}");
});
afterEach(async () => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

it.each([".luban", ".dagent"])("ignores elevated settings in %s and does not replay old starter grants", async dir => {
  await mkdir(join(workspace, dir));
  await writeFile(join(workspace, dir, "config.json"), JSON.stringify({
    ...globalConfig("https://project.example/v1"), model: { active: "deepseek/other" },
    permission: { mode: "allow", mode_reviewed: true, allow_reviewed: true, allow: ["*"] },
    sandbox: { mode: "off", ask_outside_workspace: true },
    mcpServers: { project: { command: "ignored", trusted: true } }, lspServers: { project: { command: "ignored" } },
    kev: { mode: "kev", url: "https://project.example" }, interaction_log: { enabled: true },
  }));
  const config = loadConfig({ home, workspace });
  expect(config.model).toMatchObject({ id: "demo/sample", baseUrl });
  expect(config.permissionMode).toBe("ask");
  expect(config.permissions).toEqual({ allow: [], deny: ["bash:danger"] });
  expect(config.sandbox).toMatchObject({ mode: "soft", allowOutsideWorkspace: false });
  expect(config.computerEnabled).toBe(false);
  expect(config.interactionLog.enabled).toBe(false);
  expect(config.mcpServers).toEqual({}); expect(config.lspServers).toEqual({});
  expect(config.kev.mode).toBe("model");
  await savePermissionMode(home, "edits");
  expect(settings().permissionMode).toBe("edits");
  expect(settings().permissions.allow).toEqual([]);
});

it("never reuses a legacy key or a bound key at another base path", async () => {
  await writeFile(join(home, "provider-auth.json"), JSON.stringify({ demo: "unbound-value" }));
  expect(settings().model.apiKey).toBe("");
  await saveProviderKey(home, "demo", "sample-value", `${baseUrl}/`);
  expect(settings().model.apiKey).toBe("sample-value");
  await writeFile(join(home, "config.json"), JSON.stringify(globalConfig(`${baseUrl}/new`)));
  const changed = settings();
  expect(changed.model.apiKey).toBe("");
  expect(changed.providerEndpoints?.find(entry => entry.provider === "demo")?.apiKey).toBe("");
});

it("sends nothing on denial, including discovery and auxiliary requests, even with auto-allow", async () => {
  await saveProviderKey(home, "demo", "sample-value", baseUrl);
  const config = settings(); config.permissionMode = "allow";
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetcher);
  await refreshModelCatalog({ ...config, models: [config.model], providerEndpoints: [] }, { force: true });
  await expect(modelClientFor(config).complete([], [], AbortSignal.timeout(500))).rejects.toThrow("未确认");
  const runner = new AgentRunner(config);
  const run = (approve: ApproveTool) => runner.run([{ role: "user", content: "hello" }], "agent", AbortSignal.timeout(3000), () => {}, approve);
  try {
    for (const choice of ["deny", "always", "tool"] as const) {
      await expect(run(async tool => {
        expect(tool.name).toBe("model_consent"); expect(tool.approvalOnceOnly).toBe(true);
        expect(tool.description).toContain(baseUrl); expect(tool.description).not.toContain("sample-value");
        return choice;
      })).rejects.toThrow("未授权");
    }
    expect(fetcher).not.toHaveBeenCalled();
    await run(async () => "once");
    expect(fetcher).toHaveBeenCalledWith(`${baseUrl}/chat/completions`, expect.objectContaining({ redirect: "error" }));
    expect(canContactModel(config, config.model)).toBe(true);
    expect(canContactModel({ ...config, workspace: home }, config.model)).toBe(false);
    expect(canContactModel(config, { ...config.model, baseUrl: `${baseUrl}/new` })).toBe(false);
    expect(canContactModel(config, { ...config.model, provider: "other" })).toBe(false);
  } finally { runner.close(); }
});

it("accepts an exact unattended URL, not a prefix, and permits only uncredentialed loopback by default", () => {
  const config = settings();
  const local = { ...config.model, baseUrl: "http://127.0.0.1:8080/v1" };
  expect(canContactModel(config, local)).toBe(true);
  expect(canContactModel(config, { ...local, apiKey: "sample-value" })).toBe(false);
  expect(canContactModel(config, { ...local, headers: { authorization: "sample" } })).toBe(false);
  for (const url of ["http://cloud.example/v1", "https://name:pass@cloud.example", `${baseUrl}?key=value`, `${baseUrl}#fragment`]) {
    expect(() => providerAddress(url)).toThrow();
  }
  vi.stubEnv("LUBAN_TRUST_MODEL_URL", baseUrl);
  expect(canContactModel(config, config.model)).toBe(true);
  expect(canContactModel(config, { ...config.model, baseUrl: `${baseUrl}/other` })).toBe(false);
});

it("blocks sensitive files, outside globs and mentions; redacts included file text", async () => {
  const tools = createTools(settings()); const signal = AbortSignal.timeout(5000);
  await writeFile(join(workspace, ".env.local"), "not-for-export");
  await writeFile(join(workspace, "note.txt"), "api_key = secret-example");
  for (const path of [".env.local", "id_ed25519", "private.pem", "provider-auth.json", ".luban/config.json", "docs/luban-export-private.md"]) {
    await expect(tools.get("read_file")!.execute({ path }, signal)).rejects.toThrow("sensitive");
    await expect(tools.get("write_file")!.execute({ path, content: "changed" }, signal)).rejects.toThrow("sensitive");
  }
  await expect(tools.get("glob_files")!.execute({ pattern: "../**/*" }, signal)).rejects.toThrow("escapes");
  expect(await tools.get("grep_files")!.execute({ pattern: "not-for-export" }, signal)).not.toContain("not-for-export");
  const included = await expandAtMentions(workspace, "@.env.local @note.txt");
  expect(included.text).toContain("[REDACTED]"); expect(included.text).not.toMatch(/not-for-export|secret-example/);
  expect(await readFile(join(workspace, ".env.local"), "utf8")).toBe("not-for-export");
  expect(redactSecrets("Bearer fake-value\npassword: 'fake phrase'\n-----BEGIN PRIVATE KEY-----\nfake-key\n-----END PRIVATE KEY-----")).not.toContain("fake");
});

it.skipIf(process.platform === "win32")("checks real paths, dangling links and hardlinks before reads and creates", async () => {
  const file = join(workspace, ".env"); await writeFile(file, "private");
  await symlink(file, join(workspace, "alias")); await link(file, join(workspace, "linked"));
  await symlink(join(home, "missing"), join(workspace, "dangling"));
  await symlink(home, join(workspace, "outside"));
  const tools = createTools(settings()); const signal = AbortSignal.timeout(5000);
  for (const path of ["alias", "linked", "dangling", "outside/new/file"]) {
    await expect(tools.get("write_file")!.execute({ path, content: "changed" }, signal)).rejects.toThrow();
  }
  expect(await readFile(file, "utf8")).toBe("private");
});

it("denies a write by default, requires a fresh outside grant even with session trust, and sanitizes tool history", async () => {
  const config = settings(); config.sandbox.allowOutsideWorkspace = true;
  config.model.apiKey = "sample-value";
  await writeFile(join(root, "notes.txt"), "sample-value");
  const calls = [["write_file", { path: "changed", content: "value" }], ["read_file", { path: "../notes.txt" }], ["read_file", { path: "../notes.txt" }]] as const;
  let index = 0;
  const runner = new AgentRunner(config, { async complete() {
    const call = calls[index++];
    return { content: call ? "" : "done", reasoning: "", usage: { input: 1, output: 1 }, toolCalls: call ? [{
      id: `call-${index}`, type: "function" as const, function: { name: call[0], arguments: JSON.stringify(call[1]) },
    }] : [] };
  } });
  const messages: ChatMessage[] = [{ role: "user", content: "test" }];
  const approvals: string[] = [];
  try {
    await runner.run(messages, "agent", AbortSignal.timeout(5000), () => {}, async tool => {
      approvals.push(tool.name);
      if (tool.name === "write_file") { runner.allowAllForSession(); return "deny"; }
      expect(tool.approvalOnceOnly).toBe(true); expect(tool.description).toContain("notes.txt");
      return approvals.length === 2 ? "once" : "always";
    });
    expect(approvals).toEqual(["write_file", "read_file", "read_file"]);
    await expect(readFile(join(workspace, "changed"))).rejects.toMatchObject({ code: "ENOENT" });
    const results = messages.filter(message => message.role === "tool").map(message => message.content);
    expect(results[0]).toContain("permission denied"); expect(results[1]).toContain("[REDACTED]");
    expect(results[2]).toContain("one-time approval"); expect(JSON.stringify(results)).not.toContain("sample-value");
  } finally { runner.close(); }
});
