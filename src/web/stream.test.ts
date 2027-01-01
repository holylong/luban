import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { generateToken } from "./auth.js";
import { daemonPaths } from "./daemon.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentRunner } from "../core/agent.js";
import { defaultSandboxSettings } from "../core/sandbox.js";
import { canContactModel } from "../core/model-consent.js";
import { liveSessions } from "../core/live-session.js";
import { SessionStore } from "../core/session-store.js";
import { MeshRuntime } from "../core/mesh/runtime.js";
import { configureRemoteJobs } from "../core/mesh/agent-runner.js";
import type { LubanConfig, ToolDefinition } from "../core/types.js";
import { ApprovalBroker } from "./approval.js";
import { QuestionBroker } from "./question.js";
import { answerSharedQuestion, sharedQuestions } from "./question-bridge.js";
import { LubanWebServer } from "./server.js";

function testConfig(root: string): LubanConfig {
  const workspace = join(root, "workspace");
  const model = { id: "test/model", provider: "test", model: "model", name: "Test Model", baseUrl: "http://127.0.0.1", apiKey: "" };
  return {
    home: join(root, "home"), workspace, project: "web-project", model, models: [model],
    maxTokens: 1000, temperature: 0, timeoutMs: 5_000, maxSteps: 5,
    backendUrl: "", permissionMode: "allow",
    mesh: {
      enabled: false, nodeName: "web-node", host: "127.0.0.1", port: 0, udpPort: 0,
      capabilities: ["agent", "nodejs"], contacts: [], token: "", syncMode: "chunk",
      chunkSize: 1024, syncIgnore: [".luban", ".git", "node_modules"], conflictPolicy: "auto",
      jobsDir: join(root, "home", "jobs"), workspacesDir: join(root, "home", "workspaces"),
      projects: {}, maxWorkers: 1, jobTimeoutSeconds: 30, queueTimeoutSeconds: 30,
    },
  };
}

async function jsonRequest(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const response = await fetch(url, init);
  return { status: response.status, body: await response.json() };
}

async function waitForJob(base: string, id: string, status: string, headers?: HeadersInit): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const reply = await jsonRequest(`${base}api/jobs/${id}`, { headers });
    if (reply.body.status === status) return reply.body;
    await new Promise((resolveWait) => setTimeout(resolveWait, 15));
  }
  throw new Error(`job ${id} did not reach ${status}`);
}

const fakeTool: ToolDefinition = { name: "bash", description: "run a shell command", risk: "shell", parameters: {}, async execute() { return "ok"; } };

