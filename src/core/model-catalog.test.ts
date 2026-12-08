import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LubanConfig, ModelRef } from "./types.js";
import {
  chatModelId, discoverProviderModels, mergeDiscoveredModels, modelsCachePath, modelsEndpoint,
  providerEndpoints, readModelsCache, refreshModelCatalog, withDiscoveredProviders,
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
  return { home, models } as unknown as LubanConfig;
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

  it("adds discovered models to the end of their provider's block", () => {
    const models = [
      model(),
      model({ id: "dashscope/qwen3.8-flash", provider: "dashscope", model: "qwen3.8-flash", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" }),
      model({ id: "deepseek/deepseek-v4-pro", provider: "deepseek", model: "deepseek-v4-pro" }),
    ];
    const cache = { version: 1 as const, providers: {
      deepseek: { baseUrl: "https://api.deepseek.com", fetchedAt: 1, models: ["deepseek-flash", "deepseek-v4.2"] },
    } };
    const merged = mergeDiscoveredModels(models, cache);
    // New ids land after DeepSeek's last row, not after the whole list, and an
    // id that is already listed is not duplicated.
    expect(merged.map(entry => entry.id)).toEqual([
      "deepseek/deepseek-flash", "dashscope/qwen3.8-flash", "deepseek/deepseek-v4-pro", "deepseek/deepseek-v4.2",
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
