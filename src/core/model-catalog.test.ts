import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LubanConfig, ModelRef } from "./types.js";
import { allowModelAddress } from "./model-consent.js";
import {
  chatModelId, discoverProviderModels, mergeDiscoveredModels, modelsCachePath, modelsEndpoint,
  prefixSibling, providerEndpoints, pruneConfiguredModels, readModelsCache, refreshModelCatalog,
  withDiscoveredProviders,
} from "./model-catalog.js";

function model(overrides: Partial<ModelRef> = {}): ModelRef {
  return {
    id: "deepseek/deepseek-flash", provider: "deepseek", model: "deepseek-flash", name: "DeepSeek Flash",
    baseUrl: "https://api.deepseek.com/chat/completions", apiKey: "sk-test", api: "openai",
    capabilities: { vision: false, thinking: true, tools: true, responses: false },
    ...overrides,
  };
}

function config(models: ModelRef[], home: string): LubanConfig {
  const config = { home, workspace: home, models } as unknown as LubanConfig;
  for (const entry of models) allowModelAddress(config, entry);
  return config;
}

/** Fake provider: `routes` maps a URL fragment to the ids that endpoint serves. */
function fakeFetch(routes: Record<string, string[]>): { impl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const hit = Object.keys(routes).find(fragment => url.includes(fragment));
    if (!hit) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify({ data: routes[hit]!.map(id => ({ id })) }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { impl, calls };
}

describe("provider model discovery", () => {
  it("derives the listing URL from any base_url shape", () => {
    // DeepSeek's base URL points at the chat call itself.
    expect(modelsEndpoint("https://api.deepseek.com/chat/completions")).toBe("https://api.deepseek.com/models");
    expect(modelsEndpoint("https://dashscope.aliyuncs.com/compatible-mode/v1/")).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/models");
    expect(modelsEndpoint("http://127.0.0.1:8000/v1")).toBe("http://127.0.0.1:8000/v1/models");
    expect(modelsEndpoint("https://api.openai.com/v1?x=1")).toBe("https://api.openai.com/v1/models");
    expect(modelsEndpoint("not a url")).toBeUndefined();
    expect(modelsEndpoint("")).toBeUndefined();
    expect(modelsEndpoint("ftp://example.com/v1")).toBeUndefined();
  });

  it("keeps chat models and drops the rest of an account listing", () => {
    expect(chatModelId("gpt-4o")).toBe(true);
    expect(chatModelId("claude-sonnet-5")).toBe(true);
    expect(chatModelId("qwen3.8-vl-max")).toBe(true);
    expect(chatModelId("text-embedding-3-large")).toBe(false);
    expect(chatModelId("whisper-1")).toBe(false);
    expect(chatModelId("tts-1")).toBe(false);
    expect(chatModelId("dall-e-3")).toBe(false);
    expect(chatModelId("gpt-image-1")).toBe(false);
    expect(chatModelId("omni-moderation-latest")).toBe(false);
    expect(chatModelId("gpt-4o-realtime-preview")).toBe(false);
    expect(chatModelId("ft:gpt-4o:mine")).toBe(false);
    expect(chatModelId("")).toBe(false);
  });

  it("treats a suffixed id as the entry it extends, and only across a separator", () => {
    const entries = [
      { provider: "opendesign", model: "deepseek-v4.1-flash" },
      { provider: "opendesign", model: "gpt-6-luna" },
      { provider: "opencode-zen", model: "deepseek-v4.1-flash" },
    ];
    expect(prefixSibling("opendesign", "deepseek-v4.1-flash-1214", entries)?.model).toBe("deepseek-v4.1-flash");
    expect(prefixSibling("opendesign", "deepseek-v4.1-flash.1214", entries)?.model).toBe("deepseek-v4.1-flash");
    // No separator: a different model that merely shares a prefix.
    expect(prefixSibling("opendesign", "gpt-6-luna2", entries)).toBeUndefined();
    expect(prefixSibling("opendesign", "gpt-6-luna-mini", entries)?.model).toBe("gpt-6-luna");
    // Siblings never cross providers.
    expect(prefixSibling("deepseek", "deepseek-v4.1-flash-1214", entries)).toBeUndefined();
    expect(prefixSibling("opendesign", "deepseek-v4.1-flash", entries)).toBeUndefined();
  });

  it("lists a provider with one authenticated request and normalises its ids", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), headers: init?.headers as Record<string, string> });
      return new Response(JSON.stringify({
        data: [{ id: "deepseek-v4.2" }, { id: "text-embedding-v1" }, { id: "deepseek-v4.2" }, "deepseek-chat"],
      }), { status: 200 });
    }) as typeof fetch;
    const ids = await discoverProviderModels(
      { provider: "deepseek", baseUrl: "https://api.deepseek.com/chat/completions", apiKey: "sk-test" },
      { fetchImpl: impl },
    );
    // Deduplicated, embeddings dropped, bare strings accepted.
    expect(ids).toEqual(["deepseek-v4.2", "deepseek-chat"]);
    expect(seen[0]!.url).toBe("https://api.deepseek.com/models");
    expect(seen[0]!.headers.authorization).toBe("Bearer sk-test");
    // Anthropic-protocol gateways need their own header even when the bearer is
    // what an OpenAI-compatible gateway reads, so both travel together.
    expect(seen[0]!.headers["x-api-key"]).toBe("sk-test");
  });

  it("reports a rejected key instead of pretending the provider is empty", async () => {
    const impl = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    await expect(discoverProviderModels(
      { provider: "deepseek", baseUrl: "https://api.deepseek.com", apiKey: "bad" },
      { fetchImpl: impl },
    )).rejects.toThrow("deepseek: HTTP 401");
  });

  it("asks each provider once, and only where a key or a local server allows it", () => {
    const endpoints = providerEndpoints([
      model(),
      model({ id: "deepseek/deepseek-v4-pro", model: "deepseek-v4-pro" }),
      // No key and not on this machine: the listing would only be a 401.
      model({ id: "other/x", provider: "other", baseUrl: "https://api.example.com/v1", apiKey: "" }),
      // A local server needs no key.
      model({ id: "qwen-local/q", provider: "qwen-local", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "" }),
      model({ id: "codex/default", provider: "codex", model: "default", baseUrl: "", api: "codex" }),
    ]);
    expect(endpoints.map(endpoint => endpoint.provider)).toEqual(["deepseek", "qwen-local"]);
  });

  it("caches a refresh, respects the TTL, and keeps a failing provider's last answer", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-models-cache-"));
    const models = [
      model(),
      model({ id: "dashscope/qwen3.8-flash", provider: "dashscope", model: "qwen3.8-flash", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: "sk-dash" }),
    ];
    const first = fakeFetch({
      "api.deepseek.com": ["deepseek-v4.2"],
      "dashscope.aliyuncs.com": ["qwen3.8-flash", "qwen4-max"],
    });
    const now = 1_700_000_000_000;
    const cache = await refreshModelCatalog(config(models, home), { fetchImpl: first.impl, now });
    expect(cache.providers.deepseek?.models).toEqual(["deepseek-v4.2"]);
    expect(cache.providers.dashscope?.models).toEqual(["qwen3.8-flash", "qwen4-max"]);
    expect(readModelsCache(home).providers.deepseek?.fetchedAt).toBe(now);

    // Inside the TTL nothing is requested again.
    const second = fakeFetch({});
    await refreshModelCatalog(config(models, home), { fetchImpl: second.impl, now: now + 60_000 });
    expect(second.calls).toEqual([]);

    // A forced refresh asks again; a provider that now fails keeps 2.12's answer.
    const third = fakeFetch({ "api.deepseek.com": ["deepseek-v4.3"] });
    const forced = await refreshModelCatalog(config(models, home), { fetchImpl: third.impl, now: now + 120_000, force: true });
    expect(third.calls.length).toBe(2);
    expect(forced.providers.deepseek?.models).toEqual(["deepseek-v4.3"]);
    expect(forced.providers.dashscope?.models).toEqual(["qwen3.8-flash", "qwen4-max"]);
  });

  it("prunes config.json after a successful refresh", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-models-prune-refresh-"));
    const models = [model(), model({ id: "deepseek/old", model: "old" })];
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: {
        deepseek: { base_url: "https://api.deepseek.com/chat/completions", models: {
          "deepseek-flash": { name: "Flash" },
          old: { name: "Old" },
        } },
      },
    }));
    const fetched = fakeFetch({ "api.deepseek.com": ["deepseek-flash", "deepseek-v4.2"] });
    await refreshModelCatalog(config(models, home), { fetchImpl: fetched.impl, now: 1_700_000_000_000, force: true });
    const saved = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    expect(Object.keys(saved.providers.deepseek.models)).toEqual(["deepseek-flash"]);
    expect(mergeDiscoveredModels(models, readModelsCache(home)).map(entry => entry.id))
      .toEqual(["deepseek/deepseek-flash", "deepseek/deepseek-v4.2"]);
  });

  it("drops stale ids and adds discovered ones in their provider's block", () => {
    const models = [
      model(),
      model({ id: "dashscope/qwen3.8-flash", provider: "dashscope", model: "qwen3.8-flash", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" }),
      model({ id: "deepseek/deepseek-v4-pro", provider: "deepseek", model: "deepseek-v4-pro" }),
    ];
    const cache = { version: 1 as const, providers: {
      deepseek: { baseUrl: "https://api.deepseek.com", fetchedAt: 1, models: ["deepseek-flash", "deepseek-v4.2"] },
    } };
    const merged = mergeDiscoveredModels(models, cache);
    // The provider no longer serves deepseek-v4-pro, so it is gone. The new id
    // lands after DeepSeek's surviving last row, not after the whole list.
    expect(merged.map(entry => entry.id)).toEqual([
      "deepseek/deepseek-flash", "deepseek/deepseek-v4.2", "dashscope/qwen3.8-flash",
    ]);
    const added = merged.find(entry => entry.id === "deepseek/deepseek-v4.2")!;
    expect(added.model).toBe("deepseek-v4.2");
    expect(added.name).toBe("deepseek-v4.2");
    // Credentials and endpoint come from the provider it was found on.
    expect(added.apiKey).toBe("sk-test");
    expect(added.baseUrl).toBe("https://api.deepseek.com/chat/completions");
    // An unchanged catalog keeps its identity so the UI can skip a render.
    expect(mergeDiscoveredModels(merged, cache)).toBe(merged);
    expect(mergeDiscoveredModels(models, { version: 1, providers: {} })).toBe(models);
  });

  it("gives a discovered id the capabilities of the entry it extends", () => {
    const models = [
      model({ id: "opendesign/deepseek-v4.1-flash", provider: "opendesign", model: "deepseek-v4.1-flash",
        baseUrl: "https://gateway.example.test/v1",
        capabilities: { vision: true, thinking: true, tools: true, responses: false, temperature: false } }),
    ];
    const cache = { version: 1 as const, providers: {
      opendesign: { baseUrl: "https://gateway.example.test/v1", fetchedAt: 1,
        models: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-eco-1214"] },
    } };
    const merged = mergeDiscoveredModels(models, cache);
    // A checkpoint of a vision model keeps vision; the name stays the id.
    const checkpoint = merged.find(entry => entry.model === "deepseek-v4.1-flash-1214")!;
    expect(checkpoint.capabilities.vision).toBe(true);
    expect(checkpoint.capabilities.temperature).toBe(false);
    expect(checkpoint.name).toBe("deepseek-v4.1-flash-1214");
    // Shortest-first resolution lets the inherited parent answer for the child.
    expect(merged.find(entry => entry.model === "deepseek-v4.1-flash-eco-1214")?.capabilities.vision).toBe(true);
  });

  it("never prunes from a truncated listing or a listing for another endpoint", () => {
    const models = [
      model(),
      model({ id: "deepseek/deepseek-v4-pro", provider: "deepseek", model: "deepseek-v4-pro" }),
      model({ id: "local/old", provider: "local", model: "old", baseUrl: "http://127.0.0.1:8000/v1" }),
    ];
    const truncated = { version: 1 as const, providers: {
      deepseek: { baseUrl: "https://api.deepseek.com", fetchedAt: 1, models: ["deepseek-flash"], truncated: true },
    } };
    expect(mergeDiscoveredModels(models, truncated).map(entry => entry.id))
      .toEqual(["deepseek/deepseek-flash", "deepseek/deepseek-v4-pro", "local/old"]);
    const moved = { version: 1 as const, providers: {
      local: { baseUrl: "http://127.0.0.1:9000/v1", fetchedAt: 1, models: ["new"] },
    } };
    // The cache belongs to the old endpoint, so it neither adds nor removes.
    expect(mergeDiscoveredModels(models, moved)).toBe(models);
  });

  it("removes configured ids the provider dropped from config.json", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-models-prune-"));
    const models = [
      model(),
      model({ id: "deepseek/deepseek-v4-pro", provider: "deepseek", model: "deepseek-v4-pro" }),
      model({ id: "deepseek/gone", provider: "deepseek", model: "gone" }),
      model({ id: "other/keep", provider: "other", model: "keep", baseUrl: "https://other.example/v1" }),
    ];
    await writeFile(join(home, "config.json"), JSON.stringify({
      theme: "midnight",
      model: { active: "deepseek/deepseek-v4-pro", temperature: 0.2 },
      providers: {
        deepseek: { base_url: "https://api.deepseek.com/chat/completions", models: {
          "deepseek-flash": { name: "Flash" },
          "deepseek-v4-pro": { name: "Pro" },
          gone: { name: "Gone" },
        } },
        other: { base_url: "https://other.example/v1", models: ["keep", "stale"] },
      },
    }));
    await pruneConfiguredModels(home, models, { version: 1, providers: {
      deepseek: { baseUrl: "https://api.deepseek.com", fetchedAt: 1, models: ["deepseek-flash", "deepseek-v4.2"] },
    } });
    const saved = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    // Only ids the listing still contains survive; the new id is not written
    // back (discovery already adds it in memory) and other providers are left
    // for their own successful refresh.
    expect(Object.keys(saved.providers.deepseek.models)).toEqual(["deepseek-flash"]);
    expect(saved.providers.deepseek.models["deepseek-flash"]).toEqual({ name: "Flash" });
    expect(saved.providers.other.models).toEqual(["keep", "stale"]);
    expect(saved.theme).toBe("midnight");
    expect(saved.model).toEqual({ active: "deepseek/deepseek-v4-pro", temperature: 0.2 });
  });

  it("does not prune models after the provider moved during discovery", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-models-moved-"));
    const path = join(home, "config.json");
    const updated = JSON.stringify({ providers: {
      deepseek: { base_url: "https://new.example/v1", models: ["replacement"] },
    } });
    await writeFile(path, updated);
    await pruneConfiguredModels(home, [model()], { version: 1, providers: {
      deepseek: { baseUrl: "https://api.deepseek.com", fetchedAt: 1, models: ["deepseek-flash"] },
    } });
    expect(await readFile(path, "utf8")).toBe(updated);
  });

  it("deletes an emptied model table so the built-in catalog can show through", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-models-prune-empty-"));
    const models = [model({ id: "deepseek/gone", model: "gone" })];
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { deepseek: { base_url: "https://api.deepseek.com", models: { gone: { name: "Gone" } } } },
    }));
    await pruneConfiguredModels(home, models, { version: 1, providers: {
      deepseek: { baseUrl: "https://api.deepseek.com", fetchedAt: 1, models: ["deepseek-flash"] },
    } });
    const saved = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    expect(saved.providers.deepseek.models).toBeUndefined();
  });

  it("merges the cache into raw provider blocks, leaving explicit entries alone", () => {
    const providers: Record<string, unknown> = {
      deepseek: { base_url: "https://api.deepseek.com/chat/completions", models: ["deepseek-flash"] },
      dashscope: { base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1", models: { "qwen3.8-flash": { name: "Qwen 3.8 Flash" } } },
    };
    withDiscoveredProviders(providers, { version: 1, providers: {
      deepseek: { baseUrl: "https://api.deepseek.com", fetchedAt: 1, models: ["deepseek-flash", "deepseek-v4.2"] },
      dashscope: { baseUrl: "https://dashscope.aliyuncs.com", fetchedAt: 1, models: ["qwen3.8-flash", "qwen4-max"] },
      unknown: { baseUrl: "https://gone.example.com", fetchedAt: 1, models: ["ghost"] },
    } });
    // An array table gets the new id appended, without repeating a known one.
    expect((providers.deepseek as { models: string[] }).models).toEqual(["deepseek-flash", "deepseek-v4.2"]);
    const dashscope = (providers.dashscope as { models: Record<string, unknown> }).models;
    expect(Object.keys(dashscope)).toEqual(["qwen3.8-flash", "qwen4-max"]);
    // The user's label survives; only the new entry is described by discovery.
    expect(dashscope["qwen3.8-flash"]).toEqual({ name: "Qwen 3.8 Flash" });
    expect(dashscope["qwen4-max"]).toEqual({ name: "qwen4-max", discovered: true });
    // A provider this config no longer has is ignored rather than created.
    expect(providers.unknown).toBeUndefined();
  });

  it("treats a corrupt cache as empty instead of failing the run", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-models-corrupt-"));
    await writeFile(modelsCachePath(home), "{ not json");
    expect(readModelsCache(home)).toEqual({ version: 1, providers: {} });
    // Whole entries without models are dropped, so `merge` never adds blanks.
    await writeFile(modelsCachePath(home), JSON.stringify({ version: 1, providers: { x: { baseUrl: "u", fetchedAt: 1, models: [] } } }));
    expect(readModelsCache(home).providers).toEqual({});
  });
});
