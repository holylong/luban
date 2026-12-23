import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BUILTIN_PROVIDER_NAMES, loadConfig } from "./config.js";
import { stripJsonComments } from "./json-comments.js";
import { discoverProviderModels, pruneConfiguredModels, readModelsCache, recordProviderModels, type ProviderEndpoint } from "./model-catalog.js";
import { saveProviderKey } from "./provider-auth.js";

export type ProviderProtocol = "openai" | "anthropic" | "responses";

export interface NewProviderInput {
  name: string;
  baseUrl: string;
  /** Defaults to the OpenAI-compatible protocol. */
  api?: ProviderProtocol;
  /** Optional: saved to provider-auth.json, never to config.json. */
  apiKey?: string;
  /** Optional: when the endpoint answers /models, its listing wins instead. */
  models?: string[];
}

export interface NewProviderResult {
  provider: string;
  /** The model ids now available for the provider. */
  models: string[];
  /** True when the endpoint answered /models and its listing became the catalog. */
  discovered: boolean;
  /** Set when discovery failed or listed nothing; the provider is still saved. */
  warning?: string;
}

export interface AddProviderOptions {
  /** Project directory used to check for a conflicting project provider. */
  workspace?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: number;
}

export function validProviderName(name: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)
    && name.length <= 48
    && !["__proto__", "constructor", "prototype"].includes(name);
}

function protocol(value: unknown): ProviderProtocol {
  return value === "anthropic" || value === "responses" ? value : "openai";
}

function readObject(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(readFileSync(file, "utf8")));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function providerNames(config: Record<string, unknown> | undefined): string[] {
  const providers = config?.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return [];
  return Object.keys(providers);
}

/**
 * Add one provider from the console: validate the block, keep the key in
 * provider-auth.json (0600), write the config block, and ask the endpoint for
 * its `/models` listing right away. Model names are optional — the listing is
 * the default, and hand-typed ids are kept only when the listing confirms them.
 */
export async function addProvider(home: string, input: NewProviderInput, options: AddProviderOptions = {}): Promise<NewProviderResult> {
  const name = input.name.trim();
  if (!validProviderName(name)) {
    throw new Error("服务商名称只能包含字母、数字、连字符和下划线，以字母或数字开头，且不超过 48 个字符。");
  }
  if ((BUILTIN_PROVIDER_NAMES as readonly string[]).includes(name.toLowerCase())) {
    throw new Error(`“${name}” 是 luban 内置服务商，请换一个名称。`);
  }
  const baseUrl = input.baseUrl.trim();
  let address: URL;
  try {
    address = new URL(baseUrl);
  } catch {
    throw new Error("请填写完整的接口地址，例如 https://api.example.com/v1。");
  }
  if (address.protocol !== "http:" && address.protocol !== "https:") {
    throw new Error("接口地址必须以 http:// 或 https:// 开头。");
  }
  const api = protocol(input.api);
  const apiKey = (input.apiKey ?? "").trim();
  if (apiKey && /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(apiKey)) {
    throw new Error("API Key 不能包含控制字符。");
  }
  const configured = [...new Set((input.models ?? []).map(id => id.trim()).filter(Boolean))];

  const workspace = options.workspace ?? process.cwd();
  const globalFile = join(home, "config.json");
  const globalConfig = readObject(globalFile);
  const projectFile = existsSync(join(workspace, ".luban", "config.json"))
    ? join(workspace, ".luban", "config.json")
    : join(workspace, ".dagent", "config.json");
  const projectConfig = readObject(projectFile);
  const taken = new Set([...providerNames(globalConfig), ...providerNames(projectConfig)].map(key => key.toLowerCase()));
  if (taken.has(name.toLowerCase())) {
    throw new Error(`服务商“${name}”已存在，请换一个名称。`);
  }

  // Ask the endpoint first: the stored block reflects what it actually serves,
  // so a provider saved from the console needs no model names at all.
  let listed: string[] | undefined;
  let warning: string | undefined;
  const endpoint: ProviderEndpoint = { provider: name, baseUrl, apiKey, api };
  try {
    const found = await discoverProviderModels(endpoint, { fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs });
    if (found.length) listed = found;
    else warning = "服务商 /models 没有返回可用的对话模型";
  } catch (error) {
    warning = `获取模型列表失败：${error instanceof Error ? error.message : String(error)}`;
  }
  const models = listed ?? configured;

  const existing = globalConfig ?? {};
  const providers = existing.providers && typeof existing.providers === "object" && !Array.isArray(existing.providers)
    ? existing.providers as Record<string, unknown> : {};
  const block: Record<string, unknown> = {
    base_url: baseUrl,
    ...(api === "openai" ? {} : { api }),
    ...(models.length ? { models } : {}),
  };
  const next = { ...existing, providers: { ...providers, [name]: block } };
  if (apiKey) await saveProviderKey(home, name, apiKey);
  await mkdir(home, { recursive: true });
  const temporary = `${globalFile}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await rename(temporary, globalFile);

  if (listed) {
    recordProviderModels(home, name, baseUrl, listed, options.now);
    // Hand-typed ids the endpoint no longer serves are dropped from the config
    // block, exactly like the startup refresh prunes stale configured models.
    if (configured.length) {
      const fresh = loadConfig({ workspace, home });
      pruneConfiguredModels(home, fresh.models, readModelsCache(home));
    }
  }
  if (!listed && configured.length) {
    warning = `${warning ?? "未获取到模型列表"}；已保留手填的 ${configured.length} 个模型名`;
  }
  return { provider: name, models, discovered: Boolean(listed), ...(warning ? { warning } : {}) };
}
