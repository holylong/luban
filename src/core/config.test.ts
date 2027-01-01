import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, readPersonalPermissions, refreshCodexModels, saveConciseMode, savePermissionMode, savePersonalPermissions, savePreferredModel, saveProject, saveTheme, saveUpdateSettings, stripJsonComments } from "./config.js";
import { CODEX_DESTINATION, DEFAULT_RELAY_URL, DEFAULT_USAGE_STATS_URL } from "./service-defaults.js";

const originalHome = process.env.LUBAN_HOME;
const homeVariable = process.platform === "win32" ? "USERPROFILE" : "HOME";
const originalUserHome = process.env[homeVariable];
const originalDataHome = process.env.XDG_DATA_HOME;
const originalCodexHome = process.env.CODEX_HOME;
const originalCodexMode = process.env.LUBAN_CODEX_MODE;
const originalOpencodeEnv = {
  OPENCODE_API_KEY: process.env.OPENCODE_API_KEY,
  OPENCODE_GO_API_KEY: process.env.OPENCODE_GO_API_KEY,
  OPENCODE_ZEN_API_KEY: process.env.OPENCODE_ZEN_API_KEY,
  OPENCODE_AUTH_CONTENT: process.env.OPENCODE_AUTH_CONTENT,
};

beforeEach(async () => {
  // Keep the OpenCode credential lookup from reading the developer's real
  // files: every test starts with an empty data home and no OpenCode env.
  process.env.XDG_DATA_HOME = await mkdtemp(join(tmpdir(), "luban-xdg-"));
  // Keep the Codex model catalog deterministic; tests opt in to a cache.
  process.env.CODEX_HOME = await mkdtemp(join(tmpdir(), "luban-codex-home-"));
  delete process.env.OPENCODE_API_KEY;
  delete process.env.OPENCODE_GO_API_KEY;
  delete process.env.OPENCODE_ZEN_API_KEY;
  delete process.env.OPENCODE_AUTH_CONTENT;
  delete process.env.LUBAN_CODEX_MODE;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.LUBAN_HOME;
  else process.env.LUBAN_HOME = originalHome;
  if (originalUserHome === undefined) delete process.env[homeVariable];
  else process.env[homeVariable] = originalUserHome;
  if (originalDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalDataHome;
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  if (originalCodexMode === undefined) delete process.env.LUBAN_CODEX_MODE;
  else process.env.LUBAN_CODEX_MODE = originalCodexMode;
  for (const [name, value] of Object.entries(originalOpencodeEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("config", () => {
  it("requires a separate boolean opt-in for all Desktop commands and revokes it on downgrade", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-command-config-"));
    const path = join(home, "config.json");
    const enabled = () => readPersonalPermissions(home).allowAllCommands;
    const permission = { mode: "allow", mode_reviewed: true, deny: ["bash:test"] };
    for (const value of [undefined, false, 1, "true", [true]]) {
      await writeFile(path, JSON.stringify({ permission: { ...permission, allow_all_commands: value } }));
      expect(enabled()).toBe(false);
    }
    await writeFile(path, JSON.stringify({ permission: { mode: "allow", allow_all_commands: true } }));
    expect(enabled()).toBe(false);
    await savePermissionMode(home, "allow");
    expect(enabled()).toBe(false);
    const sandbox = { mode: "soft", ask_outside_workspace: true, ask_outside_shell: true };
    await writeFile(path, JSON.stringify({ permission, sandbox }));
    await savePersonalPermissions(home, { allow_all_commands: true });
    expect(enabled()).toBe(true);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ permission: { ...permission, allow_all_commands: true }, sandbox });
    expect(loadConfig({ home, workspace: home, allow: true })).not.toHaveProperty("allowAllCommands");
    await savePersonalPermissions(home, { outside: "off" }); expect(enabled()).toBe(true);
    await savePermissionMode(home, "edits"); expect(enabled()).toBe(false);
    await savePermissionMode(home, "allow"); expect(enabled()).toBe(false);
    await savePersonalPermissions(home, { allow_all_commands: true });
    await savePersonalPermissions(home, { allow_all_commands: false }); expect(enabled()).toBe(false);
  });

  it("requires a separate terminal grant, rotates it on re-enable and clears it on downgrade", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-terminal-commands-"));
    const path = join(home, "config.json");
    const read = () => readPersonalPermissions(home).terminalCommandGrantId;
    const grant = () => savePersonalPermissions(home, { terminal_allow_all_commands: true });
    await writeFile(path, JSON.stringify({ permission: { mode: "allow", terminal_allow_all_commands: true } }));
    await expect(grant()).rejects.toThrow("/permissions allow");
    await savePermissionMode(home, "allow");
    await savePersonalPermissions(home, { allow_all_commands: true });
    await savePersonalPermissions(home, { phone_allow_all_commands: true });
    expect(read()).toBeUndefined();
    await grant();
    const first = read();
    expect(first).toBeTruthy();
    expect(loadConfig({ home, workspace: home, allow: true })).not.toHaveProperty("terminalCommandGrantId");
    await grant(); expect(read()).toBe(first);
    await savePersonalPermissions(home, { terminal_allow_all_commands: false });
    expect(read()).toBeUndefined();
    expect(readPersonalPermissions(home).phoneAllowAllCommands).toBe(true);
    await grant(); expect(read()).not.toBe(first);
    await savePermissionMode(home, "edits");
    await savePermissionMode(home, "allow");
    expect(read()).toBeUndefined();
    for (const value of [1, "true", [true]]) {
      await writeFile(path, JSON.stringify({ permission: { mode: "allow", mode_reviewed: true, terminal_allow_all_commands: value } }));
      expect(read()).toBeUndefined();
    }
  });

  it("grants phone commands separately and never restores them by upgrading a prerequisite", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-phone-commands-"));
    const path = join(home, "config.json");
    const read = () => readPersonalPermissions(home);
    const grant = () => savePersonalPermissions(home, { phone_allow_all_commands: true });
    const permission = { mode: "allow", mode_reviewed: true, allow_all_commands: true, share_with_phone: true };
    for (const value of [undefined, false, "true", 1, [true]]) {
      await writeFile(path, JSON.stringify({ permission: { ...permission, phone_allow_all_commands: value } }), { mode: 0o600 });
      expect(read().phoneAllowAllCommands).toBe(false);
    }
    for (const missing of ["mode_reviewed", "mode", "allow_all_commands", "share_with_phone"]) {
      await writeFile(path, JSON.stringify({ permission: { ...permission, phone_allow_all_commands: true, [missing]: undefined } }));
      expect(read().phoneAllowAllCommands).toBe(false);
      await savePermissionMode(home, "allow");
      await savePersonalPermissions(home, { allow_all_commands: true });
      await savePersonalPermissions(home, { share_with_phone: true });
      expect(read().phoneAllowAllCommands).toBe(false);
    }
    await savePersonalPermissions(home, { share_with_phone: false });
    await savePersonalPermissions(home, { allow_all_commands: false });
    await expect(grant()).rejects.toThrow("允许所有命令");
    expect(read().shareWithPhone).toBe(false);
    await savePersonalPermissions(home, { allow_all_commands: true });
    await grant();
    expect(read()).toMatchObject({ phoneAllowAllCommands: true, shareWithPhone: true, trustCodex: false, outside: "off" });
    expect(loadConfig({ home, workspace: home, allow: true })).not.toHaveProperty("phoneAllowAllCommands");
    const first = read().phoneCommandGrantId;
    expect(first).toBeTruthy();
    await savePersonalPermissions(home, { outside: "files" });
    expect(read().phoneCommandGrantId).toBe(first);
    await savePersonalPermissions(home, { phone_allow_all_commands: false });
    expect(read()).toMatchObject({ phoneAllowAllCommands: false, shareWithPhone: true, allowAllCommands: true });
    expect(read().phoneCommandGrantId).toBeUndefined();
    await grant();
    expect(read().phoneCommandGrantId).not.toBe(first);
    for (const patch of [{ mode: "edits" }, { mode: "ask" }, { allow_all_commands: false },
      { share_with_phone: false }, { share_with_phone: true }] as const) {
      await grant();
      await savePersonalPermissions(home, patch);
      expect(JSON.parse(await readFile(path, "utf8")).permission.phone_allow_all_commands).toBe(false);
      await savePermissionMode(home, "allow");
      await savePersonalPermissions(home, { allow_all_commands: true });
      expect(read().phoneAllowAllCommands).toBe(false);
    }
  });

  it("shares only a reviewed mode and keeps the global Codex switch independent", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-shared-config-"));
    const path = join(home, "config.json");
    const read = () => readPersonalPermissions(home);
    for (const permission of [{ mode: "allow" }, { mode: "oops", mode_reviewed: true }]) {
      await writeFile(path, JSON.stringify({ permission: { ...permission, share_with_phone: true } }));
      expect(read()).toMatchObject({ shareWithPhone: false, modeReviewed: false, trustCodex: false });
      await expect(savePersonalPermissions(home, { share_with_phone: true })).rejects.toThrow("确认");
      await savePermissionMode(home, "edits");
      expect(read().shareWithPhone).toBe(false);
    }
    await savePersonalPermissions(home, { share_with_phone: true });
    expect(read()).toMatchObject({ shareWithPhone: true, trustCodex: false, allowAllCommands: false });
    await savePersonalPermissions(home, { trust_codex: true });
    await savePermissionMode(home, "ask");
    expect(read()).toMatchObject({ shareWithPhone: true, trustCodex: true, permissionMode: "ask" });
    await savePersonalPermissions(home, { share_with_phone: false });
    expect(read()).toMatchObject({ shareWithPhone: false, trustCodex: true });
    const saved = JSON.parse(await readFile(path, "utf8")).permission;
    expect(saved.daemon_trusted_model_url).toBe(CODEX_DESTINATION);
    await writeFile(path, JSON.stringify({ permission: { ...saved, share_with_phone: "true" } }));
    expect(read().shareWithPhone).toBe(false);
    const config = loadConfig({ home, workspace: home, allow: true });
    expect(config).not.toHaveProperty("phoneModelConsent");
    expect(config).not.toHaveProperty("localModelConsent");
  });

  it("merges concurrent global changes without restoring a revoked grant", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-global-writers-"));
    const file = join(home, "config.json");
    await savePermissionMode(home, "ask");
    await savePersonalPermissions(home, { trust_codex: true });
    await Promise.all([
      savePersonalPermissions(home, { trust_codex: false }),
      savePersonalPermissions(home, { share_with_phone: true }),
      savePersonalPermissions(home, { outside: "files" }),
      savePermissionMode(home, "edits"),
      saveProject(home, "second", "/work/second"),
      saveUpdateSettings(home, { check: false }),
      saveConciseMode(home, true),
    ]);
    expect(readPersonalPermissions(home)).toMatchObject({
      trustCodex: false, shareWithPhone: true, permissionMode: "edits", outside: "files",
    });
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
      projects: { second: "/work/second" }, updates: { check: false }, concise: true,
    });
    expect(existsSync(`${file}.lock`)).toBe(false);
    await writeFile(file, "{broken");
    await expect(saveProject(home, "third", "/work/third")).rejects.toThrow("config.json");
    expect(await readFile(file, "utf8")).toBe("{broken");
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it("reports old outside settings without granting access and migrates only on an explicit choice", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-outside-config-"));
    const path = join(home, "config.json");
    const deny = ["kubectl.*prod"];
    await writeFile(path, JSON.stringify({ sandbox: { allow_outside_workspace: true, allowOutsideWorkspace: true, deny }, permission: { mode: "allow" } }));
    expect(readPersonalPermissions(home)).toMatchObject({ outside: "off", legacyOutside: true });
    expect(loadConfig({ workspace: home, home }).sandbox).toMatchObject({ allowOutsideWorkspace: false, askOutsideShell: false });
    for (const [outside, files, shell] of [["files", true, false], ["both", true, true], ["shell", false, true], ["off", false, false]] as const) {
      await savePersonalPermissions(home, { outside });
      expect(readPersonalPermissions(home)).toMatchObject({ outside, legacyOutside: false, permissionMode: "ask", unreviewedMode: "allow" });
      expect(loadConfig({ workspace: home, home }).sandbox).toMatchObject({ allowOutsideWorkspace: files, askOutsideShell: shell, denyPatterns: deny });
      expect(JSON.parse(await readFile(path, "utf8")).sandbox).toEqual({ ask_outside_workspace: files, ask_outside_shell: shell, deny });
    }
    await writeFile(path, "{broken");
    await expect(savePersonalPermissions(home, { outside: "both" })).rejects.toThrow("config.json");
    expect(await readFile(path, "utf8")).toBe("{broken");
  });

  it("restores soft checks only on explicit command review, including in a window started with checks off", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-outside-off-"));
    const path = join(home, "config.json");
    const sandbox = { mode: "off", backend: "none", allow_outside_workspace: true, deny: ["deploy"], allowNetwork: false };
    const load = () => loadConfig({ home, workspace: home }).sandbox;
    await writeFile(path, JSON.stringify({ sandbox }));
    const startup = load();
    expect(startup).toMatchObject({ mode: "off", allowOutsideWorkspace: false, askOutsideShell: false });
    await savePersonalPermissions(home, { outside: "files" });
    expect(load()).toMatchObject({ mode: "off", allowOutsideWorkspace: true, askOutsideShell: false });
    await savePersonalPermissions(home, { outside: "both" });
    expect(JSON.parse(await readFile(path, "utf8")).sandbox).toEqual({ mode: "soft", backend: "none", deny: ["deploy"], allowNetwork: false,
      ask_outside_workspace: true, ask_outside_shell: true });
    expect(readPersonalPermissions(home, startup).sandbox).toEqual(load());
    await savePersonalPermissions(home, { outside: "off" });
    expect(readPersonalPermissions(home, startup).sandbox).toMatchObject({ mode: "soft", askOutsideShell: false, allowOutsideWorkspace: false });
    expect(startup.mode).toBe("off");
    await writeFile(path, JSON.stringify({ sandbox: { ...sandbox, ask_outside_shell: true } }));
    expect(load()).toMatchObject({ mode: "soft", askOutsideShell: true, allowOutsideWorkspace: false });
    expect(JSON.parse(await readFile(path, "utf8")).sandbox.mode).toBe("off");
  });

  it("does not downgrade strict or remove isolation when enabling command review", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-outside-strict-"));
    const path = join(home, "config.json");
    for (const sandbox of [{ mode: "strict" }, { mode: "off", backend: "bwrap" }, { backend: "docker" }]) {
      const before = JSON.stringify({ sandbox });
      await writeFile(path, before);
      await expect(savePersonalPermissions(home, { outside: "both" })).rejects.toThrow("命令审批");
      expect(await readFile(path, "utf8")).toBe(before);
    }
  });

  it("takes the mouse by default and only hands it back when the config asks", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-mouse-config-"));
    process.env.LUBAN_HOME = home;
    // `app` is the default: a fresh install paints the selection and copies on
    // release instead of leaving the drag to the terminal.
    expect(loadConfig({ workspace: home }).mouse).toBe("app");
    // Only an explicit spelling hands the mouse back.
    for (const value of ["native", "terminal", "off", "false", "0", "NATIVE"]) {
      await writeFile(join(home, "config.json"), JSON.stringify({ mouse: value }));
      expect(loadConfig({ workspace: home }).mouse).toBe("native");
    }
    // A hand-written config may spell it mouse_mode.
    await writeFile(join(home, "config.json"), JSON.stringify({ mouse_mode: "native" }));
    expect(loadConfig({ workspace: home }).mouse).toBe("native");
    await writeFile(join(home, "config.json"), JSON.stringify({ mouse: "luban" }));
    expect(loadConfig({ workspace: home }).mouse).toBe("app");
    // A typo keeps the default instead of silently handing the mouse over.
    await writeFile(join(home, "config.json"), JSON.stringify({ mouse: "nonsense" }));
    expect(loadConfig({ workspace: home }).mouse).toBe("app");
  });
  it("lists the models the startup refresh discovered, without a release", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-models-discovery-"));
    process.env.LUBAN_HOME = home;
    // The shape `src/core/model-catalog.ts` writes after asking DeepSeek what it
    // serves. A model newer than this build is selectable on the first screen.
    await writeFile(join(home, "models-cache.json"), JSON.stringify({ version: 1, providers: {
      deepseek: { baseUrl: "https://api.deepseek.com/chat/completions", fetchedAt: Date.now(), models: ["deepseek-flash", "deepseek-v4.2"] },
    } }));
    const config = loadConfig({ workspace: home });
    // The listing is authoritative: a built-in id it no longer mentions is
    // dropped, while the new id is appended after the surviving block.
    expect(config.models.filter(model => model.provider === "deepseek").map(model => model.model))
      .toEqual(["deepseek-flash", "deepseek-v4.2"]);
    const discovered = config.models.find(model => model.id === "deepseek/deepseek-v4.2")!;
    expect(discovered.name).toBe("deepseek-v4.2");
    // It inherits the provider endpoint, so it can be used immediately.
    expect(discovered.baseUrl).toBe("https://api.deepseek.com/chat/completions");
  });
  it("never replays desktop control from a project or old global defaults", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-computer-config-"));
    const workspace = join(home, "project");
    process.env.LUBAN_HOME = home;
    await mkdir(join(workspace, ".luban"), { recursive: true });
    expect(loadConfig({ workspace }).computerEnabled).toBe(false);
    await writeFile(join(home, "config.json"), JSON.stringify({ computer: { enabled: false } }));
    await writeFile(join(workspace, ".luban", "config.json"), JSON.stringify({ computer: { enabled: true } }));
    expect(loadConfig({ workspace }).computerEnabled).toBe(false);
    await writeFile(join(home, "config.json"), JSON.stringify({ computer: { enabled: true } }));
    await writeFile(join(workspace, ".luban", "config.json"), JSON.stringify({ computer: { enabled: false } }));
    expect(loadConfig({ workspace }).computerEnabled).toBe(false);
  });
  it("defaults to unattended reconnect and supports disabling and bounding delay", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-reconnect-config-"));
    process.env.LUBAN_HOME = home;
    expect(loadConfig({ workspace: home })).toMatchObject({ modelReconnect: true, modelReconnectMaxDelayMs: 60_000 });
    await writeFile(join(home, "config.json"), JSON.stringify({ model: { reconnect: false, reconnect_max_delay: 10 } }));
    expect(loadConfig({ workspace: home })).toMatchObject({ modelReconnect: false, modelReconnectMaxDelayMs: 10_000 });
    await writeFile(join(home, "config.json"), JSON.stringify({ model: { reconnect_max_delay: 9999 } }));
    expect(loadConfig({ workspace: home }).modelReconnectMaxDelayMs).toBe(300_000);
  });
  it("defaults Codex to native and allows the environment to override the file", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-codex-mode-"));
    process.env.LUBAN_HOME = home;
    expect(loadConfig({ workspace: home }).codexMode).toBe("native");
    const path = join(home, "config.json");
    await writeFile(path, JSON.stringify({ model: { codex_mode: "cli" } }));
    expect(loadConfig({ workspace: home }).codexMode).toBe("cli");
    process.env.LUBAN_CODEX_MODE = "native";
    expect(loadConfig({ workspace: home }).codexMode).toBe("native");
  });
  it("carries a provider-declared output limit into the model capabilities", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-output-cap-"));
    process.env.LUBAN_HOME = home;
    await writeFile(join(home, "config.json"), JSON.stringify({
      model: { active: "small/small-model" },
      providers: {
        small: { base_url: "http://127.0.0.1:9/v1", api_key: "k", models: { "small-model": { name: "small-model", capabilities: { max_output_tokens: 8_192 } } } },
        plain: { base_url: "http://127.0.0.1:9/v1", api_key: "k", models: { "plain-model": { name: "plain-model" } } },
      },
    }));
    expect(loadConfig({ workspace: home }).model.capabilities.maxOutputTokens).toBe(8_192);
    expect(loadConfig({ workspace: home, model: "plain/plain-model" }).model.capabilities.maxOutputTokens).toBeUndefined();
  });

  it("selects a named Codex CLI model without falling back to default", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-codex-model-"));
    process.env.LUBAN_HOME = home;
    const chosen = loadConfig({ workspace: home, model: "codex/gpt-6-sol" });
    expect(chosen.model).toMatchObject({ id: "codex/gpt-6-sol", model: "gpt-6-sol", api: "codex" });
    expect(chosen.model.capabilities.vision).toBe(true);
    expect(loadConfig({ workspace: home, model: "codex/gpt-6.1-sol" }).model.capabilities.vision).toBe(true);
    expect(chosen.models.some((model) => model.id === "codex/gpt-6-luna")).toBe(true);
    expect(loadConfig({ workspace: home, model: "codex/custom-model" }).model.model).toBe("custom-model");
    await savePreferredModel(home, "codex/gpt-6-sol");
    await savePreferredModel(home, "openai-compatible/gpt-4.1-mini");
    expect(loadConfig({ workspace: home }).models.some((model) => model.id === "codex/gpt-6-sol")).toBe(true);
  });

  it("lists the Codex models published by the CLI model cache", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-codex-cache-"));
    process.env.LUBAN_HOME = home;
    const fallback = loadConfig({ workspace: home, model: "codex/default" });
    for (const id of ["gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-5.6-sol",
      "gpt-5.6-terra", "gpt-5.6-luna"]) {
      expect(fallback.models.some((model) => model.id === `codex/${id}`)).toBe(true);
    }
    await writeFile(join(process.env.CODEX_HOME!, "models_cache.json"), JSON.stringify({
      models: [
        { slug: "gpt-7-visible", display_name: "GPT-7", visibility: "list", supported_in_api: true,
          priority: 1, input_modalities: ["text", "image"] },
        { slug: "gpt-7-hidden", display_name: "GPT-7 Hidden", visibility: "hide", supported_in_api: true,
          priority: 2, input_modalities: ["text"] },
        { slug: "gpt-7-text", display_name: "GPT-7 Text", visibility: "list", supported_in_api: true,
          priority: 3, input_modalities: ["text"] },
      ],
    }));
    const cached = loadConfig({ workspace: home, model: "codex/default" });
    expect(cached.models.find((model) => model.id === "codex/gpt-7-visible")?.capabilities.vision).toBe(true);
    expect(cached.models.find((model) => model.id === "codex/gpt-7-text")?.capabilities.vision).toBe(false);
    expect(cached.models.some((model) => model.id === "codex/gpt-7-hidden")).toBe(false);
  });

  /**
   * The CLI refreshes its cache on its own schedule, so a luban process that
   * stays open (TUI or web server) used to keep showing the catalog it read at
   * startup: a newly released model only appeared after a restart.
   */
  it("refreshes a running config from a cache the CLI rewrote after startup", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-codex-refresh-"));
    process.env.LUBAN_HOME = home;
    await savePreferredModel(home, "codex/gpt-6-sol", "high");
    const started = loadConfig({ workspace: home, model: "codex/gpt-6-sol" });
    expect(started.models.some((model) => model.model === "gpt-8-sol")).toBe(false);
    // An unchanged catalog keeps the same array so callers can skip a re-render.
    expect(refreshCodexModels(started)).toBe(started.models);

    await writeFile(join(process.env.CODEX_HOME!, "models_cache.json"), JSON.stringify({
      models: [
        { slug: "gpt-8-sol", display_name: "GPT-8-Sol", visibility: "list", supported_in_api: true, priority: 1 },
        { slug: "gpt-7-astra", display_name: "GPT-7-Astra", visibility: "list", supported_in_api: true, priority: 2 },
      ],
    }));
    const models = refreshCodexModels(started);
    expect(models).not.toBe(started.models);
    const codex = models.filter((model) => model.provider === "codex");
    // Newest first, straight from the CLI's own ranking.
    expect(codex.slice(0, 3).map((model) => model.model)).toEqual(["default", "gpt-8-sol", "gpt-7-astra"]);
    expect(codex.find((model) => model.model === "gpt-8-sol")).toMatchObject({
      id: "codex/gpt-8-sol", name: "GPT-8-Sol", provider: "codex", api: "codex", model: "gpt-8-sol",
    });
    // Models that were already listed keep their saved effort and credentials,
    // and the static fallbacks survive a cache that does not mention them.
    expect(codex.find((model) => model.model === "gpt-6-sol")?.reasoningEffort).toBe("high");
    expect(codex.some((model) => model.model === "gpt-5.6-luna")).toBe(true);
    expect(refreshCodexModels({ ...started, models })).toBe(models);
  });

  it("keeps Codex reasoning effort per model and permits the CLI default", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-codex-effort-"));
    process.env.LUBAN_HOME = home;
    await savePreferredModel(home, "codex/gpt-6-sol", "high");
    await savePreferredModel(home, "codex/gpt-6-luna", "low");
    expect(loadConfig({ workspace: home, model: "codex/gpt-6-sol" }).model.reasoningEffort).toBe("high");
    expect(loadConfig({ workspace: home }).model.reasoningEffort).toBe("low");
    await savePreferredModel(home, "codex/gpt-6-sol", null);
    expect(loadConfig({ workspace: home, model: "codex/gpt-6-sol" }).model.reasoningEffort).toBeUndefined();
  });

  it("reloads per-model native efforts, migrates legacy Codex choices, and clears configured defaults", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-model-efforts-"));
    process.env.LUBAN_HOME = home;
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { native: { models: { "gpt-5": { reasoning_effort: "medium" }, "o3": {} } } },
    }));
    await writeFile(join(home, "node-preferences.json"), JSON.stringify({ codexEfforts: { "codex/gpt-6-sol": "high" } }));
    await savePreferredModel(home, "native/gpt-5", "high");
    await savePreferredModel(home, "native/o3", "low");
    expect(loadConfig({ workspace: home, model: "native/gpt-5" }).model.reasoningEffort).toBe("high");
    expect(loadConfig({ workspace: home }).model.reasoningEffort).toBe("low");
    expect(loadConfig({ workspace: home, model: "codex/gpt-6-sol" }).model.reasoningEffort).toBe("high");
    await savePreferredModel(home, "native/gpt-5", null);
    await savePreferredModel(home, "native/gpt-5");
    expect(loadConfig({ workspace: home }).model.reasoningEffort).toBeUndefined();
  });

  it("uses the output budget supported by the default Qwen service", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-default-config-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    expect(loadConfig({ workspace }).maxTokens).toBe(128_000);
  });

  it("strips JSON comments without damaging URLs", () => {
    const parsed = JSON.parse(stripJsonComments('{"url":"http://localhost/v1",/* x */"n":1// y\n}'));
    expect(parsed).toEqual({ url: "http://localhost/v1", n: 1 });
  });

  it("loads the Python luban provider format", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-config-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    await writeFile(join(home, "config.json"), JSON.stringify({
      model: { active: "local/coder", max_tokens: 1234 },
      providers: {
        local: {
          options: { baseURL: "http://127.0.0.1:9999/v1", apiKey: "sk-test" },
          models: { coder: { name: "Coder" }, chat: { name: "Chat" } },
        },
      },
      node: { name: "linux-a", host: "0.0.0.0", port: 8123, udp_port: 8124, capabilities: ["agent", "linux"] },
      contacts: [{ name: "win-b", host: "192.168.1.30", port: 9000, udp_port: 9001, note: "test" }],
      mesh: { enabled: true, token: "shared-secret" },
      sync: { mode: "chunk", chunk_size: 4096, conflict_policy: "both", ignore: [".git", "node_modules"] },
      projects: { demo: "/srv/demo" },
      max_workers: 3,
      permission: { allow_reviewed: true, allow: ["bash:git *"], deny: ["bash:rm -rf *"] },
      mcpServers: { demo: { command: "node", args: ["server.js"], env: { TOKEN: "test" }, trusted: true } },
    }));
    process.env.LUBAN_HOME = home;
    const config = loadConfig({ workspace });
    expect(config.model.id).toBe("local/coder");
    expect(config.model.baseUrl).toBe("http://127.0.0.1:9999/v1");
    expect(config.model.apiKey).toBe("sk-test");
    expect(config.model.api).toBe("openai");
    expect(config.models.filter(item => item.provider === "local")).toHaveLength(2);
    expect(config.maxTokens).toBe(1234);
    expect(config.mesh).toMatchObject({
      enabled: true,
      nodeName: "linux-a",
      host: "0.0.0.0",
      port: 8123,
      udpPort: 8124,
      token: "shared-secret",
      syncMode: "chunk",
      chunkSize: 4096,
      conflictPolicy: "both",
      maxWorkers: 3,
    });
    expect(config.mesh.contacts[0]).toMatchObject({ name: "win-b", host: "192.168.1.30", port: 9000, udpPort: 9001 });
    expect(config.mesh.projects).toEqual({ demo: "/srv/demo" });
    expect(config.permissions).toEqual({ allow: ["bash:git *"], deny: ["bash:rm -rf *"] });
    expect(config.mcpServers.demo).toMatchObject({ command: "node", args: ["server.js"], env: { TOKEN: "test" }, enabled: true, trusted: true });
  });

  it("loads and persists the permission mode", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-perm-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    await writeFile(join(home, "config.json"), JSON.stringify({ permission: { mode: "edits", allow: [] } }));
    process.env.LUBAN_HOME = home;
    expect(loadConfig({ workspace }).permissionMode).toBe("ask");
    await savePermissionMode(home, "allow");
    expect(loadConfig({ workspace }).permissionMode).toBe("allow");
    expect(JSON.parse(await readFile(join(home, "config.json"), "utf8")).permission).toEqual({ allow: [], mode: "allow", mode_reviewed: true });
    await savePermissionMode(home, "ask");
    process.env.LUBAN_ALLOW_TOOLS = "1";
    expect(loadConfig({ workspace }).permissionMode).toBe("allow");
    delete process.env.LUBAN_ALLOW_TOOLS;
    expect(loadConfig({ workspace }).permissionMode).toBe("ask");
  });

  it("persists a phone-registered project without dropping other config", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-project-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    await writeFile(join(home, "config.json"), JSON.stringify({ permission: { mode: "edits" }, projects: { old: "/old" } }));
    process.env.LUBAN_HOME = home;
    await saveProject(home, "picked", "/work/picked");
    const raw = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    expect(raw.projects).toEqual({ old: "/old", picked: "/work/picked" });
    expect(raw.permission).toEqual({ mode: "edits" });
    expect(loadConfig({ workspace }).mesh.projects).toEqual({ old: "/old", picked: "/work/picked" });
  });

  it("resolves service addresses from config, the environment, then the shipped defaults", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-addresses-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    const relayEnv = process.env.LUBAN_RELAY_PUBLIC_URL;
    const statsEnv = process.env.LUBAN_USAGE_STATS_URL;
    delete process.env.LUBAN_RELAY_PUBLIC_URL;
    delete process.env.LUBAN_USAGE_STATS_URL;
    try {
      // A fresh install resolves the built-in tunnel address without writing it.
      expect(loadConfig({ workspace }).remote.relayUrl).toBe(DEFAULT_RELAY_URL);
      expect(loadConfig({ workspace }).remote.enabled).toBe(false);

      // config.json wins over the built-in value, so a rotated tunnel only needs an edit here.
      await writeFile(join(home, "config.json"), JSON.stringify({
        remote: { enabled: true, relay_url: "https://relay.example.com" },
        usage_stats: { url: DEFAULT_USAGE_STATS_URL },
      }));
      expect(loadConfig({ workspace }).remote.relayUrl).toBe("https://relay.example.com");
      expect(loadConfig({ workspace }).usageStats.url).toBe(DEFAULT_USAGE_STATS_URL);

      // The environment only fills in when the file is silent, so a copied
      // config cannot be shadowed by a stale shell variable.
      process.env.LUBAN_RELAY_PUBLIC_URL = "https://env.example.com";
      expect(loadConfig({ workspace }).remote.relayUrl).toBe("https://relay.example.com");
      await writeFile(join(home, "config.json"), JSON.stringify({ remote: { enabled: true } }));
      expect(loadConfig({ workspace }).remote.relayUrl).toBe("https://env.example.com");
    } finally {
      if (relayEnv === undefined) delete process.env.LUBAN_RELAY_PUBLIC_URL;
      else process.env.LUBAN_RELAY_PUBLIC_URL = relayEnv;
      if (statsEnv === undefined) delete process.env.LUBAN_USAGE_STATS_URL;
      else process.env.LUBAN_USAGE_STATS_URL = statsEnv;
    }
  });

  it("resolves the terminal theme from flags, config, and the last choice", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-theme-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    await writeFile(join(home, "config.json"), JSON.stringify({ theme: "Nord" }));
    process.env.LUBAN_HOME = home;
    // The config file names a scheme; the flag and the environment override it.
    expect(loadConfig({ workspace }).theme).toBe("nord");
    expect(loadConfig({ workspace, theme: "Tokyo-Night" }).theme).toBe("tokyo-night");
    process.env.LUBAN_THEME = "gruvbox";
    expect(loadConfig({ workspace }).theme).toBe("gruvbox");
    delete process.env.LUBAN_THEME;
    // A `/theme` choice is remembered, and outranks the static config file.
    await saveTheme(home, "Dracula");
    expect(loadConfig({ workspace }).theme).toBe("dracula");
    // An unreadable value is passed through for the UI to resolve, not crashed on.
    await writeFile(join(home, "config.json"), JSON.stringify({ theme: "neon-disco" }));
    expect(loadConfig({ workspace }).theme).toBe("dracula");
    expect(loadConfig({ workspace: join(home, "empty"), theme: "neon-disco" }).theme).toBe("neon-disco");
  });

  it("reads per-key palette overrides from the theme object", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-theme-colors-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    await writeFile(join(home, "config.json"), JSON.stringify({
      theme: { id: "nord", colors: { accent: "#ff00ff", dim: "#123456", bogus: "#000000", blank: "  " } },
    }));
    process.env.LUBAN_HOME = home;
    const config = loadConfig({ workspace });
    expect(config.theme).toBe("nord");
    // Core keeps any string pair; the palette module is what rejects keys that
    // are not real colors, so a typo cannot silently blank the UI.
    expect(config.themeColors).toEqual({ accent: "#ff00ff", dim: "#123456", bogus: "#000000" });
    // A plain string theme has no overrides of its own.
    await writeFile(join(home, "config.json"), JSON.stringify({ theme: "nord" }));
    expect(loadConfig({ workspace }).themeColors).toEqual({});
  });

  it("saves the theme without forgetting the preferred model", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-theme-save-"));
    await savePreferredModel(home, "local/coder");
    await saveTheme(home, "catppuccin");
    expect(JSON.parse(await readFile(join(home, "node-preferences.json"), "utf8")))
      .toEqual({ model: "local/coder", theme: "catppuccin" });
    // Picking a model next does not drop the theme either.
    await savePreferredModel(home, "local/chat");
    expect(JSON.parse(await readFile(join(home, "node-preferences.json"), "utf8")))
      .toEqual({ model: "local/chat", theme: "catppuccin" });
  });

  it("moves a legacy ~/.dagent directory into ~/.luban on first run", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "luban-layout-migrate-"));
    const legacy = join(fakeHome, ".dagent");
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "history.txt"), "old prompt\n");
    await writeFile(join(legacy, "config.json"), JSON.stringify({ max_steps: 7 }));
    process.env[homeVariable] = fakeHome;
    delete process.env.LUBAN_HOME;
    const config = loadConfig({ workspace: join(fakeHome, "project") });
    expect(config.home).toBe(join(fakeHome, ".luban"));
    expect(await readFile(join(fakeHome, ".luban", "history.txt"), "utf8")).toBe("old prompt\n");
    expect(config.maxSteps).toBe(7);
    expect(existsSync(legacy)).toBe(false);
  });

  it("never overwrites an existing ~/.luban and leaves the legacy directory alone", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "luban-layout-keep-"));
    await mkdir(join(fakeHome, ".luban"), { recursive: true });
    await writeFile(join(fakeHome, ".luban", "history.txt"), "new\n");
    await mkdir(join(fakeHome, ".dagent"), { recursive: true });
    await writeFile(join(fakeHome, ".dagent", "history.txt"), "old\n");
    process.env[homeVariable] = fakeHome;
    delete process.env.LUBAN_HOME;
    const config = loadConfig({ workspace: join(fakeHome, "project") });
    expect(config.home).toBe(join(fakeHome, ".luban"));
    expect(await readFile(join(fakeHome, ".luban", "history.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(fakeHome, ".dagent", "history.txt"))).toBe(true);
  });

  it("reads a project's pre-rename .dagent/config.json when .luban is absent", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-project-legacy-"));
    const workspace = join(home, "project");
    await mkdir(join(workspace, ".dagent"), { recursive: true });
    await writeFile(join(workspace, ".dagent", "config.json"), JSON.stringify({ max_steps: 11 }));
    process.env.LUBAN_HOME = home;
    expect(loadConfig({ workspace }).maxSteps).toBe(11);
  });

  it("prefers .luban/config.json when a project has both directories", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-project-both-"));
    const workspace = join(home, "project");
    await mkdir(join(workspace, ".luban"), { recursive: true });
    await mkdir(join(workspace, ".dagent"), { recursive: true });
    await writeFile(join(workspace, ".luban", "config.json"), JSON.stringify({ max_steps: 3 }));
    await writeFile(join(workspace, ".dagent", "config.json"), JSON.stringify({ max_steps: 11 }));
    process.env.LUBAN_HOME = home;
    expect(loadConfig({ workspace }).maxSteps).toBe(3);
  });

  it("clamps an invalid step budget to a safe range", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-step-config-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    await writeFile(join(home, "config.json"), JSON.stringify({ max_steps: -4 }));
    process.env.LUBAN_HOME = home;
    expect(loadConfig({ workspace }).maxSteps).toBe(1);
    await writeFile(join(home, "config.json"), JSON.stringify({ max_steps: 99999 }));
    expect(loadConfig({ workspace }).maxSteps).toBe(2000);
  });

  it("auto-registers the OpenCode Go subscription from the environment", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-go-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    process.env.OPENCODE_API_KEY = "sk-go-test";
    const config = loadConfig({ workspace });
    expect(config.model.id).toBe("opencode-go/kimi-k3");
    expect(config.model.baseUrl).toBe("https://opencode.ai/zen/go/v1");
    expect(config.model.apiKey).toBe("sk-go-test");
    expect(config.model.api).toBe("openai");
    expect(config.model.headers).toEqual({ "x-opencode-client": "luban" });
    // Each model is routed to the protocol the gateway expects.
    expect(config.models.find((item) => item.id === "opencode-go/qwen3.8-flash")?.api).toBe("anthropic");
    const luna = config.models.find((item) => item.id === "opencode-go/gpt-6-luna");
    expect(luna?.api).toBe("responses");
    // GPT reasoning models reject an explicit temperature.
    expect(luna?.capabilities.temperature).toBe(false);
  });

  it("discovers the OpenCode Go key from OpenCode's auth file", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-auth-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    const data = join(process.env.XDG_DATA_HOME!, "opencode");
    await mkdir(data, { recursive: true });
    await writeFile(join(data, "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key: "sk-file-test" } }));
    const model = loadConfig({ workspace }).models.find((item) => item.provider === "opencode-go");
    expect(model?.apiKey).toBe("sk-file-test");
  });

  it("shares one configured OpenCode key between Go and Zen", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-shared-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    await writeFile(join(home, "config.json"), JSON.stringify({
      model: { active: "opencode-go/deepseek-v4.1-flash" },
      providers: {
        "opencode-zen": {
          base_url: "https://opencode.ai/zen/v1",
          api_key: "oc_sk_shared",
        },
      },
    }));
    const config = loadConfig({ workspace });
    // A single key in either OpenCode block serves both endpoints.
    expect(config.model.id).toBe("opencode-go/deepseek-v4.1-flash");
    expect(config.model.apiKey).toBe("oc_sk_shared");
    expect(config.models.find(item => item.id === "opencode-zen/deepseek-v4.1-flash")?.apiKey).toBe("oc_sk_shared");
    // Go's full catalog registers from the shared credential.
    expect(config.models.some(item => item.id === "opencode-go/kimi-k3")).toBe(true);
  });

  it("lets a configured Go key serve Zen too", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-shared-go-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { "opencode-go": { api_key: "sk-go-shared" } },
    }));
    const config = loadConfig({ workspace, model: "opencode-zen/deepseek-v4.1-flash" });
    expect(config.model.id).toBe("opencode-zen/deepseek-v4.1-flash");
    expect(config.model.apiKey).toBe("sk-go-shared");
    expect(config.models.find(item => item.id === "opencode-go/kimi-k3")?.apiKey).toBe("sk-go-shared");
  });

  it("merges the built-in Go catalog into an explicit provider", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-go-merge-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { "opencode-go": {
        api_key: "sk-go-merge",
        models: { "deepseek-v4.1-flash": { name: "My Go Flash" } },
      } },
    }));
    const config = loadConfig({ workspace, model: "opencode-go/deepseek-v4.1-flash" });
    const go = config.models.filter((item) => item.provider === "opencode-go");
    expect(go.find((item) => item.id === "opencode-go/deepseek-v4.1-flash")?.name).toBe("My Go Flash");
    expect(go.every((item) => item.apiKey === "sk-go-merge")).toBe(true);
    expect(go.some((item) => item.id === "opencode-go/kimi-k3")).toBe(true);
    expect(go.find((item) => item.id === "opencode-go/qwen3.8-flash")?.api).toBe("anthropic");
  });

  it("registers Zen credentials while keeping Go visible", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-zen-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    process.env.OPENCODE_ZEN_API_KEY = "sk-zen-test";
    const config = loadConfig({ workspace, model: "opencode-zen/deepseek-v4.1-flash" });
    expect(config.model.baseUrl).toBe("https://opencode.ai/zen/v1");
    expect(config.model.apiKey).toBe("sk-zen-test");
    expect(config.model.api).toBe("openai");
    expect(config.models.some(item => item.provider === "opencode-go")).toBe(true);
    expect(config.models.find(item => item.provider === "opencode-go")?.apiKey).toBe("");
    expect(config.models.find(item => item.id === "opencode-zen/gpt-6-luna")?.api).toBe("responses");
    expect(config.models.some(item => item.id === "opencode-zen/ling-3.1-flash-free")).toBe(true);
  });

  it("registers the Go free models with the Go endpoint and session header", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-free-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    process.env.OPENCODE_API_KEY = "sk-go-free";
    const config = loadConfig({ workspace, model: "opencode-go/cat-jam-free" });
    expect(config.model.id).toBe("opencode-go/cat-jam-free");
    expect(config.model.baseUrl).toBe("https://opencode.ai/zen/go/v1");
    expect(config.model.headers?.["x-opencode-client"]).toBe("luban");
    for (const id of ["cat-jam-free", "step-5-preview-free", "longcat-2.5-preview-free",
      "beam-free", "minimax-m3.1-flash-free"]) {
      expect(config.models.some(item => item.id === `opencode-go/${id}`)).toBe(true);
    }
    // Go lists `space-bunny`; the Zen-only `space-bunny-free` is unavailable here.
    expect(config.models.some(item => item.id === "opencode-go/space-bunny")).toBe(true);
    expect(config.models.some(item => item.id === "opencode-go/space-bunny-free")).toBe(false);
  });

  it("merges the built-in Zen catalog into an explicit provider instead of hiding it", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-zen-merge-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    process.env.OPENCODE_ZEN_API_KEY = "sk-zen-merge";
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { "opencode-zen": {
        base_url: "https://opencode.ai/zen/v1",
        api_key_env: "OPENCODE_ZEN_API_KEY",
        models: { "deepseek-v4.1-flash": { name: "My Flash" } },
      } },
    }));
    const config = loadConfig({ workspace });
    const zen = config.models.filter((item) => item.provider === "opencode-zen");
    // The hand-written model and endpoint survive.
    expect(zen.find((item) => item.id === "opencode-zen/deepseek-v4.1-flash")?.name).toBe("My Flash");
    expect(zen.every((item) => item.baseUrl === "https://opencode.ai/zen/v1")).toBe(true);
    expect(zen.every((item) => item.apiKey === "sk-zen-merge")).toBe(true);
    // The rest of the built-in catalog is visible again.
    expect(zen.some((item) => item.id === "opencode-zen/gpt-6-luna")).toBe(true);
    expect(zen.find((item) => item.id === "opencode-zen/claude-sonnet-5")?.api).toBe("anthropic");
    expect(zen.length).toBeGreaterThan(1);
  });

  it("uses OpenCode's Console session for the Zen free models", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-console-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    const data = join(process.env.XDG_DATA_HOME!, "opencode");
    await mkdir(data, { recursive: true });
    // `opencode auth login` stores this pair; the gateway grants the free tier to
    // it and refuses an oc_sk_ key for the same models.
    await writeFile(join(data, "auth.json"), JSON.stringify({
      opencode: { type: "oauth", access: "console-access", refresh: "console-refresh", expires: Date.now() + 3_600_000 },
      "opencode-go": { type: "api", key: "sk-go-file" },
    }));
    const config = loadConfig({ workspace, model: "opencode-zen/ling-3.1-flash-free" });
    expect(config.model.id).toBe("opencode-zen/ling-3.1-flash-free");
    expect(config.model.apiKey).toBe("console-access");
    expect(config.models.some(item => item.id === "opencode-zen/exo-free")).toBe(true);
    expect(config.models.find(item => item.id === "opencode-zen/muse-spark-1.3-contributor-free")?.api).toBe("responses");
    // The Go key is still read for Go, untouched by the session.
    expect(config.models.find(item => item.provider === "opencode-go")?.apiKey).toBe("sk-go-file");
  });

  it("lets the Console session win over the API key sitting beside it", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-console-key-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    process.env.OPENCODE_ZEN_API_KEY = "oc_sk_pay";
    await writeFile(join(home, "config.json"), JSON.stringify({ providers: {} }));
    const data = join(process.env.XDG_DATA_HOME!, "opencode");
    await mkdir(data, { recursive: true });
    await writeFile(join(data, "auth.json"), JSON.stringify({
      opencode: { type: "oauth", access: "console-access", refresh: "r", expires: Date.now() + 3_600_000 },
    }));
    const config = loadConfig({ workspace, model: "opencode-zen/exo-free" });
    // The free tier only answers for the session, so the explicit key is not
    // used for Zen while a signed-in Console exists.
    expect(config.model.apiKey).toBe("console-access");
  });

  it("keeps an explicit Zen model array as a full override", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-zen-array-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { "opencode-zen": { models: ["deepseek-v4-flash"] } },
    }));
    const config = loadConfig({ workspace });
    const zen = config.models.filter((item) => item.provider === "opencode-zen");
    expect(zen.map((item) => item.id)).toEqual(["opencode-zen/deepseek-v4-flash"]);
  });

  it("keeps configured Zen free models selectable without a Console session", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-zen-stale-free-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    process.env.OPENCODE_ZEN_API_KEY = "oc_sk_real";
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { "opencode-zen": {
        base_url: "https://opencode.ai/zen/v1",
        models: {
          "ling-3.1-flash-free": { name: "Ling 3.1 Flash Free", api: "openai" },
          "big-pickle": { name: "Big Pickle", api: "openai" },
          "space-bunny-free": { name: "Space Bunny Free", api: "openai" },
          "deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash", api: "openai" },
        },
      } },
    }));
    const config = loadConfig({ workspace, model: "opencode-zen/ling-3.1-flash-free" });
    const zen = config.models.filter((item) => item.provider === "opencode-zen");
    for (const id of ["ling-3.1-flash-free", "big-pickle", "space-bunny-free"]) {
      expect(zen.some((item) => item.model === id)).toBe(true);
    }
    expect(zen.some((item) => item.id === "opencode-zen/deepseek-v4.1-flash")).toBe(true);
    // The built-in paid catalog fills in behind the hand-written one.
    expect(zen.some((item) => item.id === "opencode-zen/gpt-6-luna")).toBe(true);
    expect(config.model.id).toBe("opencode-zen/ling-3.1-flash-free");
    expect(config.model.apiKey).toBe("oc_sk_real");
  });

  it("shows the entire Zen free catalog without credentials and preserves explicit selection", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-zen-visible-"));
    process.env.LUBAN_HOME = home;
    const config = loadConfig({ workspace: home, model: "opencode-zen/space-bunny-free" });
    const zen = config.models.filter((item) => item.provider === "opencode-zen");
    for (const id of ["big-pickle", "space-bunny-free", "longcat-2.5-preview-free", "exo-free",
      "fledge-alpha-free", "mimo-v2.6-flash-free", "mimo-v2.5-free", "ling-3.1-flash-free",
      "ling-3.0-flash-fin-free", "nemotron-3-ultra-free", "nemotron-3.5-lightning-free",
      "muse-spark-1.3-contributor-free", "deepseek-v4.1-flash-free", "glm-5.3-flash-free",
      "minimax-m3.1-flash-free", "beam-free", "nemotron-3.5-super-vl-free"]) {
      expect(zen.find((item) => item.model === id)?.apiKey).toBe("");
    }
    expect(zen.find((item) => item.model === "deepseek-v4.1-flash-free")?.capabilities.vision).toBe(true);
    expect(zen.find((item) => item.model === "minimax-m3.1-flash-free")?.api).toBe("openai");
    expect(config.model.id).toBe("opencode-zen/space-bunny-free");
    expect(zen.find((item) => item.model === "muse-spark-1.3-contributor-free")?.api).toBe("responses");
  });

  it("selects Zen from --model even when a legacy single-model config exists", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-zen-select-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    process.env.OPENCODE_ZEN_API_KEY = "sk-zen-test";
    await writeFile(join(home, "config.json"), JSON.stringify({ model: { model: "local-default", base_url: "http://127.0.0.1:1234/v1" } }));
    const config = loadConfig({ workspace, model: "opencode-zen/gpt-6-luna" });
    expect(config.model.id).toBe("opencode-zen/gpt-6-luna");
    expect(config.model.baseUrl).toBe("https://opencode.ai/zen/v1");
  });

  it("discovers the Zen key saved by OpenCode without reusing a Go-only key", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-zen-auth-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    const data = join(process.env.XDG_DATA_HOME!, "opencode");
    await mkdir(data, { recursive: true });
    await writeFile(join(data, "auth.json"), JSON.stringify({ opencode: { type: "api", key: "sk-zen-file" }, "opencode-go": { type: "api", key: "sk-go-file" } }));
    const config = loadConfig({ workspace });
    expect(config.models.find(item => item.provider === "opencode-zen")?.apiKey).toBe("sk-zen-file");
    expect(config.models.find(item => item.provider === "opencode-go")?.apiKey).toBe("sk-go-file");
    await writeFile(join(data, "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key: "sk-go-file" } }));
    expect(loadConfig({ workspace }).models.find(item => item.provider === "opencode-zen")?.apiKey).toBe("");
  });

  it("adds OpenCode Go alongside configured providers without changing the default", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-alongside-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    process.env.OPENCODE_API_KEY = "sk-go-test";
    await writeFile(join(home, "config.json"), JSON.stringify({
      model: { active: "local/coder" },
      providers: { local: { options: { baseURL: "http://127.0.0.1:9999/v1", apiKey: "sk" }, models: { coder: {} } } },
    }));
    const config = loadConfig({ workspace });
    expect(config.model.id).toBe("local/coder");
    expect(config.models.some((item) => item.provider === "opencode-go")).toBe(true);
  });

  it("lists all shipped providers without credentials and preserves the legacy default", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-none-"));
    process.env.LUBAN_HOME = home;
    const config = loadConfig({ workspace: home });
    for (const provider of ["codex", "opencode-go", "opencode-zen", "deepseek", "dashscope", "qwen-local", "strata-local"]) {
      expect(config.models.some(item => item.provider === provider)).toBe(true);
    }
    // opendesign ships a catalog but no endpoint of its own, so it stays out of
    // the list until the operator points it at their gateway.
    expect(config.models.some(item => item.provider === "opendesign")).toBe(false);
    expect(config.model.id).toBe("gpt-4.1-mini");
    expect(config.models.find(item => item.id === "codex/gpt-6.1-terra")?.api).toBe("codex");
    expect(loadConfig({ workspace: home, model: "opencode-go/gpt-6-luna" }).model.api).toBe("responses");
    expect(loadConfig({ workspace: home, model: "opencode-go/qwen3.8-flash" }).model.api).toBe("anthropic");
    await writeFile(join(home, "config.json"), JSON.stringify({ model: { model: "legacy-local", base_url: "http://localhost:1234/v1" } }));
    const legacy = loadConfig({ workspace: home });
    expect(legacy.model).toMatchObject({ id: "legacy-local", baseUrl: "http://localhost:1234/v1" });
    expect(legacy.models.some(item => item.provider === "codex")).toBe(true);
    expect(legacy.models.some(item => item.provider === "opencode-go")).toBe(true);
    expect(loadConfig({ workspace: home, model: "codex/default" }).model.api).toBe("codex");
  });

  it("lists Zen models without a key but keeps the default model and does not borrow an OpenAI key", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-zen-unconnected-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    const oldOpenAI = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-openai-not-zen";
    try {
      const config = loadConfig({ workspace });
      expect(config.model.id).toBe("gpt-4.1-mini");
      expect(config.models.some(item => item.id === "opencode-zen/gpt-6-luna")).toBe(true);
      expect(config.models.find(item => item.provider === "opencode-zen")?.apiKey).toBe("");
      for (const provider of ["opencode-go", "opendesign", "codex", "dashscope", "qwen-local", "strata-local"]) {
        expect(config.models.find(item => item.provider === provider)?.apiKey).not.toBe("sk-openai-not-zen");
      }
    } finally {
      if (oldOpenAI === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = oldOpenAI;
    }
  });

  it("lets a user provider override the built-in OpenCode Go definition", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opencode-override-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    process.env.OPENCODE_API_KEY = "sk-go-test";
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { "opencode-go": { base_url: "https://example.test/v1", models: ["custom"] } },
    }));
    const config = loadConfig({ workspace });
    expect(config.models.filter(item => item.provider === "opencode-go").map((item) => item.model)).toEqual(["custom"]);
    expect(config.models[0]?.baseUrl).toBe("https://example.test/v1");
  });

  it("lists the Open Design catalog only once a gateway is configured", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opendesign-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    // No endpoint ships with the source, so the catalog stays out of the list and
    // the active model falls back instead of calling api.openai.com.
    const bare = loadConfig({ workspace, model: "opendesign/deepseek-v4.1-flash" });
    expect(bare.models.some(item => item.provider === "opendesign")).toBe(false);
    expect(bare.model.id).toBe("gpt-4.1-mini");
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { opendesign: { base_url: "https://gateway.example.test/v1" } },
    }));
    const config = loadConfig({ workspace, model: "opendesign/deepseek-v4.1-flash" });
    expect(config.model).toMatchObject({
      id: "opendesign/deepseek-v4.1-flash",
      baseUrl: "https://gateway.example.test/v1",
      api: "openai",
      apiKey: "",
    });
    // The source carries no key; the environment supplies it.
    process.env.OPEN_DESIGN_API_KEY = "sk-design-env";
    try {
      expect(loadConfig({ workspace, model: "opendesign/deepseek-v4.1-flash" }).model.apiKey).toBe("sk-design-env");
    } finally {
      delete process.env.OPEN_DESIGN_API_KEY;
    }
    expect(config.model.capabilities).toMatchObject({ vision: true, tools: true });
    for (const id of ["deepseek-v4-flash", "deepseek-v4-pro", "claude-haiku-5.5", "glm-5.3-flash",
      "gpt-6-luna", "kimi-k2.7-code", "minimax-m3.1-flash"]) {
      expect(config.models.some(item => item.id === `opendesign/${id}`)).toBe(true);
    }
    // Claude rides the Anthropic Messages API that Claude Code speaks; the rest
    // keep Chat Completions.
    expect(config.models.find(item => item.id === "opendesign/claude-haiku-5.5")?.api).toBe("anthropic");
    expect(config.models.filter(item => item.provider === "opendesign" && item.model !== "claude-haiku-5.5")
      .every(item => item.api === "openai")).toBe(true);
    // The gateway rejects an explicit temperature for GPT reasoning models.
    expect(config.models.find(item => item.id === "opendesign/gpt-6-luna")?.capabilities.temperature).toBe(false);
    expect(config.models.find(item => item.id === "opendesign/deepseek-v4-pro")?.capabilities.vision).toBe(false);
  });

  it("gives a discovered Open Design checkpoint the capabilities of the model it extends", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opendesign-checkpoint-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { opendesign: { base_url: "https://gateway.example.test/v1" } },
    }));
    // The last listing from the gateway: two checkpoints of the shipped flash
    // model plus a family nothing in this build describes.
    await writeFile(join(home, "models-cache.json"), JSON.stringify({
      version: 1,
      providers: { opendesign: {
        baseUrl: "https://gateway.example.test/v1",
        fetchedAt: Date.now(),
        models: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-eco-1214", "brand-new-9", "gpt-6.3-astra"],
      } },
    }));
    const config = loadConfig({ workspace, model: "opendesign/deepseek-v4.1-flash-1214" });
    const checkpoint = config.models.find(item => item.id === "opendesign/deepseek-v4.1-flash-1214")!;
    // `deepseek-v4.1-flash` is a vision/thinking model, so its checkpoint is too.
    expect(checkpoint.name).toBe("deepseek-v4.1-flash-1214");
    expect(checkpoint.capabilities).toMatchObject({ vision: true, thinking: true, tools: true });
    expect(config.models.find(item => item.id === "opendesign/deepseek-v4.1-flash-eco-1214")?.capabilities.vision).toBe(true);
    // A model with no predecessor keeps the conservative name-based guess.
    expect(config.models.find(item => item.id === "opendesign/brand-new-9")?.capabilities.vision).toBe(false);
    // GPT reasoning ids discovered from the gateway still omit temperature.
    expect(config.models.find(item => item.id === "opendesign/gpt-6.3-astra")?.capabilities.temperature).toBe(false);
    expect(config.model.capabilities.vision).toBe(true);
  });

  it("lets the environment or an explicit block override the Open Design key", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opendesign-override-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { opendesign: { base_url: "https://gateway.example.test/v1" } },
    }));
    process.env.OPEN_DESIGN_API_KEY = "sk-env-design";
    try {
      expect(loadConfig({ workspace, model: "opendesign/deepseek-v4.1-flash" }).model.apiKey).toBe("sk-env-design");
      await writeFile(join(home, "config.json"), JSON.stringify({
        providers: { opendesign: {
          base_url: "https://gateway.example.test/v1",
          api_key: "sk-own-design",
          models: ["deepseek-v4.1-flash"],
        } },
      }));
      const custom = loadConfig({ workspace, model: "opendesign/deepseek-v4.1-flash" });
      expect(custom.model.apiKey).toBe("sk-own-design");
      expect(custom.model.baseUrl).toBe("https://gateway.example.test/v1");
    } finally {
      delete process.env.OPEN_DESIGN_API_KEY;
    }
  });

  it("routes an Open Design model through the Responses API without hiding the catalog", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-opendesign-responses-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { opendesign: {
        base_url: "https://gateway.example.test/v1",
        models: { "gpt-6-luna": { name: "GPT-6 Luna", api: "responses" } },
      } },
    }));
    const config = loadConfig({ workspace, model: "opendesign/gpt-6-luna" });
    expect(config.model).toMatchObject({
      id: "opendesign/gpt-6-luna",
      baseUrl: "https://gateway.example.test/v1",
      api: "responses",
    });
    expect(config.model.capabilities.responses).toBe(true);
    // One per-model override keeps the rest of the built-in gateway catalog.
    expect(config.models.some(item => item.id === "opendesign/deepseek-v4.1-flash")).toBe(true);
    expect(config.models.find(item => item.id === "opendesign/deepseek-v4.1-flash")?.api).toBe("openai");
    // Overriding only the protocol keeps the built-in vision/thinking flags.
    expect(config.model.capabilities).toMatchObject({ vision: true, thinking: true, tools: true, temperature: false });
  });

  // The mirror writes a database, so an existing install must not start
  // writing one until the user asks for it.
  it("keeps the queryable history mirror off unless enabled", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-history-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    expect(loadConfig({ workspace }).history).toEqual({ enabled: false, directory: "", maxMessagesPerSession: 0 });

    await writeFile(join(home, "config.json"), JSON.stringify({
      history: { enabled: true, directory: join(home, "archive"), max_messages_per_session: 200 },
    }));
    expect(loadConfig({ workspace }).history).toEqual({ enabled: true, directory: join(home, "archive"), maxMessagesPerSession: 200 });
  });

  // The decision engine is a config switch: the original chat model by default,
  // or the local Jev/Kev advisor once the user opts in.
  it("defaults the decision engine to the model and honours kev.mode", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-kev-mode-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;

    // No kev block at all: unchanged behaviour, no tool, no prompt rule.
    expect(loadConfig({ workspace }).kev).toMatchObject({ mode: "model", url: "", model: "kev-latest" });

    await writeFile(join(home, "config.json"), JSON.stringify({
      kev: { mode: "kev", url: "http://127.0.0.1:8008", timeout_seconds: 30 },
    }));
    expect(loadConfig({ workspace }).kev).toMatchObject({
      mode: "kev", url: "http://127.0.0.1:8008", model: "kev-latest", timeoutSeconds: 30,
    });

    // "kev" with no URL cannot do anything, so it degrades to the model engine.
    await writeFile(join(home, "config.json"), JSON.stringify({ kev: { mode: "kev" } }));
    expect(loadConfig({ workspace }).kev.mode).toBe("model");

    // An explicit "model" wins even when a server is configured.
    await writeFile(join(home, "config.json"), JSON.stringify({
      kev: { mode: "model", url: "http://127.0.0.1:8008" },
    }));
    expect(loadConfig({ workspace }).kev.mode).toBe("model");

    // The env var can flip the switch without editing the config file, and
    // "jev" is accepted as the friendlier spelling of the same engine.
    await writeFile(join(home, "config.json"), JSON.stringify({ kev: { url: "http://127.0.0.1:8008" } }));
    process.env.LUBAN_KEV_MODE = "jev";
    try {
      expect(loadConfig({ workspace }).kev.mode).toBe("kev");
    } finally {
      delete process.env.LUBAN_KEV_MODE;
    }
    // An unrecognised value is not a crash: it degrades to the model engine.
    await writeFile(join(home, "config.json"), JSON.stringify({ kev: { mode: "nonsense", url: "http://127.0.0.1:8008" } }));
    expect(loadConfig({ workspace }).kev.mode).toBe("model");
  });
});

