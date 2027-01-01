import { constants, copyFileSync, linkSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { applyEdits, parseTree, type Edit, type Node, type ParseError } from "jsonc-parser";
import { globalConfigForUpdate, record } from "./config-file.js";
import { withImmediateFileLock } from "./session-lock.js";

/**
 * Portable starter configuration for a fresh install.
 *
 * This is the author's working setup with everything machine- or account-bound
 * removed: no API keys, custom gateways, LAN peers, relay URLs or project paths.
 * Provider catalogs stay built in, so omitting `providers` keeps them current
 * instead of freezing today's model lists in every new install.
 *
 * The active model is a credential-free OpenCode Zen free tier model, so a fresh
 * install can send a first message before the user configures any key.
 */
export const STARTER_CONFIG = {
  computer: { enabled: false },
  node: {
    host: "0.0.0.0",
    port: 17890,
    udp_port: 7891,
  },
  model: {
    active: "opencode-zen/deepseek-v4.1-flash-free",
    codex_mode: "native",
    max_tokens: 128000,
    temperature: 0.2,
    top_p: 1,
    top_k: 0,
    timeout: 300,
    thinking_timeout: 600,
    max_retries: 5,
    context_window: 262144,
    max_history_messages: 60,
    reasoning_effort: "xhigh",
  },
  sync: {
    mode: "auto",
    chunk_size: 65536,
    ignore: [
      ".git",
      ".luban",
      ".dagent",
      "__pycache__",
      ".pytest_cache",
      ".ruff_cache",
      ".mypy_cache",
      ".venv",
      "venv",
      "node_modules",
      "target",
      "*.pyc",
      "*.pyo",
      ".DS_Store",
      "*.log",
    ],
    conflict_policy: "auto",
  },
  sandbox: {
    mode: "soft",
    ask_outside_workspace: false,
    ask_outside_shell: false,
  },
  interaction_log: { enabled: false },
  usage_stats: { enabled: false },
  mesh: { enabled: false },
  contacts: [],
  projects: {},
  remote: {
    enabled: false,
    host: "127.0.0.1",
    port: 0,
  },
  kev: {
    mode: "model",
    url: "",
    timeout_seconds: 120,
  },
  max_workers: 12,
  max_steps: 1000,
  permission: {
    mode: "ask",
    allow_all_commands: false,
    terminal_allow_all_commands: false,
    share_with_phone: false,
    phone_allow_all_commands: false,
    daemon_trusted_model_url: "",
  },
} as const;

export function starterConfigSource(): string {
  return `${JSON.stringify(STARTER_CONFIG, null, 2)}\n`;
}

type JsonObject = Record<string, unknown>;

// Alternate spellings understood by loadConfig. A new canonical key would
// shadow the user's setting, including false/zero and legacy object blocks.
const aliases: Record<string, string[]> = {
  usage_stats: ["usageStats"],
  "node.udp_port": ["udpPort"],
  "model.thinking_timeout": ["thinkingTimeout"],
  "model.max_retries": ["maxRetries"],
  "model.context_window": ["contextWindow"],
  "model.max_history_messages": ["maxHistoryMessages"],
  "model.reasoning_effort": ["reasoningEffort"],
  "sync.chunk_size": ["chunkSize"],
  "sync.conflict_policy": ["conflictPolicy"],
  "kev.mode": ["decision_engine", "decisionEngine"],
  "kev.url": ["base_url", "baseUrl"],
  "kev.timeout_seconds": ["timeout", "timeoutSeconds"],
};

function upgradeDefaults(config: JsonObject): JsonObject {
  const model: JsonObject = { ...STARTER_CONFIG.model };
  const previous = record(config.model);
  // A legacy single-model setup or the first configured provider already
  // determines the destination. Never pin that user to the starter cloud.
  if (Object.keys(record(config.providers)).length || ["model", "provider", "base_url", "baseURL", "api_key", "apiKey", "api_key_env", "apiKeyEnv"]
    .some(key => Object.hasOwn(previous, key))) delete model.active;
  const permission: JsonObject = { ...STARTER_CONFIG.permission };
  // A stranded review bit plus a newly inserted "ask" would validate a
  // previously inactive share_with_phone grant. Only a human can confirm it.
  if (record(config.permission).mode_reviewed === true) delete permission.mode;
  return { ...STARTER_CONFIG, model, permission };
}

/** Edit only the ends of objects. Re-serializing the whole file would lose
 * comments and round large numeric IDs belonging to third-party settings. */
function completeConfig(source: string, config: JsonObject): string {
  const errors: ParseError[] = [];
  const root = parseTree(source, errors);
  if (errors.length || root?.type !== "object") throw new Error("invalid config.json");
  const edits: Edit[] = [];
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const unit = source.match(/\n([ \t]{1,8})"/u)?.[1] ?? "  ";
  function visit(node: Node, defaults: JsonObject, prefix: string, indent: string): void {
    const fields = new Map<string, Node>();
    for (const property of node.children ?? []) {
      const [name, value] = property.children!;
      fields.set(name.value, value);
    }
    const missing: JsonObject = {};
    for (const [key, value] of Object.entries(defaults)) {
      const path = prefix + key;
      const name = [key, ...aliases[path] ?? []].find(candidate => fields.has(candidate));
      if (name === undefined) {
        missing[key] = value;
      } else if (fields.get(name)!.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
        visit(fields.get(name)!, value as JsonObject, `${path}.`, indent + unit);
      }
    }
    if (!Object.keys(missing).length) return;
    const last = node.children?.at(-1);
    const offset = last ? last.offset + last.length : node.offset + 1;
    const end = node.offset + node.length - 1;
    const comments = source.slice(offset, end).trimEnd();
    const body = JSON.stringify(missing, null, unit).split("\n").slice(1, -1).map(line => indent + line).join(eol);
    edits.push({ offset, length: end - offset, content: `${last ? "," : ""}${comments}${eol}${body}${eol}${indent}` });
  }
  visit(root, upgradeDefaults(config), "", "");
  return applyEdits(source, edits);
}

/** Best effort: seed once, then fill gaps without replacing user choices.
 * A failed upgrade must not stop startup or overwrite a concurrent save. */
export function ensureStarterConfig(home: string): "created" | "updated" | "exists" | "failed" {
  const path = join(home, "config.json");
  let temporary: string | undefined;
  try {
    const { config, source } = globalConfigForUpdate(path);
    const next = source === undefined ? starterConfigSource() : completeConfig(source, config);
    if (next === source) return "exists";
    mkdirSync(home, { recursive: true, mode: 0o700 });
    temporary = join(home, `.config-${process.pid}-${randomUUID()}.tmp`);
    writeFileSync(temporary, next, { mode: 0o600, flag: "wx" });
    if (source !== undefined) {
      return withImmediateFileLock(path, () => {
        // Revalidate both the bytes and grant safety after taking the lock.
        if (globalConfigForUpdate(path).source !== source) return "failed";
        renameSync(temporary!, path);
        return "updated";
      });
    }
    try {
      // link() fails when another process won the first-run race, so an
      // existing config is never replaced by the template.
      linkSync(temporary, path);
      return "created";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
      // Some Windows/FAT/network mounts have no hard links: copy with an
      // exclusive flag, which still refuses to replace an existing config.
      try {
        copyFileSync(temporary, path, constants.COPYFILE_EXCL);
        return "created";
      } catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code === "EEXIST") return "exists";
        throw copyError;
      }
    }
  } catch {
    return "failed";
  } finally {
    if (temporary) {
      try { unlinkSync(temporary); } catch { /* already renamed or never created */ }
    }
  }
}