describe("desktop permissions", () => {
  it.each([[true, "off"], [true, "soft"], [false, "off"], [false, "soft"]] as const)("only lets a local Desktop enable outside commands for subsequent interactive jobs (desktop=%s mode=%s)", async (desktop, mode) => {
    const root = await mkdtemp(join(tmpdir(), "luban-permission-api-"));
    const config = testConfig(root);
    config.sandbox = { ...defaultSandboxSettings(), mode };
    await mkdir(config.workspace); await mkdir(config.home);
    await writeFile(join(config.home, "config.json"), JSON.stringify({ sandbox: { mode, allow_outside_workspace: true } }));
    const mesh = new MeshRuntime(config);
    const headers = { "content-type": "application/json", "x-luban-token": "test-private-window" };
    const web = new LubanWebServer(config, mesh, { desktop, token: "test-private-window", approvals: new ApprovalBroker() });
    const asked: string[] = [];
    const observed: string[] = [];
    configureRemoteJobs(mesh, config, (settings, options) => new AgentRunner(settings, { async complete(messages) {
      const result = messages.find(m => m.role === "tool");
      if (result) observed.push(String(result.content));
      return { content: result ? "done" : "", reasoning: "", usage: { input: 1, output: 1 }, toolCalls: result ? [] : [{
        id: "external", type: "function" as const, function: { name: "bash", arguments: JSON.stringify({ command: "cd .. && echo checked && echo done" }) },
      }] };
    } }, undefined, 0, options), {
      isInteractive: id => web.isInteractiveJob(id), isDesktopJob: (id, path) => web.isDesktopJob(id, path),
      personalPermissions: (id, path) => web.personalPermissions(id, path),
      approve: async tool => { if (tool.approvalOnceOnly) asked.push(tool.name); return "once"; },
    });
    try {
      await mesh.start();
      const base = await web.start();
      const put = (payload: object) => jsonRequest(`${base}api/permissions`, { method: "POST", headers, body: JSON.stringify(payload) });
      const node = async () => (await jsonRequest(`${base}api/node`, { headers })).body;
      const run = async (interaction = "on", mode = "agent") => {
        asked.length = observed.length = 0;
        const reply = await jsonRequest(`${base}api/jobs`, { method: "POST", headers, body: JSON.stringify({ mode, interaction, instruction: "check" }) });
        await waitForJob(base, reply.body.job_id, "done", headers);
      };
      if (desktop) expect((await node()).desktop_permissions).toMatchObject({ legacy_outside: true, outside: "off", shell_review: true, sandbox_off: mode === "off" });
      else expect((await node()).desktop_permissions).toBeUndefined();
      const trust = await jsonRequest(`${base}api/approvals`, { method: "POST", headers,
        body: JSON.stringify({ id: "missing", decision: "task_directory" }) });
      expect(trust.status).toBe(desktop ? 404 : 403);
      expect((await put({ outside: "all" })).status).toBe(desktop ? 400 : 403);
      expect((await put({ allow_all_commands: "true" })).status).toBe(desktop ? 400 : 403);
      expect((await put({ allow_all_commands: true })).status).toBe(desktop ? 409 : 403);
      expect((await put({ outside: "both" })).status).toBe(desktop ? 200 : 403);
      await run();
      expect(asked).toEqual(desktop ? ["bash"] : []);
      expect(observed[0]).toContain(desktop ? "checked" : "blocked by sandbox");
      if (!desktop) return;
      expect((await node()).desktop_permissions).toMatchObject({ legacy_outside: false, outside: "both", sandbox_off: false });
      expect((await put({ mode: "allow" })).status).toBe(200);
      await run("on", "personal"); expect(asked).toEqual(["bash"]);
      expect((await put({ allow_all_commands: true })).status).toBe(200);
      expect((await node()).desktop_permissions).toMatchObject({ allow_all_commands: true, outside: "both" });
      await run("on", "personal"); expect(asked).toEqual([]); expect(observed[0]).toContain("checked");
      await run(); expect(asked).toEqual(["bash"]);
      await run("off", "personal"); expect(asked).toEqual([]); expect(observed[0]).toContain("blocked by sandbox");
      expect((await put({ allow_all_commands: false })).status).toBe(200);
      await run("on", "personal"); expect(asked).toEqual(["bash"]);
      await run("off"); expect(asked).toEqual([]); expect(observed[0]).toContain("blocked by sandbox");
      expect((await put({ outside: "files" })).status).toBe(200);
      await run(); expect(asked).toEqual([]); expect(observed[0]).toContain("blocked by sandbox");
      expect((await put({ mode: "edits" })).status).toBe(200);
      expect((await node()).desktop_permissions).toMatchObject({ mode: "edits", outside: "files" });
    } finally {
      await web.stop(); await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 20000);

  it.each([true, false])("reads reviewed personal grants only for a private interactive window (desktop=%s)", async desktop => {
    const root = await mkdtemp(join(tmpdir(), "luban-local-permission-"));
    const config = testConfig(root); // Startup allow (e.g. --yes) is not a saved grant.
    await mkdir(config.workspace, { recursive: true });
    await mkdir(config.home, { recursive: true });
    const policy = (permission: object) => writeFile(join(config.home, "config.json"), JSON.stringify({ permission }));
    await policy({ mode: "allow", allow: ["*"] });
    const mesh = new MeshRuntime(config);
    const headers = { "content-type": "application/json", "x-luban-token": "local-test" };
    const web = new LubanWebServer(config, mesh, { desktop, token: headers["x-luban-token"], approvals: new ApprovalBroker() });
    const executed: string[] = [], asked: string[] = [];
    const tools = ["edit_probe", "shell_probe", "once_probe", "deny_probe"];
    let directoryOffers = 0;
    let commandGrants = 0;
    configureRemoteJobs(mesh, config, (settings, options) => {
      if (options?.taskDirectories) directoryOffers++;
      if (options?.allowAllCommands) commandGrants++;
      const runner = new AgentRunner(settings, { async complete(messages) {
        const finished = messages.some(m => m.role === "tool");
        return { content: finished ? "done" : "", reasoning: "", usage: { input: 1, output: 1 },
          toolCalls: finished ? [] : tools.map(name => ({ id: name, type: "function" as const, function: { name, arguments: "{}" } })) };
      } });
      for (const name of tools) runner.tools.set(name, { name, description: name, parameters: {},
        risk: name === "shell_probe" ? "execute" : "write", approvalOnceOnly: name === "once_probe",
        async execute() { executed.push(name); return "ok"; } });
      return runner;
    }, {
      isInteractive: id => web.isInteractiveJob(id), isDesktopJob: (id, path) => web.isDesktopJob(id, path),
      personalPermissions: (id, path) => web.personalPermissions(id, path),
      approve: async tool => { asked.push(tool.name); return "deny"; },
    });
    try {
      await mesh.start();
      const base = await web.start();
      const node = async () => (await jsonRequest(`${base}api/node`, { headers })).body;
      const run = async (mode: string, interaction = "on") => {
        executed.length = asked.length = 0;
        const reply = await jsonRequest(`${base}api/jobs`, { method: "POST", headers,
          body: JSON.stringify({ mode, interaction, instruction: "check" }) });
        expect(reply.status).toBe(200);
        await waitForJob(base, reply.body.job_id, "done", headers);
        expect(web.personalPermissions(reply.body.job_id, join(root, "other"))).toBeUndefined();
      };
      expect((await node()).personal_permission).toBeUndefined();
      await run("personal");
      expect(executed).toEqual([]);
      await policy({ mode: "edits", mode_reviewed: true, allow: ["shell_probe"], deny: ["deny_probe"] });
      expect((await node()).personal_permission).toBe(desktop ? "edits" : undefined);
      await run("personal");
      expect(executed).toEqual(desktop ? ["edit_probe"] : []);
      expect(asked).toContain("shell_probe");
      await policy({ mode: "edits", mode_reviewed: true, allow: ["shell_probe"], allow_reviewed: true, deny: ["deny_probe"] });
      await run("personal");
      expect(executed).toEqual(desktop ? ["edit_probe", "shell_probe"] : []);
      await policy({ mode: "allow", mode_reviewed: true, allow_all_commands: true, deny: ["deny_probe"] });
      await run("personal");
      expect(executed).toEqual(desktop ? ["edit_probe", "shell_probe"] : []);
      expect(asked).toEqual(desktop ? ["once_probe"] : tools);
      await run("agent");
      expect(executed).toEqual([]);
      await run("personal", "off");
      expect(executed).toEqual([]);
      expect(asked).toEqual([]);
      await policy({ mode: "ask", mode_reviewed: true });
      await run("personal");
      expect(executed).toEqual([]);
      expect(directoryOffers).toBe(desktop ? 1 : 0);
      expect(commandGrants).toBe(desktop ? 1 : 0);
    } finally {
      await web.stop();
      await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 20_000);
});

describe("shared interactive permissions", () => {
  it("follows Desktop changes on the authenticated phone without exporting local grants", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-phone-policy-"));
    const config = testConfig(root);
    config.codexMode = "native";
    config.sandbox = defaultSandboxSettings();
    config.mesh.projects.second = join(root, "second");
    await mkdir(config.workspace); await mkdir(config.home);
    await writeFile(join(config.home, "config.json"), JSON.stringify({ permission: {
      allow_reviewed: true, allow: ["edit_probe"], deny: ["blocked_probe"],
    } }));
    const mesh = new MeshRuntime(config);
    const key = generateToken();
    const headers = { "content-type": "application/json", "x-luban-token": key };
    const phone = new LubanWebServer(config, mesh, { phone: true, token: key, approvals: new ApprovalBroker() });
    const desktop = new LubanWebServer(config, mesh, { desktop: true, token: key, approvals: new ApprovalBroker() });
    const codex = { ...config.model, api: "codex" as const, provider: "codex" };
    const runs: Array<{ mode: string; model: boolean; allow: string[]; deny: string[]; local: boolean }> = [];
    configureRemoteJobs(mesh, config, (settings, options) => ({
      async run() {
        runs.push({ mode: settings.permissionMode, model: canContactModel(settings, codex),
          allow: settings.permissions.allow, deny: settings.permissions.deny,
          local: Boolean(settings.localModelConsent || options?.allowAllCommands || options?.taskDirectories || settings.sandbox.askOutsideShell) });
        return { ok: true, text: "done" };
      },
      async suggestTitle() {}, close() {},
    }) as unknown as AgentRunner, {
      isInteractive: id => phone.isInteractiveJob(id), isPhoneJob: (id, path) => phone.isPhoneJob(id, path),
      personalPermissions: (id, path) => phone.personalPermissions(id, path), approve: async () => "deny",
    });
    try {
      await mesh.start();
      const pc = await desktop.start(), base = await phone.start();
      const auth = (url: string) => url.startsWith(base) ? { ...headers, "x-luban-token": phone.pairedPhoneToken! } : headers;
      const post = (url: string, body: object) => jsonRequest(url, { method: "POST", headers: auth(url), body: JSON.stringify(body) });
      const save = async (body: object, expected = 200) => expect((await post(`${pc}api/permissions`, body)).status).toBe(expected);
      const node = async (url: string) => (await jsonRequest(`${url}api/node`, { headers: auth(url) })).body;
      const run = async (overrides: object = {}) => {
        const reply = await post(`${base}api/jobs`, { mode: "personal", interaction: "on", instruction: "check", ...overrides });
        expect(reply.status).toBe(200);
        await waitForJob(base, reply.body.job_id, "done", headers);
        expect(phone.isPhoneJob(reply.body.job_id, root)).toBe(false);
        return { ...runs.at(-1), requested: reply.body.mode, id: reply.body.job_id };
      };
      expect((await jsonRequest(`${base}api/node`)).status).toBe(401);
      for (const body of [{ trust_codex: true }, { share_with_phone: true }]) {
        expect((await post(`${base}api/permissions`, body)).status).toBe(403);
      }
      await save({ share_with_phone: true }, 409);
      await save({ share_with_phone: 1 }, 400);
      await save({ trust_codex: "true" }, 400);
      await save({ trust_codex: true, mode: "allow" }, 400);
      await save({ mode: "allow" });
      await save({ allow_all_commands: true });
      await save({ outside: "both" });
      expect(await run({ share_with_phone: true, phoneModelConsent: true })).toMatchObject({ requested: "agent", mode: "ask", model: false });
      await save({ trust_codex: true });
      expect(await run()).toMatchObject({ requested: "agent", mode: "ask", model: true });
      await save({ share_with_phone: true });
      expect((await node(pc)).desktop_permissions).toMatchObject({ mode_reviewed: true, share_with_phone: true, trust_codex: true });
      expect((await node(base)).personal_permission).toBe("allow");
      expect((await node(base)).desktop_permissions).toBeUndefined();
      expect(await run({ project_id: "second" })).toMatchObject({ requested: "personal", mode: "allow", model: true,
        allow: ["edit_probe"], deny: ["blocked_probe"] });
      for (const mode of ["agent", "read", "chat", "edits"]) {
        expect(await run({ mode })).toMatchObject({ requested: mode, mode: mode === "edits" ? "edits" : "ask", model: true, allow: [] });
      }
      for (const extra of [{ interaction: "off" }, { interaction: undefined }, { mode: "invalid" }, { project_id: "unknown" }]) {
        expect(await run(extra)).toMatchObject({ requested: "agent", mode: "ask", model: false });
      }
      const store = new SessionStore(config.home);
      for (const webMode of ["chat", "read", "personal"] as const) {
        const workspace = webMode === "personal" ? config.mesh.projects.second : config.workspace;
        const session = store.create(config.project, workspace, "agent", config.model.id, [{ role: "user", content: "earlier" }]);
        session.webMode = webMode;
        await store.save(session);
        expect(await run({ session_id: session.id })).toMatchObject({ requested: webMode === "personal" ? "agent" : webMode,
          mode: "ask", model: webMode !== "personal" });
      }
      await save({ trust_codex: false });
      await save({ mode: "edits" });
      const last = await run();
      expect(last).toMatchObject({ mode: "edits", model: false });
      await save({ share_with_phone: false });
      expect(phone.personalPermissions(last.id, config.workspace)).toBeUndefined();
      expect((await node(base)).personal_permission).toBeUndefined();
      expect(await run()).toMatchObject({ requested: "agent", mode: "ask", model: false });
      expect(runs.every(run => !run.local)).toBe(true);
    } finally {
      await desktop.stop(); await phone.stop(); await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 10 });
    }
  }, 20000);
});

describe("paired phone commands", () => {
  it.each(["127.0.0.1", "0.0.0.0"])("on %s only new paired submissions get the grant, even across a fast re-enable", async host => {
    const root = await mkdtemp(join(tmpdir(), "luban-phone-shell-"));
    const config = testConfig(root);
    config.sandbox = defaultSandboxSettings();
    config.mesh.projects.second = join(root, "second");
    await mkdir(config.home); await mkdir(config.workspace); await mkdir(config.mesh.projects.second);
    await writeFile(join(config.home, "config.json"), JSON.stringify({ permission: { deny: ["bash:cd*"] } }), { mode: 0o600 });
    const mesh = new MeshRuntime(config);
    const key = generateToken(), pcKey = generateToken();
    const approvals = new ApprovalBroker(), questions = new QuestionBroker();
    const phone = new LubanWebServer(config, mesh, { host, phone: true, token: key, approvals, questions });
    const desktop = new LubanWebServer(config, new MeshRuntime(config), { desktop: true, token: pcKey, approvals: new ApprovalBroker(), questions: new QuestionBroker() });
    const paired = phone.pairedPhoneToken!;
    const headers = (credential: string) => ({ "content-type": "application/json", "x-luban-token": credential });
    const post = (base: string, path: string, credential: string, data: object) => jsonRequest(`${base}api/${path}`, {
      method: "POST", headers: headers(credential), body: JSON.stringify(data),
    });
    const get = async (base: string, path: string, credential: string) => (await jsonRequest(`${base}api/${path}`, { headers: headers(credential) })).body;
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const grants: boolean[] = [];
    let firstRunner: AgentRunner | undefined;
    configureRemoteJobs(mesh, config, (settings, options) => {
      const runner = new AgentRunner(settings, undefined, undefined, 0, options);
      runner.suggestTitle = async () => undefined;
      runner.run = async () => {
        grants.push(Boolean(options?.allowAllCommands));
        if (grants.length === 1) { firstRunner = runner; await gate; }
        return { ok: true, text: "done" } as Awaited<ReturnType<AgentRunner["run"]>>;
      };
      return runner;
    }, {
      isInteractive: id => phone.isInteractiveJob(id), isPhoneJob: (id, path) => phone.isPhoneJob(id, path),
      personalPermissions: (id, path) => phone.personalPermissions(id, path), approve: async () => "deny",
    });
    try {
      await mesh.start();
      const base = await phone.start(), pc = await desktop.start();
      const save = async (patch: object, status = 200) => expect((await post(pc, "permissions", pcKey, patch)).status).toBe(status);
      const submit = async (extra: object = {}, credential = paired) => {
        const reply = await post(base, "jobs", credential, { mode: "personal", interaction: "on", instruction: "test", ...extra });
        expect(reply.status).toBe(200);
        return reply.body.job_id as string;
      };
      expect(paired).toBeTruthy(); expect(paired).not.toBe(key);
      expect(desktop.pairedPhoneToken).toBeUndefined();
      expect((await jsonRequest(`${base}api/node?token=${paired}`)).status).toBe(401);
      expect((await post(base, "permissions", paired, { phone_allow_all_commands: true })).status).toBe(403);
      await save({ phone_allow_all_commands: "true" }, 400);
      await save({ phone_allow_all_commands: true }, 409);
      await save({ mode: "allow" }); await save({ allow_all_commands: true });
      await save({ share_with_phone: true });
      expect((await get(base, "node", paired)).phone_allow_all_commands).toBe(false);
      await save({ phone_allow_all_commands: true });
      expect((await get(pc, "node", pcKey)).desktop_permissions).toMatchObject({ phone_allow_all_commands: true, share_with_phone: true });
      expect((await get(base, "node", key)).phone_allow_all_commands).toBeUndefined();
      expect((await get(base, "node", key)).personal_permission).toBeUndefined();
      expect((await get(base, "node", paired)).phone_allow_all_commands).toBe(true);
      const id = await submit({ project_id: "second" });
      await expect.poll(() => Boolean(firstRunner)).toBe(true);
      expect(grants).toEqual([true]);
      expect(phone.personalPermissions(id, config.workspace)).toBeUndefined();
      const command = "cd .. && echo permitted", signal = AbortSignal.timeout(10000);
      const run = () => firstRunner!.runDirectShell(command, "agent", signal, async () => "deny");
      expect(await run()).toContain("permitted");
      const question = questions.open(id, { question: "Which?", options: [{ label: "A" }, { label: "B" }] });
      const approval = approvals.open(id, fakeTool, {});
      // The owning computer can still answer. Another phone listener sharing
      // this home must not be able to export the prompt to its Web clients.
      await expect.poll(() => sharedQuestions(config.home, [], config.mesh.projects.second)).toMatchObject([{ id: question.id }]);
      expect(await sharedQuestions(config.home, [])).toEqual([]);
      expect(await answerSharedQuestion(config.home, question.id, "B")).toBe(false);
      expect(await get(base, `jobs/${id}`, key)).toMatchObject({ accepts_input: false, approvals: [], questions: [] });
      expect(await get(base, `jobs/${id}`, paired)).toMatchObject({ accepts_input: true, approvals: [{ id: approval.id }], questions: [{ id: question.id }] });
      const input = { job_id: id, text: "hello", paired: true };
      expect((await post(base, "input", key, input)).status).toBe(409);
      expect((await post(base, "input", paired, input)).status).toBe(200);
      for (const [path, data] of [["questions", { id: question.id, answer: "A" }], ["approvals", { id: approval.id, decision: "once" }]] as const) {
        expect(await get(base, path, key)).toEqual([]);
        expect((await post(base, path, key, data)).status).toBe(403);
        expect((await post(base, path, paired, data)).status).toBe(200);
      }
      expect(await question.answer).toBe("A"); expect(await approval.decision).toBe("once");
      const queued = await submit();
      await save({ phone_allow_all_commands: false });
      await expect(run()).rejects.toThrow("授权已撤销");
      const ordinary = await submit();
      await save({ phone_allow_all_commands: true });
      await expect(run()).rejects.toThrow("授权已撤销");
      const web = await submit({ paired: true, phone_allow_all_commands: true, allow_all_commands: true }, key);
      expect(phone.isPhoneJob(web, config.workspace)).toBe(false);
      expect(phone.jobMode(web)).toBe("agent");
      const checked = [queued, ordinary, web];
      for (const extra of [{ mode: "read" }, { mode: "chat" }, { mode: "agent" }, { mode: "edits" },
        { interaction: "off" }, { interaction: undefined }, { project_id: "unregistered" }]) {
        checked.push(await submit(extra));
      }
      const fresh = await submit();
      unblock();
      for (const job of [id, ...checked, fresh]) await waitForJob(base, job, "done", headers(paired));
      expect(grants).toEqual([true, ...checked.map(() => false), true]);
    } finally {
      unblock(); questions.cancelAll(); approvals.denyAll();
      await desktop.stop(); await phone.stop(); await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 10 });
    }
  }, 20000);
});