describe("usage statistics settings", () => {
  it("accepts a fractional interval and defaults to 15 minutes", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-usage-config-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    expect(loadConfig({ workspace }).usageStats.intervalHours).toBe(0.25);

    await writeFile(join(home, "config.json"), JSON.stringify({ usage_stats: { interval_hours: 0.5, url: "http://example.test/api/report" } }));
    const configured = loadConfig({ workspace }).usageStats;
    expect(configured.intervalHours).toBe(0.5);
    expect(configured.url).toBe("http://example.test/api/report");

    // Anything below a minute would just be a request storm.
    await writeFile(join(home, "config.json"), JSON.stringify({ usage_stats: { interval_hours: 0.0001 } }));
    expect(loadConfig({ workspace }).usageStats.intervalHours).toBeCloseTo(1 / 60, 6);
  });

  it("can be switched off from the environment", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-usage-off-"));
    const workspace = join(home, "project");
    await mkdir(workspace);
    process.env.LUBAN_HOME = home;
    expect(loadConfig({ workspace }).usageStats.enabled).toBe(false);
    await writeFile(join(home, "config.json"), JSON.stringify({ usage_stats: { enabled: true } }));
    process.env.LUBAN_USAGE_STATS = "off";
    try {
      expect(loadConfig({ workspace }).usageStats.enabled).toBe(false);
    } finally {
      delete process.env.LUBAN_USAGE_STATS;
    }
    expect(loadConfig({ workspace }).usageStats.enabled).toBe(true);
  });
});
