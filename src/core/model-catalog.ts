/**
 * Discover the models each provider currently serves.
 *
 * The shipped catalogs in `config.ts` are a snapshot: a model released after a
 * luban build existed only after the next release. Every OpenAI-compatible
 * provider (and Anthropic, and the OpenCode gateways) exposes the models it
 * serves on `/models`, so the agent asks them at startup, keeps the answer in
 * `~/.luban/models-cache.json`, and lists whatever is new next to the built-in
 * catalog. Nothing here is allowed to interfere with a run: a provider that
 * times out, rejects the key or is offline keeps its previous entry, and the
 * whole refresh is a background promise nobody awaits.
 */
import { canContactModel, providerAddress } from "./model-consent.js";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LubanConfig, ModelCapabilities, ModelRef } from "./types.js";
import { stripJsonComments } from "./json-comments.js";

/** One provider's last successful listing. */
export interface DiscoveredProvider {
  /** Endpoint the list came from, so a moved provider is re-fetched at once. */
  baseUrl: string;
  fetchedAt: number;
  models: string[];
  /** True when MAX_MODELS cut the answer: pruning would delete valid models. */
  truncated?: boolean;
}

export interface ModelsCache {
  version: 1;
  providers: Record<string, DiscoveredProvider>;
}

/** Refresh interval: startup is the trigger, but a busy day should not spam it. */
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 4_000;
/** A gateway that lists 400 models is listing its whole account, not chat models. */
const MAX_MODELS = 200;

export function modelsCachePath(home: string): string {
  return join(home, "models-cache.json");
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Tolerant read: a hand-edited or half-written cache behaves like an empty one. */
export function readModelsCache(home: string): ModelsCache {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(modelsCachePath(home), "utf8"));
  } catch {
    return { version: 1, providers: {} };
  }
  const providers: Record<string, DiscoveredProvider> = {};
  for (const [name, value] of Object.entries(object(object(raw).providers))) {
    const entry = object(value);
    const models = Array.isArray(entry.models) ? entry.models.filter((id): id is string => typeof id === "string" && Boolean(id)) : [];
    if (!models.length) continue;
    providers[name] = {
      baseUrl: typeof entry.baseUrl === "string" ? entry.baseUrl : "",
      fetchedAt: typeof entry.fetchedAt === "number" ? entry.fetchedAt : 0,
      models,
      ...(entry.truncated === true ? { truncated: true } : {}),
    };
  }
  return { version: 1, providers };
}

/** Write through a temporary file: a reader never sees a partial cache. */
export function writeModelsCache(home: string, cache: ModelsCache): void {
  const file = modelsCachePath(home);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } catch {
    // A read-only home keeps the refresh in memory; the next run tries again.
  }
}

/**
 * `base_url` is written the way the chat call needs it — DeepSeek's points at
 * `/chat/completions`, others end in `/v1` — so the listing URL is derived from
 * whatever shape the config uses.
 */
export function modelsEndpoint(baseUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  url.search = "";
  url.hash = "";
  let path = url.pathname.replace(/\/+$/u, "");
  for (const suffix of ["/chat/completions", "/completions", "/responses", "/messages"]) {
    if (path.endsWith(suffix)) {
      path = path.slice(0, -suffix.length);
      break;
    }
  }
  url.pathname = `${path}/models`;
  return url.toString();
}

/**
 * `/models` also lists embeddings, speech and image models, and a handful of
 * names every provider keeps for backward compatibility. Chat is what this
 * picker offers, so everything else is dropped rather than shown as a model
 * that would fail on the first message.
 */
export function chatModelId(id: string): boolean {
  const name = id.trim().toLowerCase();
  if (!name || name.length > 96 || name.startsWith("ft:")) return false;
  return !/(?:embed|whisper|tts|dall-?e|moderation|rerank|speech|transcrib|image|sora|audio|realtime|ocr|guard|safety|babbage|davinci|curie|-ada$)/u.test(name);
}

export interface ProviderEndpoint {
  provider: string;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  /** Set for Anthropic-protocol gateways; only changes the hint headers. */
  api?: ModelRef["api"];
}