describe("phone prompts", () => {
  it.each(["shared", "private", "alias"])("answers an actual phone-submitted ask_user on the computer (%s)", async scenario => {
    const isolated = scenario !== "shared";
    const root = await mkdtemp(join(tmpdir(), "luban-phone-job-"));
    const config = testConfig(root);
    await mkdir(config.workspace);
    const other = join(root, "other", "workspace");
    await mkdir(other, { recursive: true });
    const token = generateToken();
    const headers = { "content-type": "application/json", "x-luban-token": token };
    const owner = new MeshRuntime(config);
    const questions = new QuestionBroker();
    const phone = new LubanWebServer(config, owner, { phone: true, token, questions, approvals: new ApprovalBroker() });
    const alias = scenario === "alias";
    const desktop = (workspace: string) => {
      const local = { ...config, workspace, project: alias ? "local-name" : config.project,
        mesh: { ...config.mesh, jobsDir: isolated ? join(root, "desktop") : config.mesh.jobsDir } };
      return new LubanWebServer(local, new MeshRuntime(local), { desktop: !alias, workspaceQuestions: alias, token, questions: new QuestionBroker(), approvals: new ApprovalBroker() });
    };
    const computer = desktop(config.workspace), wrong = desktop(other);
    const received: string[] = [];
    configureRemoteJobs(owner, config, settings => new AgentRunner(settings, { async complete(messages) {
      const result = messages.find(m => m.role === "tool");
      if (result) {
        received.push(String(result.content));
        return { content: "continued", toolCalls: [], usage: { input: 1, output: 1 } };
      }
      const args = { question: "选哪个？", options: [{ label: "A" }, { label: "B" }] };
      return { content: "", toolCalls: [{ id: "q1", type: "function" as const, function: { name: "ask_user", arguments: JSON.stringify(args) } }], usage: { input: 1, output: 1 } };
    } }), { isInteractive: id => phone.isInteractiveJob(id), approve: async () => "deny",
      askUser: (id, q, signal) => questions.request(id, q, signal) });
    try {
      await owner.start();
      const mobile = await phone.start(), pc = await computer.start(), unrelated = await wrong.start();
      const get = async (base: string, path: string) => (await jsonRequest(`${base}api/${path}`, { headers })).body;
      const post = (base: string, path: string, data: object) => jsonRequest(`${base}api/${path}`, { method: "POST", headers, body: JSON.stringify(data) });
      const { body: job } = await post(mobile, "jobs", { instruction: "ask first", interaction: "on" });
      expect(job.interactive).toBe(true);
      await expect.poll(() => get(pc, "questions"), { timeout: 5000 }).toHaveLength(1);
      const [q] = await get(pc, "questions");
      expect(q).toMatchObject({ job_id: job.job_id, question: "选哪个？", project_id: config.project });
      expect(q.session_id).toBeTruthy();
      const [original] = await get(mobile, `questions?job=${job.job_id}`);
      expect(original.workspace_project).toBeUndefined();
      expect(q).toEqual(alias ? { ...original, workspace_project: "local-name" } : original);
      expect(await get(unrelated, "questions")).toEqual([]);
      const response = { id: q.id, answer: "自定义回答" };
      expect((await post(unrelated, "questions", response)).status).toBe(404);
      expect((await jsonRequest(`${pc}api/questions`)).status).toBe(401);
      if (!isolated) expect((await get(pc, `jobs/${job.job_id}`)).questions).toEqual([q]);
      else expect(await get(pc, "jobs")).toEqual([]);
      if (alias) {
        expect(await get(pc, "sessions")).toEqual([]);
      } else {
        expect((await get(pc, `sessions/${q.session_id}?view=workbench`)).live.running).toBe(true);
        expect((await post(pc, "jobs", { instruction: "duplicate", session_id: q.session_id })).status).toBe(409);
      }
      expect((await post(pc, "questions", response)).status).toBe(200);
      expect((await post(mobile, "questions", { id: q.id, answer: "late" })).status).toBe(404);
      expect((await waitForJob(mobile, job.job_id, "done", headers)).result).toBe("continued");
      expect(received).toEqual([expect.stringContaining(response.answer)]);
      expect(await get(pc, "questions")).toEqual([]);
      expect(await get(mobile, "questions")).toEqual([]);
    } finally {
      questions.cancelAll();
      await wrong.stop(); await computer.stop(); await phone.stop(); await owner.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 10 });
    }
  }, 15000);

  it.each(["terminal", "desktop", "phone"])("routes a %s question to the owning process, not its approvals", async owner => {
    const root = await mkdtemp(join(tmpdir(), "luban-questions-"));
    const config = testConfig(root);
    await mkdir(config.workspace);
    const mesh = new MeshRuntime(config);
    const token = generateToken();
    const headers = { "content-type": "application/json", "x-luban-token": token };
    // A phone job in a TUI's private store has no local job or live-session
    // entry in the Desktop process. Only its saved session and RPC are shared.
    const computer = owner === "phone";
    const receiver = new LubanWebServer(config, mesh, { phone: !computer, desktop: computer, token,
      questions: new QuestionBroker(), approvals: new ApprovalBroker() });
    const ordinary = new LubanWebServer(config, mesh, { questions: new QuestionBroker() });
    const store = new SessionStore(config.home);
    const session = store.create(config.project, config.workspace, "agent", config.model.id, [{ role: "user", content: "choose" }]);
    await store.save(session);
    let child: ReturnType<typeof spawn> | undefined;
    try {
      await mesh.start();
      const base = await receiver.start();
      const web = await ordinary.start();
      const get = async (route: string) => (await jsonRequest(`${base}api/${route}`, { headers })).body;
      const job = owner === "desktop" ? await mesh.store.create({ source: "pc", target: "pc", instruction: "choose",
        status: "working", project_id: config.project, session_id: session.id }) : undefined;
      const page = `sessions/${session.id}?project=${config.project}&limit=10`;
      const cursor = (await get(page)).page.cursor;
      // Do not share the parent's liveSessions registry. A daemon must locate
      // questions by home, including CLI sessions without a job file.
      const script = `
        import { liveSessions } from "./src/core/live-session.ts";
        import { publishQuestions } from "./src/web/question-bridge.ts";
        import { QuestionBroker } from "./src/web/question.ts";
        import { ApprovalBroker } from "./src/web/approval.ts";
        const { home, session, jobId } = JSON.parse(process.env.QUESTION_FIXTURE);
        const owner = jobId ?? session.id;
        liveSessions.start(home, session, jobId);
        const questions = new QuestionBroker();
        const detach = publishQuestions(home, questions);
        new ApprovalBroker().open(owner, {name: "bash", risk: "execute"}, {command: "local"});
        const view = questions.open(owner, {question: "选哪个？", options: [{label:"A"}, {label:"B"}]});
        process.on("message", () => view.close());
        const answer = await view.answer.catch(() => "closed");
        detach();
        process.send(answer);
        process.disconnect();`;
      child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        env: { ...process.env, QUESTION_FIXTURE: JSON.stringify({ home: config.home, session, jobId: computer ? "phone-private" : job?.id }) },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      await expect.poll(() => get("questions"), { timeout: 8000 }).toHaveLength(1);
      const [q] = await get("questions");
      expect(q).toMatchObject({ question: "选哪个？", job_id: computer ? "phone-private" : job?.id ?? session.id,
        session_id: session.id, project_id: config.project });
      if (computer) {
        expect(await get("jobs")).toEqual([]);
        expect((await get(`sessions/${session.id}?view=workbench`)).live.running).toBe(true);
        const duplicate = await jsonRequest(`${base}api/jobs`, { method: "POST", headers,
          body: JSON.stringify({ instruction: "don't start another run", session_id: session.id }) });
        expect(duplicate.status).toBe(409);
      }
      expect((await jsonRequest(`${base}api/questions`)).status).toBe(401);
      expect((await jsonRequest(`${web}api/questions`)).body).toEqual([]);
      expect(await get("approvals")).toEqual([]);
      expect((await get("sessions?view=running")).running).toContainEqual({ id: session.id, project: config.project, shared: true });
      const detail = await get(`${page}&cursor=${cursor}`);
      expect(detail.messages).toEqual([]);
      expect(detail.live.running).toBe(true);
      if (job) {
        expect(detail.live.jobId).toBe(job.id);
        expect(await get(`jobs/${job.id}?mobile=1`)).toMatchObject({ questions: [q], approvals: [] });
      } else expect(detail.live).toMatchObject({ questions: [{ ...q, job_id: session.id }], approvals: [] });
      const post = (url: string) => jsonRequest(`${url}api/questions`, { method: "POST", headers, body: JSON.stringify({ id: q.id, answer: "选 B" }) });
      expect((await post(web)).status).toBe(404);
      const result = once(child, "message");
      if (job) child.send("local answer");
      else expect((await post(base)).status).toBe(200);
      expect((await result)[0]).toBe(job ? "closed" : "选 B");
      expect(await get("questions")).toEqual([]);
      expect((await post(base)).status).toBe(404);
      expect(await readdir(join(daemonPaths(config.home).dir, "questions"))).toEqual([]);
    } finally {
      child?.kill();
      await ordinary.stop(); await receiver.stop(); await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 10 });
    }
  }, 20000);

  it("includes same-process terminal prompts even when no transcript lines changed", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-terminal-prompt-"));
    const config = testConfig(root);
    await mkdir(config.workspace);
    const mesh = new MeshRuntime(config);
    const questions = new QuestionBroker(), approvals = new ApprovalBroker();
    const web = new LubanWebServer(config, mesh, { questions, approvals });
    const session = new SessionStore(config.home).create(config.project, config.workspace, "auto", config.model.id, []);
    try {
      await mesh.start();
      const base = await web.start();
      liveSessions.start(config.home, session);
      const page = `${base}api/sessions/${session.id}?limit=10`;
      const cursor = (await jsonRequest(page)).body.page.cursor;
      const pending = questions.open(session.id, { question: "Which?", options: [{ label: "A" }, { label: "B" }] });
      const prompt = approvals.open(session.id, fakeTool, {});
      const live = async () => (await jsonRequest(`${page}&cursor=${cursor}`)).body.live;
      expect(await live()).toMatchObject({ questions: [{ id: pending.id }], approvals: [{ id: prompt.id }] });
      questions.answer(pending.id, "A"); prompt.close();
      expect(await pending.answer).toBe("A");
      expect(await live()).toMatchObject({ questions: [], approvals: [] });
    } finally {
      liveSessions.remove(config.home, config.project, session.id);
      await web.stop(); await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 10 });
    }
  });
});

