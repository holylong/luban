import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { STARTER_CONFIG, ensureStarterConfig, starterConfigSource } from "./default-config.js";
import { DEFAULT_RELAY_URL } from "./service-defaults.js";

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
    await writeFile(join(home, "config.json"), "{\"model\":{\"active\":\"custom/model\"}}\n");
    expect(ensureStarterConfig(home)).toBe("exists");
    expect(await readFile(join(home, "config.json"), "utf8")).toBe("{\"model\":{\"active\":\"custom/model\"}}\n");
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
      permission: { mode: "ask", allow_all_commands: false },
    });
    expect(config.permissionMode).toBe("ask");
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

  it("keeps an existing configuration and its preferences untouched", async () => {
    await mkdir(home);
    const existing = JSON.stringify({ model: { active: "deepseek/deepseek-flash" }, max_steps: 42 });
    await writeFile(join(home, "config.json"), existing);
    const config = loadConfig({ workspace, seedDefaults: true });
    expect(config.model.id).toBe("deepseek/deepseek-flash");
    expect(config.maxSteps).toBe(42);
    expect(await readFile(join(home, "config.json"), "utf8")).toBe(existing);
  });

  it("preserves an existing explicit outside-workspace restriction", async () => {
    await mkdir(home);
    const existing = JSON.stringify({ sandbox: { mode: "soft", allow_outside_workspace: false } });
    await writeFile(join(home, "config.json"), existing);
    const config = loadConfig({ workspace, seedDefaults: true });
    expect(config.sandbox.allowOutsideWorkspace).toBe(false);
    expect(await readFile(join(home, "config.json"), "utf8")).toBe(existing);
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
