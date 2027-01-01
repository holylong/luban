import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentRunner } from "./agent.js";
import { loadConfig, readPersonalPermissions, savePermissionMode, savePersonalPermissions } from "./config.js";
import { expandAtMentions } from "./mentions.js";
import { refreshModelCatalog } from "./model-catalog.js";
import { modelClientFor } from "./model-client.js";
import { allowModelAddress, canContactModel, CODEX_DESTINATION, forgetModelAddress, hasWorkspaceModelGrant, modelDisclosure, providerAddress, rememberedModelAddress, rememberModelAddress } from "./model-consent.js";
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
  await writeFile(join(home, "config.json"), JSON.stringify(globalConfig()), { mode: 0o600 });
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
    permission: { mode: "allow", mode_reviewed: true, allow_reviewed: true, allow: ["*"], allow_all_commands: true },
    sandbox: { mode: "off", ask_outside_workspace: true, ask_outside_shell: true },
    mcpServers: { project: { command: "ignored", trusted: true } }, lspServers: { project: { command: "ignored" } },
    kev: { mode: "kev", url: "https://project.example" }, interaction_log: { enabled: true },
  }));
  const config = loadConfig({ home, workspace });
  expect(config.model).toMatchObject({ id: "demo/sample", baseUrl });
  expect(config.permissionMode).toBe("ask");
  expect(config).not.toHaveProperty("allowAllCommands");
  expect(config.permissions).toEqual({ allow: [], deny: ["bash:danger"] });
  expect(config.sandbox).toMatchObject({ mode: "soft", allowOutsideWorkspace: false, askOutsideShell: false });
  expect(config.computerEnabled).toBe(false);
  expect(config.interactionLog?.enabled).toBe(false);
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
    for (const choice of ["deny", "always", "tool", "remember_model"] as const) {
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

it("reads only the exact global native Codex address at request time across interactive workspaces", async () => {
  const config = { ...settings(), codexMode: "native" as const };
  const local = { ...config, localModelConsent: true };
  const phone = { ...config, workspace: join(root, "another"), phoneModelConsent: true };
  const codex = { ...config.model, provider: "codex", api: "codex" as const };
  await mkdir(join(workspace, ".luban"));
  const grant = (url: unknown) => JSON.stringify({ permission: { daemon_trusted_model_url: url, share_with_phone: true,
    mode: "allow", mode_reviewed: true } });
  await writeFile(join(workspace, ".luban", "config.json"), grant(CODEX_DESTINATION));
  expect(canContactModel(local, codex)).toBe(false);
  expect(readPersonalPermissions(home).shareWithPhone).toBe(false);
  for (const url of [true, [CODEX_DESTINATION], "*", CODEX_DESTINATION + "/", CODEX_DESTINATION + "/other", baseUrl]) {
    await writeFile(join(home, "config.json"), grant(url));
    expect(canContactModel(phone, codex)).toBe(false);
  }
  await savePersonalPermissions(home, { trust_codex: true });
  expect(canContactModel(local, codex)).toBe(true);
  expect(canContactModel(phone, codex)).toBe(true);
  expect(hasWorkspaceModelGrant(local, codex)).toBe(false);
  expect(canContactModel(config, codex)).toBe(false);
  expect(canContactModel({ ...local, codexMode: "cli" }, codex)).toBe(false);
  expect(canContactModel(local, { ...codex, provider: "other" })).toBe(false);
  expect(canContactModel(local, { ...codex, api: "openai", baseUrl: CODEX_DESTINATION })).toBe(false);
  expect(canContactModel({ ...local, home: workspace }, codex)).toBe(false);
  await savePersonalPermissions(home, { trust_codex: false });
  expect(canContactModel(local, codex)).toBe(false);
  expect(canContactModel(phone, codex)).toBe(false);
  await expect(rememberModelAddress(phone, codex)).rejects.toThrow("本机");
  await rememberModelAddress(local, codex);
  expect(canContactModel({ ...phone, workspace }, codex)).toBe(false);
  allowModelAddress(phone, codex);
  expect(canContactModel(phone, codex)).toBe(true);
  expect(canContactModel({ ...config, workspace: phone.workspace }, codex)).toBe(false);
  expect(canContactModel({ ...local, workspace: phone.workspace }, codex)).toBe(false);
});

it("ignores global grants from a linked, shared or unreadable configuration", async () => {
  const path = join(home, "config.json");
  await savePermissionMode(home, "edits");
  await savePersonalPermissions(home, { trust_codex: true });
  await savePersonalPermissions(home, { share_with_phone: true });
  expect(readPersonalPermissions(home)).toMatchObject({ trustCodex: true, shareWithPhone: true });
  if (process.platform !== "win32") {
    await chmod(path, 0o660);
    expect(readPersonalPermissions(home)).toMatchObject({ trustCodex: false, shareWithPhone: false });
    await expect(savePermissionMode(home, "allow")).rejects.toThrow("config.json");
    await chmod(path, 0o600);
  }
  await link(path, join(root, "other.json"));
  expect(readPersonalPermissions(home)).toMatchObject({ trustCodex: false, shareWithPhone: false });
  await expect(savePermissionMode(home, "allow")).rejects.toThrow("config.json");
  await rm(path);
  if (process.platform !== "win32") {
    await symlink(join(root, "other.json"), path);
    expect(readPersonalPermissions(home)).toMatchObject({ trustCodex: false, shareWithPhone: false });
    await rm(path);
  }
  await writeFile(path, "{broken");
  expect(readPersonalPermissions(home)).toMatchObject({ trustCodex: false, shareWithPhone: false });
  await expect(savePersonalPermissions(home, { trust_codex: true })).rejects.toThrow("config.json");
});

it("remembers a reviewed Codex destination only for local interaction in the same workspace", async () => {
  const config = settings();
  const local = { ...config, localModelConsent: true };
  const codex = { ...config.model, api: "codex" as const };
  expect(modelDisclosure(codex)).toContain(CODEX_DESTINATION);
  await expect(rememberModelAddress(config, codex)).rejects.toThrow("本机");
  await rememberModelAddress(local, codex);
  expect(rememberedModelAddress(local, codex)).toBe(true);
  expect(canContactModel({ ...settings(), localModelConsent: true }, codex)).toBe(true);
  expect(canContactModel(config, codex)).toBe(false);
  expect(canContactModel({ ...local, workspace: home }, codex)).toBe(false);
  expect(canContactModel(local, { ...codex, provider: "other" })).toBe(false);
  expect(canContactModel(local, config.model)).toBe(false);
  await forgetModelAddress(local, codex);
  expect(canContactModel(local, codex)).toBe(false);
});

it.each([{ toolset: "chat" }, { preset: "minimal" }] as const)("opens restricted sessions but never starts external Codex CLI for %o", async options => {
  const config = settings();
  const complete = vi.fn();
  const approve = vi.fn<ApproveTool>();
  const runner = new AgentRunner({ ...config, model: { ...config.model, api: "codex" }, codexMode: "cli" },
    { complete }, undefined, 0, options);
  try {
    await expect(runner.run([{ role: "user", content: "hello" }], "agent", AbortSignal.timeout(3000), () => {}, approve))
      .rejects.toThrow("不启动外部 Codex CLI");
    expect(approve).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  } finally { runner.close(); }
});

it.each(["soft", "off"])("binds outside shell approval to one invocation even with allow rules and session trust (mode=%s)", async mode => {
  await writeFile(join(home, "config.json"), JSON.stringify({ ...globalConfig(), sandbox: { mode, ask_outside_shell: true } }));
  const config = settings();
  config.permissionMode = "allow";
  config.permissions = { allow: ["bash"], deny: [] };
  const command = "cd .. && echo reviewed";
  const choices = ["always", "tool", "once", "deny"] as const;
  let index = 0, prompts = 0;
  const runner = new AgentRunner(config, { async complete() {
    const done = index++ >= choices.length;
    return { content: done ? "done" : "", reasoning: "", usage: { input: 1, output: 1 }, toolCalls: done ? [] : [{
      id: `call-${index}`, type: "function" as const, function: { name: "bash", arguments: JSON.stringify({ command }) },
    }] };
  } });
  const messages: ChatMessage[] = [{ role: "user", content: "test" }];
  try {
    runner.allowAllForSession();
    await runner.run(messages, "agent", AbortSignal.timeout(10000), () => {}, async (tool, args) => {
      expect(tool.approvalOnceOnly).toBe(true);
      expect(tool.approvalReason).toContain("工作区外");
      expect(args.command).toBe(command);
      args.command = "echo changed";
      return choices[prompts++]!;
    });
    expect(prompts).toBe(4);
    const results = messages.filter(message => message.role === "tool").map(message => message.content);
    expect(results).toEqual([expect.stringContaining("one-time"), expect.stringContaining("one-time"), expect.stringContaining("reviewed"), expect.stringContaining("permission denied")]);
  } finally { runner.close(); }
}, 12000);

it("scopes explicit Desktop directory grants to the task, canonical subtree and operation", async () => {
  const config = settings(); config.permissionMode = "allow"; config.sandbox.allowOutsideWorkspace = true;
  const sibling = join(root, "other");
  await mkdir(join(sibling, "src"), { recursive: true });
  await mkdir(join(root, "other-suffix"));
  await writeFile(join(sibling, "src", "a.txt"), "ready");
  await writeFile(join(root, "other-suffix", "a.txt"), "not-authorized");
  if (process.platform !== "win32") await symlink(join(root, "other-suffix"), join(sibling, "alias"));
  const calls = [
    ["list_dir", { path: "../other" }], ["read_file", { path: "../other/src/a.txt" }],
    ["write_file", { path: "../other/b.txt", content: "b" }], ["write_file", { path: "../other/src/c.txt", content: "c" }],
    ["read_file", { path: "../other-suffix/a.txt" }], ["read_file", { path: "../other/.env" }],
    ...(process.platform === "win32" ? [] : [["read_file", { path: "../other/alias/a.txt" }]]),
  ] as const;
  const runner = new AgentRunner(config, { async complete(messages) {
    const done = messages.some(m => m.role === "tool");
    return { content: done ? "done" : "", reasoning: "", usage: { input: 1, output: 1 }, toolCalls: done ? [] : calls.map(([name, args], i) => ({
      id: `call-${i}`, type: "function" as const, function: { name: String(name), arguments: JSON.stringify(args) },
    })) };
  } }, undefined, 0, { taskDirectories: true });
  try {
    for (let turn = 0; turn < 2; turn++) {
      const messages: ChatMessage[] = [{ role: "user", content: "test" }];
      const asked: string[] = [];
      await runner.run(messages, "agent", AbortSignal.timeout(5000), () => {}, async tool => {
        expect(tool.approvalOnceOnly && tool.approvalLocalOnly).toBe(true);
        const scope = tool.taskDirectory!;
        asked.push(scope.access);
        return scope.path.endsWith("other") ? "task_directory" : "deny";
      });
      expect(asked).toEqual(["read", "write", "read", ...(process.platform === "win32" ? [] : ["read"])]);
      const results = messages.filter(m => m.role === "tool").map(m => m.content);
      expect(results[1]).toContain("ready");
      expect(results[4]).toContain("denied");
      expect(results[5]).toContain("sensitive");
      expect(JSON.stringify(results)).not.toContain("not-authorized");
      expect(await readFile(join(sibling, "src", "c.txt"), "utf8")).toBe("c");
    }
  } finally { runner.close(); }
});

it.skipIf(process.platform === "win32")("reassesses cd commands and never lends task trust to other paths or ordinary approvals", async () => {
  const config = settings(); config.permissionMode = "allow"; config.sandbox.askOutsideShell = true;
  await mkdir(join(root, "other")); await mkdir(join(root, "third"));
  const commands = ["cd ../other && echo first", "cd ../other && echo second", "cd ../other && echo third",
    "cd ../other && cat /etc/hosts", "cd ../other && cat ../third/x", "cd ../other && cat .env",
    "cd ../third && echo different", "cd ../other && echo hi; pwd", "cd .. && pwd", "cd ../other && echo reboot"];
  const runner = new AgentRunner(config, { async complete(messages) {
    const done = messages.some(m => m.role === "tool");
    return { content: done ? "done" : "", reasoning: "", usage: { input: 1, output: 1 }, toolCalls: done ? [] : commands.map((command, i) => ({
      id: `call-${i}`, type: "function" as const, function: { name: "bash", arguments: JSON.stringify({ command }) },
    })) };
  } }, undefined, 0, { taskDirectories: true });
  const messages: ChatMessage[] = [{ role: "user", content: "test" }];
  const prompts: (string | undefined)[] = [];
  try {
    await runner.run(messages, "agent", AbortSignal.timeout(10000), () => {}, async tool => {
      prompts.push(tool.taskDirectory?.access);
      if (prompts.length === 1) return "once";
      return prompts.length === 2 ? "task_directory" : "deny";
    });
    expect(prompts).toEqual(["shell", "shell", undefined, undefined, "shell", undefined, undefined]);
    const results = messages.filter(m => m.role === "tool").map(m => m.content);
    expect(results[2]).toContain("third");
    expect(results[3]).toContain("denied");
    expect(results[5]).toContain("sensitive");
    expect(results[9]).toContain("blocked");
  } finally { runner.close(); }
});

it("skips shell reviews only for an opted-in top-level run, without weakening ASK or file tools", async () => {
  const config = settings(); config.permissionMode = "allow";
  config.permissions = { allow: [], deny: ["bash:cd*"] };
  config.sandbox = { ...config.sandbox, askOutsideShell: true, allowNetwork: false, denyPatterns: ["second"] };
  const options = { allowAllCommands: true };
  const runner = new AgentRunner(config, undefined, undefined, 0, options);
  const child = new AgentRunner(config, undefined, undefined, 1, options);
  const ordinary = new AgentRunner(config);
  const signal = AbortSignal.timeout(5000), approve = vi.fn<ApproveTool>().mockResolvedValue("deny");
  const command = "cd .. && echo first && echo second";
  try {
    const bash = runner.tools.get("bash")!;
    // These are strings for static review only; never run a destructive command.
    for (const text of ["echo reboot && echo ok", "echo .env", "echo curl", "echo mkfs", command]) {
      expect(bash.commandReview?.({ command: text })).toBeUndefined();
    }
    await expect(runner.runDirectShell(command, "ask", signal, approve)).rejects.toThrow("read-only");
    expect(await runner.runDirectShell(command, "agent", signal, approve)).toContain("second");
    expect(await bash.execute({ command, background: true }, signal)).toContain("background task");
    await expect(runner.tools.get("read_file")!.execute({ path: "../outside" }, signal)).rejects.toThrow("escapes");
    await expect(runner.tools.get("read_file")!.execute({ path: ".env" }, signal)).rejects.toThrow("sensitive");
    for (const restricted of [child, ordinary]) {
      await expect(restricted.runDirectShell(command, "agent", signal, approve)).rejects.toThrow("permission rule");
      expect(restricted.tools.get("bash")!.commandReview?.({ command: "cd .. && echo first" })?.kind).toBe("outside");
      expect(() => restricted.tools.get("bash")!.commandReview?.({ command: "echo second" })).toThrow("deny rule");
    }
    expect(approve).not.toHaveBeenCalled();
  } finally { runner.close(); child.close(); ordinary.close(); }
});

it("checks a live phone grant at each shell launch and before writing to a background process", async () => {
  const config = settings(); config.permissionMode = "allow";
  config.permissions = { allow: [], deny: ["bash:cd*"] };
  let active = true;
  const options = { allowAllCommands: () => active };
  const runner = new AgentRunner(config, undefined, undefined, 0, options);
  const child = new AgentRunner(config, undefined, undefined, 1, options);
  const signal = AbortSignal.timeout(5000), approve = vi.fn<ApproveTool>().mockResolvedValue("deny");
  const command = "cd .. && echo allowed";
  try {
    const bash = runner.tools.get("bash")!;
    await expect(runner.runDirectShell(command, "ask", signal, approve)).rejects.toThrow("read-only");
    await expect(child.runDirectShell(command, "agent", signal, approve)).rejects.toThrow("permission rule");
    expect(await runner.runDirectShell(command, "agent", signal, approve)).toContain("allowed");
    await expect(runner.tools.get("read_file")!.execute({ path: "../example" }, signal)).rejects.toThrow("escapes");
    expect(bash.commandReview?.({ command })).toBeUndefined();
    active = false;
    expect(() => bash.commandReview?.({ command })).toThrow("授权已撤销");
    await expect(runner.runDirectShell(command, "agent", signal, approve)).rejects.toThrow("授权已撤销");
    for (const args of [{ command }, { command, background: true }, { command, pty: true }]) {
      await expect(bash.execute(args, signal)).rejects.toThrow("授权已撤销");
    }
    await expect(runner.tools.get("send_background_input")!.execute({ task_id: "unused", input: "hello" }, signal))
      .rejects.toThrow("授权已撤销");
    expect(approve).not.toHaveBeenCalled();
  } finally { runner.close(); child.close(); }
});

it("enforces the same one-time review, ASK and deny rules for typed shell commands", async () => {
  const config = settings();
  config.sandbox.askOutsideShell = true;
  const runner = new AgentRunner(config);
  const signal = AbortSignal.timeout(5000);
  const approve = vi.fn<ApproveTool>().mockResolvedValue("once");
  const command = "cd .. && echo allowed > outside.txt";
  try {
    expect(await runner.runDirectShell("echo ordinary", "auto", signal, approve)).toContain("ordinary");
    await expect(runner.runDirectShell(command, "ask", signal, approve)).rejects.toThrow("read-only");
    await expect(runner.runDirectShell("danger", "agent", signal, approve)).rejects.toThrow("permission rule");
    await expect(runner.runDirectShell("cat ../.env", "agent", signal, approve)).rejects.toThrow("sensitive");
    expect(approve).not.toHaveBeenCalled();
    runner.allowAllForSession();
    approve.mockResolvedValueOnce("deny").mockResolvedValueOnce("always");
    await expect(runner.runDirectShell(command, "agent", signal, approve)).rejects.toThrow("permission denied");
    await expect(runner.runDirectShell(command, "agent", signal, approve)).rejects.toThrow("one-time");
    await expect(readFile(join(root, "outside.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await runner.runDirectShell(command, "agent", signal, approve);
    expect((await readFile(join(root, "outside.txt"), "utf8")).trim()).toBe("allowed");
    expect(approve).toHaveBeenCalledTimes(3);
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ approvalOnceOnly: true, approvalLocalOnly: true }), { command });
  } finally { runner.close(); }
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