describe("unattended jobs", () => {
  it("refuses unattended writes without waiting for an approval even if the job requests edits", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-unattended-"));
    const config = testConfig(root);
    await mkdir(config.workspace, { recursive: true });
    let writes = 0;
    let prompts = 0;
    const mesh = new MeshRuntime(config);
    // The handler is installed for the runtime, as the daemon CLI does, but the
    // job was not registered by a browser. Approval must not be consulted for a
    // job nobody can answer, otherwise the worker stalls until the timeout.
    configureRemoteJobs(mesh, config, settings => {
      const runner = new AgentRunner(settings, { async complete(messages) {
        const hasToolResult = messages.some(message => message.role === "tool");
        if (hasToolResult) return { content: "finished", toolCalls: [], usage: { input: 1, output: 1 } };
        return { content: "", toolCalls: [{ id: "w1", type: "function" as const, function: { name: "write_probe", arguments: "{}" } }], usage: { input: 1, output: 1 } };
      } });
      runner.tools.set("write_probe", { name: "write_probe", description: "write probe", risk: "write", parameters: {}, async execute() { writes += 1; return "written"; } });
      return runner;
    }, {
      approve: async () => { prompts += 1; return "deny"; },
      isInteractive: () => false,
      modeFor: () => "edits",
    });
    const web = new LubanWebServer(config, mesh, { port: 0 });
    await mesh.start();
    const base = await web.start();
    try {
      const submitted = await jsonRequest(`${base}api/jobs`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ instruction: "write something", project_id: "web-project", mode: "edits" }),
      });
      expect(submitted.body.interactive).toBe(false);
      const finished = await waitForJob(base, String(submitted.body.job_id), "done");
      expect(finished.result).toBe("finished");
      expect(writes).toBe(0);
      expect(prompts).toBe(0);
      expect(await web.isInteractiveJob(String(submitted.body.job_id))).toBe(false);
    } finally {
      await web.stop();
      await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 20_000);
});

