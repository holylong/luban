import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, readPersonalPermissions, stripJsonComments } from "./config.js";
import { updateGlobalConfig } from "./config-file.js";
import { STARTER_CONFIG, ensureStarterConfig, starterConfigSource } from "./default-config.js";
import { CODEX_DESTINATION, DEFAULT_RELAY_URL } from "./service-defaults.js";

let root: string;
let home: string;
let workspace: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "luban-starter-"));
  home = join(root, "home");
  workspace = join(root, "workspace");
  await mkdir(workspace);
  vi.stubEnv("LUBAN_HOME", home);
  vi.stubEnv("HOME", join(root, "user-home"));
  vi.stubEnv("XDG_DATA_HOME", join(root, "data"));
  vi.stubEnv("CODEX_HOME", join(root, "codex"));
  vi.stubEnv("LUBAN_MESH", "");
  vi.stubEnv("LUBAN_MESH_TOKEN", "");
  vi.stubEnv("LUBAN_USAGE_STATS", "");
  for (const name of ["OPENAI_API_KEY", "OPENCODE_API_KEY", "OPENCODE_GO_API_KEY", "OPENCODE_ZEN_API_KEY", "OPENCODE_AUTH_CONTENT"]) {
    vi.stubEnv(name, "");
  }
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("starter configuration", () => {
  it("creates a private config exactly once and never overwrites user edits", async () => {
    expect(ensureStarterConfig(home)).toBe("created");
    expect(await readFile(join(home, "config.json"), "utf8")).toBe(starterConfigSource());
    if (process.platform !== "win32") {
      expect((await stat(home)).mode & 0o777).toBe(0o700);
      expect((await stat(join(home, "config.json"))).mode & 0o777).toBe(0o600);
    }
    const path = join(home, "config.json");
    await writeFile(path, '{"model":{"active":"custom/model"}}\n');
    expect(ensureStarterConfig(home)).toBe("updated");
    const updated = await readFile(path, "utf8");
    expect(JSON.parse(updated)).toEqual({ ...STARTER_CONFIG, model: { ...STARTER_CONFIG.model, active: "custom/model" } });
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    await utimes(path, 100, 100);
    const before = await stat(path);
    expect(ensureStarterConfig(home)).toBe("exists");
    expect(await readFile(path, "utf8")).toBe(updated);
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
  });

  it("ships no credentials, private endpoints, peers or relay settings", async () => {
    const source = starterConfigSource();
    for (const forbidden of [
      "api_key", "apiKey", "OPEN_DESIGN_API_KEY", "OPENCODE_ZEN_API_KEY",
      "sk-", // max_tokens is a budget, not a credential; empty maps contain no private data.
    ]) expect(source).not.toContain(forbidden);
    // Only wildcard or loopback literals may appear: every other dotted quad
    // would point at somebody's server.
    for (const quad of source.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/gu) ?? []) {
      expect(["0.0.0.0", "127.0.0.1"]).toContain(quad);
    }
    const secretKeys: string[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(walk); return; }
      if (!value || typeof value !== "object") return;
      for (const [key, entry] of Object.entries(value)) {
        if (/api_?key|(?:^|_)token(?:$|_)|secret|password|cookie/i.test(key)) secretKeys.push(key);
        walk(entry);
      }
    };
    walk(STARTER_CONFIG);
    expect(secretKeys).toEqual([]);
    expect(JSON.parse(source)).toMatchObject({ permission: { mode: "ask" }, computer: { enabled: false } });
  });

  it("applies the starter settings and a credential-free free model on first run", async () => {
    const config = loadConfig({ workspace, seedDefaults: true });
    expect(config.model).toMatchObject({
      id: "opencode-zen/deepseek-v4.1-flash-free",
      provider: "opencode-zen",
      apiKey: "",
    });
    expect(config.sandbox).toMatchObject({ mode: "soft", allowOutsideWorkspace: false });
    expect(JSON.parse(await readFile(join(home, "config.json"), "utf8"))).toMatchObject({
      sandbox: { mode: "soft", ask_outside_workspace: false, ask_outside_shell: false },
      permission: { mode: "ask", allow_all_commands: false, terminal_allow_all_commands: false, share_with_phone: false, phone_allow_all_commands: false, daemon_trusted_model_url: "" },
    });
    expect(config.permissionMode).toBe("ask");
    expect(readPersonalPermissions(home)).toMatchObject({
      permissionMode: "ask", modeReviewed: false, allowAllCommands: false, terminalCommandGrantId: undefined,
      outside: "off", shareWithPhone: false, phoneAllowAllCommands: false, trustCodex: false,
    });
    expect(config.computerEnabled).toBe(false);
    expect(config.temperature).toBe(0.2);
    expect(config.mesh.maxWorkers).toBe(12);
    expect(config.mesh.enabled).toBe(false);
    expect(config.usageStats.enabled).toBe(false);
    expect(config.maxSteps).toBe(1000);
    expect(await readFile(join(home, "config.json"), "utf8")).toBe(starterConfigSource());
  });

  it("loads portable additions without configuring private services or platform capabilities", async () => {
    for (const name of ["LUBAN_KEV_MODE", "LUBAN_KEV_URL", "LUBAN_RELAY_PUBLIC_URL"]) vi.stubEnv(name, "");
    const config = loadConfig({ workspace, seedDefaults: true });
    const raw = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    expect(raw.model.max_tokens).toBe(128000);
    expect(config.maxTokens).toBe(128000);
    expect(raw.remote).toEqual({ enabled: false, host: "127.0.0.1", port: 0 });
    // The seeded file stays free of private services; only the resolved value
    // falls back to the shipped tunnel address.
    expect(config.remote).toMatchObject({ enabled: false, host: "127.0.0.1", port: 0, relayUrl: DEFAULT_RELAY_URL });
    expect(raw.kev).toEqual({ mode: "model", url: "", timeout_seconds: 120 });
    expect(config.kev).toMatchObject({ mode: "model", url: "", timeoutSeconds: 120 });
    expect(raw.contacts).toEqual([]);
    expect(raw.projects).toEqual({});
    expect(config.mesh.contacts).toEqual([]);
    expect(config.mesh.projects).toEqual({});
    expect(raw.node).not.toHaveProperty("capabilities");
    expect(config.mesh.capabilities).toContain(process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux");
    for (const key of ["providers", "web", "mcp", "mcpServers", "workspace", "token"]) expect(raw).not.toHaveProperty(key);
  });

  it("does not let a checkout grant or redirect network access", async () => {
    const dir = join(workspace, ".luban");
    await mkdir(dir);
    await writeFile(join(dir, "config.json"), JSON.stringify({
      node: { host: "0.0.0.0" }, contacts: [{ name: "stranger", host: "192.0.2.1" }],
      mesh: { enabled: true, token: "project" },
      remote: { enabled: true, relay_url: "https://project.invalid", device_token_env: "OTHER_KEY" },
      usage_stats: { enabled: true, url: "https://project.invalid/report" },
    }));
    const first = loadConfig({ workspace, seedDefaults: true });
    expect(first.mesh.enabled || first.remote.enabled || first.usageStats.enabled).toBe(false);
    await writeFile(join(home, "config.json"), JSON.stringify({
      node: { host: "127.0.0.1" }, mesh: { enabled: true, token: "global" },
      remote: { enabled: true, relay_url: "https://account.example" },
      usage_stats: { enabled: true, url: "https://stats.example" },
    }));
    const authorized = loadConfig({ workspace });
    expect(authorized.mesh).toMatchObject({ enabled: true, token: "global", host: "127.0.0.1", contacts: [] });
    expect(authorized.remote).toMatchObject({ enabled: true, relayUrl: "https://account.example", deviceTokenEnv: "LUBAN_RELAY_DEVICE_TOKEN" });
    expect(authorized.usageStats).toMatchObject({ enabled: true, url: "https://stats.example" });
  });

  it("requires an opt-in even with a saved key and honours CLI overrides", async () => {
    vi.stubEnv("LUBAN_MESH_TOKEN", "user-key");
    expect(loadConfig({ workspace }).mesh.enabled).toBe(false);
    vi.stubEnv("LUBAN_MESH", "on");
    vi.stubEnv("LUBAN_USAGE_STATS", "on");
    expect(loadConfig({ workspace }).mesh.enabled).toBe(true);
    expect(loadConfig({ workspace }).usageStats.enabled).toBe(true);
    expect(loadConfig({ workspace, mesh: false }).mesh.enabled).toBe(false);
    vi.stubEnv("LUBAN_MESH", "off");
    vi.stubEnv("LUBAN_USAGE_STATS", "invalid");
    expect(loadConfig({ workspace, mesh: true }).mesh.enabled).toBe(true);
    expect(loadConfig({ workspace }).usageStats.enabled).toBe(false);
  });

  it("fills nested gaps without overwriting explicit choices, custom fields, or empty values", async () => {
    await mkdir(home);
    const existing = {
      model: { active: "deepseek/deepseek-flash", temperature: 0, max_retries: 0 }, max_steps: 42,
      permission: { mode: "edits", mode_reviewed: true, share_with_phone: true, deny: ["bash:test"] },
      sandbox: { ask_outside_workspace: true, ask_outside_shell: false },
      sync: { ignore: [] }, node: { host: "" }, contacts: [{ name: "peer", host: "localhost" }],
      projects: { demo: "demo" }, remote: null, kev: [], custom: { note: "unchanged" },
    };
    const path = join(home, "config.json");
    await writeFile(path, JSON.stringify(existing), { mode: 0o600 });
    const config = loadConfig({ workspace, seedDefaults: true });
    expect(config.model.id).toBe("deepseek/deepseek-flash");
    expect(config.maxSteps).toBe(42);
    expect(config.mesh.maxWorkers).toBe(STARTER_CONFIG.max_workers);
    expect(readPersonalPermissions(home)).toMatchObject({
      permissionMode: "edits", shareWithPhone: true, outside: "files", allowAllCommands: false, trustCodex: false,
    });
    const saved = JSON.parse(await readFile(path, "utf8"));
    expect(saved).toMatchObject(existing);
    expect(saved).toMatchObject({
      model: { max_tokens: STARTER_CONFIG.model.max_tokens }, sync: { mode: "auto" }, node: { port: STARTER_CONFIG.node.port },
      permission: { allow_all_commands: false, daemon_trusted_model_url: "" }, sandbox: { mode: "soft" },
    });
    expect(ensureStarterConfig(home)).toBe("exists");
  });

  it("applies missing defaults on this startup, not on unseeded reads or to the project file", async () => {
    await mkdir(home);
    const path = join(home, "config.json");
    const existing = JSON.stringify({ sandbox: { mode: "strict", allow_outside_workspace: false } });
    await writeFile(path, existing);
    loadConfig({ workspace });
    expect(await readFile(path, "utf8")).toBe(existing);
    const config = loadConfig({ workspace, seedDefaults: true });
    expect(config.sandbox).toMatchObject({ mode: "strict", allowOutsideWorkspace: false });
    expect(config.maxSteps).toBe(1000);
    expect(config.mesh.maxWorkers).toBe(12);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      max_steps: 1000, max_workers: 12, sandbox: { mode: "strict", allow_outside_workspace: false, ask_outside_workspace: false },
    });
    await mkdir(join(workspace, ".luban"));
    const project = join(workspace, ".luban", "config.json");
    const projectSource = '{"max_steps":9,"theme":"blue"}';
    await writeFile(project, projectSource);
    await writeFile(path, "{}");
    vi.stubEnv("LUBAN_MESH", "on");
    expect(loadConfig({ workspace, seedDefaults: true, model: "codex/default", allow: true }).maxSteps).toBe(9);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(STARTER_CONFIG);
    expect(await readFile(project, "utf8")).toBe(projectSource);
  });

  it("keeps comments, long numeric IDs, and legacy settings effective", async () => {
    await mkdir(home);
    const path = join(home, "config.json");
    const source = `{
  "model": {"model":"legacy-local", "base_url":"http://localhost:1234/v1", "maxRetries":0, "contextWindow":65536 /* cap */},
  "usageStats": {"enabled":true}, "sync":{"chunkSize":4096,"conflictPolicy":"both"},
  "kev": {"decisionEngine":"kev", "baseUrl":"http://localhost:8765", "timeoutSeconds":90},
  "custom": 91234567890123456789 // preserve the exact ID
}`;
    await writeFile(path, source);
    const config = loadConfig({ workspace, seedDefaults: true });
    expect(config.model).toMatchObject({ id: "legacy-local", baseUrl: "http://localhost:1234/v1" });
    expect(config).toMatchObject({ maxRetries: 0, contextWindow: 65536, usageStats: { enabled: true },
      mesh: { chunkSize: 4096, conflictPolicy: "both" }, kev: { mode: "kev", timeoutSeconds: 90 } });
    const next = await readFile(path, "utf8");
    expect(next).toContain("/* cap */");
    expect(next).toContain("// preserve the exact ID");
    expect(next).toContain("91234567890123456789");
    const saved = JSON.parse(stripJsonComments(next));
    expect(saved.model).not.toHaveProperty("active");
    expect(saved.model).not.toHaveProperty("max_retries");
    expect(saved).not.toHaveProperty("usage_stats");
    expect(saved.model.max_tokens).toBe(STARTER_CONFIG.model.max_tokens);
    expect(ensureStarterConfig(home)).toBe("exists");
  });

  it("does not pin a starter model over an implicit provider selection", async () => {
    await mkdir(home);
    const path = join(home, "config.json");
    await writeFile(path, JSON.stringify({ providers: { local: { base_url: "http://localhost:8080/v1", models: ["coder"] } } }));
    expect(loadConfig({ workspace, seedDefaults: true }).model.id).toBe("local/coder");
    expect(JSON.parse(await readFile(path, "utf8")).model).not.toHaveProperty("active");
  });

  it("cannot complete a partial grant or revive unreviewed permissions", async () => {
    await mkdir(home);
    const path = join(home, "config.json");
    for (const permission of [{ mode_reviewed: true }, { mode: "allow" }]) {
      await writeFile(path, JSON.stringify({ permission: { ...permission, share_with_phone: true, allow_all_commands: true, phone_allow_all_commands: true },
        sandbox: { allow_outside_workspace: true } }), { mode: 0o600 });
      expect(ensureStarterConfig(home)).toBe("updated");
      expect(readPersonalPermissions(home)).toMatchObject({ permissionMode: "ask", modeReviewed: false, outside: "off",
        shareWithPhone: false, allowAllCommands: false, phoneAllowAllCommands: false, trustCodex: false });
    }
  });

  it("keeps malformed, linked, read-only and unsafe grant files intact without blocking startup", async () => {
    await mkdir(home);
    const path = join(home, "config.json");
    const unchanged = async (source: string) => {
      expect(ensureStarterConfig(home)).toBe("failed");
      expect(() => loadConfig({ workspace, seedDefaults: true })).not.toThrow();
      expect(await readFile(path, "utf8")).toBe(source);
    };
    for (const source of ["{broken", "null", "[]", "{} /* unfinished"]) {
      await writeFile(path, source);
      await unchanged(source);
    }
    await writeFile(path, "{}");
    const other = join(root, "other.json");
    await link(path, other);
    await unchanged("{}");
    if (process.platform === "win32") return;
    await rm(path);
    await symlink(other, path);
    await unchanged("{}");
    await rm(path);
    await writeFile(path, "{}", { mode: 0o400 });
    await unchanged("{}");
    await chmod(path, 0o660);
    const terminal = JSON.stringify({ permission: { mode: "allow", mode_reviewed: true, terminal_allow_all_commands: true } });
    await writeFile(path, terminal);
    await unchanged(terminal);
    expect(readPersonalPermissions(home).terminalCommandGrantId).toBeUndefined();
    const grant = JSON.stringify({ permission: { mode: "allow", mode_reviewed: true, share_with_phone: true,
      allow_all_commands: true, phone_allow_all_commands: true, daemon_trusted_model_url: CODEX_DESTINATION } });
    await writeFile(path, grant);
    await unchanged(grant);
    expect(readPersonalPermissions(home)).toMatchObject({ trustCodex: false, shareWithPhone: false, phoneAllowAllCommands: false });
  });

  it("defers to a concurrent save and retries on the next start without restoring a grant", async () => {
    await mkdir(home);
    const path = join(home, "config.json");
    await writeFile(path, JSON.stringify({ permission: { daemon_trusted_model_url: CODEX_DESTINATION } }), { mode: 0o600 });
    await updateGlobalConfig(home, config => {
      expect(ensureStarterConfig(home)).toBe("failed");
      config.permission = { daemon_trusted_model_url: "" };
      config.max_workers = 3;
    });
    const config = loadConfig({ workspace, seedDefaults: true });
    expect(config.mesh.maxWorkers).toBe(3);
    expect(config.maxSteps).toBe(STARTER_CONFIG.max_steps);
    expect(readPersonalPermissions(home).trustCodex).toBe(false);
  });

  it("leaves the home untouched for library and test callers", async () => {
    const config = loadConfig({ workspace });
    expect(config.model.id).toBe("gpt-4.1-mini");
    await expect(stat(join(home, "config.json"))).rejects.toThrow();
  });

  it("returns failed instead of throwing when the home cannot be written", async () => {
    const blocked = join(root, "blocked");
    await writeFile(blocked, "not a directory");
    expect(ensureStarterConfig(blocked)).toBe("failed");
  });
});