function loopback(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * One endpoint per provider, taken from the first model that resolved a base
 * URL. A provider without an endpoint, or without a key and not on this
 * machine, is skipped: its listing would only produce a 401.
 */
export function usableEndpoints(endpointsIn: ProviderEndpoint[]): ProviderEndpoint[] {
  const endpoints = new Map<string, ProviderEndpoint>();
  for (const endpoint of endpointsIn) {
    if (endpoints.has(endpoint.provider) || endpoint.api === "codex") continue;
    if (!modelsEndpoint(endpoint.baseUrl) || (!endpoint.apiKey && !loopback(endpoint.baseUrl))) continue;
    endpoints.set(endpoint.provider, endpoint);
  }
  return [...endpoints.values()];
}

export function providerEndpoints(models: ModelRef[]): ProviderEndpoint[] {
  return usableEndpoints(models.map(model => ({
    provider: model.provider, baseUrl: model.baseUrl, apiKey: model.apiKey,
    ...(model.headers ? { headers: model.headers } : {}), api: model.api,
  })));
}

export interface DiscoverOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function discoverProviderModels(endpoint: ProviderEndpoint, options: DiscoverOptions = {}): Promise<string[]> {
  providerAddress(endpoint.baseUrl);
  const url = modelsEndpoint(endpoint.baseUrl);
  if (!url) throw new Error(`${endpoint.provider}: no usable base URL`);
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = { accept: "application/json", ...endpoint.headers };
  if (endpoint.apiKey) {
    // OpenAI-compatible servers read the bearer token, Anthropic its own header;
    // both are sent so one code path serves either protocol.
    headers.authorization = `Bearer ${endpoint.apiKey}`;
    headers["x-api-key"] = endpoint.apiKey;
    headers["anthropic-version"] = "2023-06-01";
  }
  const response = await fetchImpl(url, {
    method: "GET", headers, redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${endpoint.provider}: HTTP ${response.status}`);
  const payload = object(await response.json());
  const listed = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : [];
  const ids: string[] = [];
  for (const value of listed) {
    const id = typeof value === "string" ? value : typeof object(value).id === "string" ? object(value).id as string : "";
    if (chatModelId(id) && !ids.includes(id)) ids.push(id);
    if (ids.length >= MAX_MODELS) break;
  }
  return ids;
}

export interface RefreshOptions extends DiscoverOptions {
  home?: string;
  now?: number;
  /** Ignore the TTL (used by an explicit refresh from the UI). */
  force?: boolean;
  ttlMs?: number;
}

const inflight = new Map<string, Promise<ModelsCache>>();

/**
 * Refresh every provider that is due, merge the answers into the cache and
 * return it. Never rejects: a provider that fails keeps its previous entry.
 */
export function refreshModelCatalog(config: LubanConfig, options: RefreshOptions = {}): Promise<ModelsCache> {
  const home = options.home ?? config.home;
  // One refresh per home at a time: the TUI, the web server and the desktop
  // backend all start in the same process tree and would otherwise race.
  const running = inflight.get(home);
  if (running && !options.force) return running;
  const task = refreshOnce(config, home, options);
  inflight.set(home, task);
  void task.finally(() => { if (inflight.get(home) === task) inflight.delete(home); });
  return task;
}

async function refreshOnce(config: LubanConfig, home: string, options: RefreshOptions): Promise<ModelsCache> {
  const now = options.now ?? Date.now();
  const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
  const cache = readModelsCache(home);
  // Model-derived endpoints win over block-only ones: they carry per-model
  // headers and protocol. Blocks that list no models yet still get asked, so a
  // hand-written `{ base_url, api_key }` provider discovers its catalog.
  const endpoints = usableEndpoints([...providerEndpoints(config.models), ...(config.providerEndpoints ?? [])]);
  const due = endpoints.filter((endpoint) => {
    if (!canContactModel(config, endpoint)) return false;
    if (options.force) return true;
    const known = cache.providers[endpoint.provider];
    return !known || known.baseUrl !== endpoint.baseUrl || now - known.fetchedAt >= ttl;
  });
  if (!due.length) {
    // A fresh cache from the previous run is still the provider's last answer;
    // use it to clean a config written before this feature existed.
    pruneConfiguredModels(home, config.models, cache);
    return cache;
  }
  const settled = await Promise.allSettled(due.map(endpoint => discoverProviderModels(endpoint, options)));
  let changed = false;
  settled.forEach((result, index) => {
    if (result.status !== "fulfilled") return;
    const endpoint = due[index]!;
    cache.providers[endpoint.provider] = {
      baseUrl: endpoint.baseUrl,
      fetchedAt: now,
      models: result.value,
      ...(result.value.length >= MAX_MODELS ? { truncated: true } : {}),
    };
    changed = true;
  });
  if (changed) writeModelsCache(home, cache);
  // The provider's own listing is authoritative: drop configured ids it no
  // longer serves. A failed or truncated listing keeps the cache entry and the
  // config untouched.
  pruneConfiguredModels(home, config.models, cache);
  return cache;
}

/**
 * Store one provider's listing in the cache. Used right after a provider is
 * added from the console, so the very next `loadConfig` lists its models even
 * when the config block carries no `models` key at all.
 */
export function recordProviderModels(home: string, provider: string, baseUrl: string, models: string[], now = Date.now()): ModelsCache {
  const cache = readModelsCache(home);
  cache.providers[provider] = {
    baseUrl, fetchedAt: now, models,
    ...(models.length >= MAX_MODELS ? { truncated: true } : {}),
  };
  writeModelsCache(home, cache);
  return cache;
}

/** Fire and forget: startup asks the providers without delaying anything. */
export function startModelCatalogRefresh(config: LubanConfig, options: RefreshOptions = {}): void {
  void refreshModelCatalog(config, options).catch(() => {});
}

/**
 * Capability guess for a model the provider listed but the catalog does not
 * describe. The template's settings (base URL, key, headers, protocol) are
 * inherited so the new entry is immediately usable; only the modality flags
 * are inferred from the name, the same way `collectModels` does it.
 */
function discoveredCapabilities(template: ModelRef, id: string): ModelCapabilities {
  const name = `${template.provider} ${id}`;
  const reasoning = /^(?:gpt-[56]|o[134])(?:[-.]|$)/u.test(id);
  return {
    vision: /vision|gpt-4o|gpt-4\.1|claude.*(?:sonnet|opus)|gemini.*(?:pro|flash)|qwen.*vl/u.test(name),
    thinking: /qwen|deepseek|claude|thinking|reason/u.test(name),
    tools: true,
    responses: template.api === "responses",
    ...(reasoning ? { temperature: false } : {}),
  };
}

/**
 * The entry a longer id extends: `deepseek-v4.1-flash-1214` is the shipped
 * `deepseek-v4.1-flash` plus a release suffix, and a gateway's `-free` variant
 * extends the paid id. Requiring a separator boundary keeps `gpt-6-luna2` from
 * claiming `gpt-6-luna`, and the longest match wins so `-eco-1214` inherits
 * from `-eco` rather than the base id.
 */
export function prefixSibling<T extends { provider: string; model: string }>(
  provider: string, id: string, models: T[],
): T | undefined {
  let best: T | undefined;
  for (const candidate of models) {
    if (candidate.provider !== provider || candidate.model.length >= id.length || !id.startsWith(candidate.model)) continue;
    const boundary = id[candidate.model.length];
    if (boundary !== "-" && boundary !== "." && boundary !== "_") continue;
    if (!best || candidate.model.length > best.model.length) best = candidate;
  }
  return best;
}

function discoveredModel(template: ModelRef, id: string, siblings: ModelRef[]): ModelRef {
  // A model nobody described yet still inherits everything its predecessor
  // declared; only a genuinely new family falls back to guessing from the name.
  const sibling = prefixSibling(template.provider, id, siblings);
  return {
    ...template,
    id: `${template.provider}/${id}`.toLowerCase(),
    model: id,
    name: id,
    ...(sibling ? { api: sibling.api } : {}),
    capabilities: sibling ? { ...sibling.capabilities } : discoveredCapabilities(template, id),
  };
}

/** Cache entries whose endpoint still matches the catalog they describe. */
function matchedEntries(models: ModelRef[], cache: ModelsCache): Map<string, DiscoveredProvider> {
  const endpoints = new Map<string, string>();
  for (const model of models) {
    if (endpoints.has(model.provider) || !model.baseUrl) continue;
    const endpoint = modelsEndpoint(model.baseUrl);
    if (endpoint) endpoints.set(model.provider, endpoint);
  }
  const matched = new Map<string, DiscoveredProvider>();
  for (const [provider, entry] of Object.entries(cache.providers)) {
    const endpoint = modelsEndpoint(entry.baseUrl);
    if (endpoint && endpoints.get(provider) === endpoint) matched.set(provider, entry);
  }
  return matched;
}

/**
 * Reconcile a loaded catalog with each provider's last successful listing:
 * drop ids the provider no longer serves, then add ones it added since the
 * build. Each provider's block keeps its place so the picker's order does not
 * shuffle under the user. The same array comes back when nothing changed:
 * callers compare identity to skip a render.
 */
export function mergeDiscoveredModels(models: ModelRef[], cache: ModelsCache): ModelRef[] {
  const matched = matchedEntries(models, cache);
  if (!matched.size) return models;
  const kept: ModelRef[] = [];
  const present = new Set<string>();
  let removed = false;
  for (const model of models) {
    const entry = matched.get(model.provider);
    // A truncated listing only says which ids came first; pruning against it
    // would delete valid models that did not fit under MAX_MODELS.
    if (entry && !entry.truncated && !entry.models.includes(model.model)) {
      removed = true;
      continue;
    }
    kept.push(model);
    present.add(`${model.provider}\u0000${model.model}`);
  }
  const additions = new Map<string, ModelRef[]>();
  for (const [provider, entry] of matched) {
    const block = kept.filter(model => model.provider === provider);
    const template = block[0];
    if (!template) continue;
    const extra = entry.models
      .filter(id => !present.has(`${provider}\u0000${id}`))
      .map(id => discoveredModel(template, id, block));
    if (extra.length) additions.set(provider, extra);
  }
  if (!removed && !additions.size) return models;
  // Anchor on the provider's last kept row rather than the end of the list: an
  // explicit entry written after another provider's block must not trap the
  // new models in front of it.
  const anchor = new Map<string, number>();
  kept.forEach((model, index) => { if (additions.has(model.provider)) anchor.set(model.provider, index); });
  const merged: ModelRef[] = [];
  kept.forEach((model, index) => {
    merged.push(model);
    for (const [provider, position] of anchor) if (position === index) merged.push(...additions.get(provider)!);
  });
  return merged;
}

/**
 * Merge the cache into the provider blocks of a raw config before
 * `collectModels` runs, so the first listing of a session already contains the
 * models the previous session discovered.
 */
export function withDiscoveredProviders(providers: Record<string, unknown>, cache: ModelsCache): void {
  for (const [provider, entry] of Object.entries(cache.providers)) {
    const block = providers[provider];
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const target = block as Record<string, unknown>;
    const current = target.models;
    if (Array.isArray(current)) {
      const known = new Set(current.map(value => String(value)));
      target.models = [...current, ...entry.models.filter(id => !known.has(id))];
      continue;
    }
    const table: Record<string, unknown> = { ...object(current) };
    for (const id of entry.models) if (!(id in table)) table[id] = { name: id, discovered: true };
    target.models = table;
  }
}

/**
 * Remove configured model ids a provider no longer serves from the global
 * config file. Only providers whose listing came from the endpoint currently
 * in use are touched, and a truncated answer never prunes: a 200-id page is not
 * evidence that the other models disappeared. The file is written through a
 * temporary file, like every other config writer here.
 */
export function pruneConfiguredModels(home: string, models: ModelRef[], cache: ModelsCache): void {
  const matched = matchedEntries(models, cache);
  if (!matched.size) return;
  const file = join(home, "config.json");
  let config: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(readFileSync(file, "utf8")));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    config = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  const providers = object(config.providers);
  let changed = false;
  for (const [provider, entry] of matched) {
    if (entry.truncated) continue;
    const block = providers[provider];
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const target = block as Record<string, unknown>;
    const current = target.models;
    if (Array.isArray(current)) {
      const next = current.filter(value => entry.models.includes(String(value)));
      if (next.length === current.length) continue;
      // An empty array is an explicit "no models" override that hides the
      // built-in table; deleting the key lets discovery fill the block again.
      if (next.length) target.models = next;
      else delete target.models;
      changed = true;
      continue;
    }
    if (current && typeof current === "object") {
      const table = current as Record<string, unknown>;
      const next = Object.fromEntries(Object.entries(table).filter(([id]) => entry.models.includes(id)));
      if (Object.keys(next).length === Object.keys(table).length) continue;
      if (Object.keys(next).length) target.models = next;
      else delete target.models;
      changed = true;
    }
  }
  if (!changed) return;
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    // Keep the owner/group permissions the user had on the original, so an
    // automatic rewrite never widens access to provider keys in the file.
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: "utf8", mode: statSync(file).mode & 0o600, flag: "wx",
    });
    renameSync(temporary, file);
  } catch {
    // A read-only home keeps the catalog filtered in memory; the next run
    // tries again.
  }
}