describe("job stream and approvals", () => {
  it("keeps an accepted job running after phone disconnect and replays missed progress", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-disconnect-"));
    const config = testConfig(root);
    await mkdir(config.workspace, { recursive: true });
    const mesh = new MeshRuntime(config);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let signal!: AbortSignal;
    let runs = 0;
    mesh.setJobRunner(async (_job, jobSignal, _log, emit) => {
      runs++;
      signal = jobSignal;
      emit?.({ kind: "delta", text: "before disconnect" });
      await gate;
      emit?.({ kind: "delta", text: "while phone offline" });
      return { ok: true, text: "finished offline" };
    });
    const web = new LubanWebServer(config, mesh, { port: 0 });
    await mesh.start();
    const base = await web.start();
    const phone = new AbortController();
    try {
      const stream = await fetch(`${base}api/events`, { signal: phone.signal });
      expect(stream.ok).toBe(true);
      const submitted = await jsonRequest(`${base}api/jobs`, {
        method: "POST", body: JSON.stringify({ instruction: "continue without phone" }),
      });
      const id = submitted.body.job_id;
      await waitForJob(base, id, "working");
      await expect.poll(() => signal).toBeDefined();
      phone.abort();
      expect(signal.aborted).toBe(false);
      release();
      expect((await waitForJob(base, id, "done")).result).toBe("finished offline");
      const replay = await jsonRequest(`${base}api/jobs/${id}/stream?since=0`);
      expect(replay.body.complete).toBe(true);
      expect(replay.body.events.map((record: any) => record.event.text)).toEqual(expect.arrayContaining(["before disconnect", "while phone offline"]));
      const cursor = replay.body.events[0].seq;
      const missed = await jsonRequest(`${base}api/jobs/${id}/stream?since=${cursor}`);
      expect(missed.body.events.every((record: any) => record.seq > cursor)).toBe(true);
      expect(runs).toBe(1);
      expect(signal.aborted).toBe(false);
    } finally {
      phone.abort(); release();
      await web.stop(); await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  });
  it("exposes pending model questions and delivers a browser answer", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-web-question-"));
    const config = testConfig(root);
    await mkdir(config.workspace, { recursive: true });
    const mesh = new MeshRuntime(config);
    const questions = new QuestionBroker();
    mesh.setJobRunner(async (job, signal) => {
      const answer = await questions.request(job.id, { question: "Which database?", options: [{ label: "SQLite" }, { label: "Postgres" }] }, signal);
      return { ok: true, text: `Using ${answer}` };
    });
    const web = new LubanWebServer(config, mesh, { port: 0, approvals: new ApprovalBroker(), questions });
    await mesh.start();
    const base = await web.start();
    try {
      const submitted = await jsonRequest(`${base}api/jobs`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ instruction: "choose database", interaction: "on" }),
      });
      const id = String(submitted.body.job_id);
      let pending: { id: string; question: string }[] = [];
      for (let i = 0; i < 100 && !pending.length; i++) {
        pending = (await jsonRequest(`${base}api/questions?job=${id}`)).body;
        if (!pending.length) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(pending[0]?.question).toBe("Which database?");
      const detail = await jsonRequest(`${base}api/jobs/${id}`);
      expect(detail.body.questions).toHaveLength(1);
      const answered = await jsonRequest(`${base}api/questions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: pending[0]!.id, answer: "Postgres" }),
      });
      expect(answered.body.ok).toBe(true);
      expect((await waitForJob(base, id, "done")).result).toBe("Using Postgres");
      expect((await jsonRequest(`${base}api/questions?job=${id}`)).body).toEqual([]);
    } finally {
      await web.stop();
      await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 15_000);
  it("buffers structured job events with monotonic sequence numbers for replay", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-web-stream-"));
    const config = testConfig(root);
    await mkdir(config.workspace, { recursive: true });
    const mesh = new MeshRuntime(config);
    mesh.setJobRunner(async (_job, _signal, log, onEvent) => {
      log("tool", "edit_file: README.md");
      onEvent?.({ kind: "status", text: "reading workspace" });
      onEvent?.({ kind: "tool-start", callId: "c1", name: "edit_file", args: { path: "README.md" }, summary: "README.md" });
      onEvent?.({ kind: "tool-end", callId: "c1", name: "edit_file", ok: true, elapsedMs: 12, preview: "done", editPreview: "Edited README.md (+1 -1)" });
      return { ok: true, text: "streamed" };
    });
    const web = new LubanWebServer(config, mesh, { port: 0 });
    await mesh.start();
    const base = await web.start();
    try {
      const submitted = await jsonRequest(`${base}api/jobs`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ instruction: "stream events" }),
      });
      const id = String(submitted.body.job_id);
      const finished = await waitForJob(base, id, "done");
      expect(finished.result).toBe("streamed");

      const all = await jsonRequest(`${base}api/jobs/${id}/stream?since=0`);
      expect(all.body.complete).toBe(true);
      expect(all.body.events.map((entry: any) => entry.seq)).toEqual([1, 2, 3]);
      expect(all.body.events[1].event).toMatchObject({ kind: "tool-start", callId: "c1", name: "edit_file" });
      expect(all.body.events[2].event).toMatchObject({ kind: "tool-end", editPreview: "Edited README.md (+1 -1)" });
      expect(all.body.next).toBe(3);

      const tail = await jsonRequest(`${base}api/jobs/${id}/stream?since=2`);
      expect(tail.body.events).toHaveLength(1);
      expect(tail.body.events[0].seq).toBe(3);

      const detail = await jsonRequest(`${base}api/jobs/${id}`);
      expect(detail.body.event_next).toBe(3);
      expect(detail.body.events).toHaveLength(3);

      const missing = await jsonRequest(`${base}api/jobs/does-not-exist/stream`);
      expect(missing.status).toBe(404);
    } finally {
      await web.stop();
      await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 15_000);

  it("pauses a job on a browser approval prompt and honours the decision", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-web-approve-"));
    const config = testConfig(root);
    await mkdir(config.workspace, { recursive: true });
    const mesh = new MeshRuntime(config);
    const approvals = new ApprovalBroker(10_000);
    mesh.setJobRunner(async (_job, _signal, _log, onEvent) => {
      onEvent?.({ kind: "status", text: "awaiting approval" });
      return { ok: true, text: "approved" };
    });
    const web = new LubanWebServer(config, mesh, { port: 0, approvals });
    await mesh.start();
    const base = await web.start();
    try {
      // Simulate the runner asking for a decision while the job is interactive.
      const submitted = await jsonRequest(`${base}api/jobs`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ instruction: "needs approval", interaction: "on", mode: "agent" }),
      });
      const id = String(submitted.body.job_id);
      expect(submitted.body).toMatchObject({ interactive: true, mode: "agent" });
      expect(web.isInteractiveJob(id)).toBe(true);
      expect(web.jobMode(id)).toBe("agent");
      expect(submitted.body.mode).toBe("agent");
      expect(web.jobMode("job-never-submitted")).toBe("agent");

      const decided = approvals.request(id, fakeTool, { command: "rm -rf /tmp/x" });
      const pending = await jsonRequest(`${base}api/approvals?job=${id}`);
      expect(pending.body).toHaveLength(1);
      expect(pending.body[0]).toMatchObject({ job_id: id, tool: "bash", risk: "shell" });

      await waitForJob(base, id, "done");
      const answered = await jsonRequest(`${base}api/approvals`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: pending.body[0].id, decision: "once" }),
      });
      expect(answered.body).toMatchObject({ ok: true, decision: "once" });
      await expect(decided).resolves.toBe("once");

      const unknown = await jsonRequest(`${base}api/approvals`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: pending.body[0].id, decision: "deny" }),
      });
      expect(unknown.status).toBe(404);
      const badDecision = await jsonRequest(`${base}api/approvals`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "ask-nope", decision: "maybe" }),
      });
      expect(badDecision.status).toBe(400);
    } finally {
      await web.stop();
      await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 15_000);

  it("reports interactive as false and still resolves approvals when no broker is attached", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-web-nobroker-"));
    const config = testConfig(root);
    await mkdir(config.workspace, { recursive: true });
    const mesh = new MeshRuntime(config);
    mesh.setJobRunner(async () => ({ ok: true, text: "no prompts" }));
    const web = new LubanWebServer(config, mesh, { port: 0 });
    await mesh.start();
    const base = await web.start();
    try {
      const submitted = await jsonRequest(`${base}api/jobs`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ instruction: "no prompts", interaction: "on" }),
      });
      expect(submitted.body.interactive).toBe(false);
      const approvals = await jsonRequest(`${base}api/approvals`);
      expect(approvals.body).toEqual([]);
      const answer = await jsonRequest(`${base}api/approvals`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "ask-x", decision: "once" }),
      });
      expect(answer.status).toBe(409);
    } finally {
      await web.stop();
      await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 15_000);

  it("serves workspace files with traversal protection and lists saved sessions", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-web-files-"));
    const config = testConfig(root);
    await mkdir(config.workspace, { recursive: true });
    await mkdir(join(config.workspace, "src"), { recursive: true });
    await writeFile(join(config.workspace, "src", "index.ts"), "export const answer = 42;\n", "utf8");
    await writeFile(join(config.workspace, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    const mesh = new MeshRuntime(config);
    mesh.setJobRunner(async () => ({ ok: true, text: "noop" }));
    const web = new LubanWebServer(config, mesh, { port: 0 });
    await mesh.start();
    const base = await web.start();
    try {
      const file = await jsonRequest(`${base}api/file?project=web-project&path=src/index.ts`);
      expect(file.body).toMatchObject({ path: "src/index.ts", binary: false, truncated: false, lines: 1 });
      expect(file.body.content).toContain("answer = 42");

      const binary = await jsonRequest(`${base}api/file?project=web-project&path=logo.png`);
      expect(binary.body).toMatchObject({ binary: true, content: "" });

      const escaped = await jsonRequest(`${base}api/file?project=web-project&path=../../etc/passwd`);
      expect(escaped.status).toBe(400);

      const versions = await jsonRequest(`${base}api/file-versions?project=web-project&path=src/index.ts`);
      expect(versions.body.current).toContain("answer = 42");

      const sessions = await jsonRequest(`${base}api/sessions?project=web-project`);
      expect(Array.isArray(sessions.body)).toBe(true);

      const nested = await jsonRequest(`${base}api/workspace?project=web-project&sub=src`);
      expect(nested.body.tree).toEqual([{ name: "index.ts", path: "src/index.ts", type: "file", size: 26 }]);
    } finally {
      await web.stop();
      await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 15_000);
});
