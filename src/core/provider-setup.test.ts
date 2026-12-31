import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, readPersonalPermissions, savePersonalPermissions } from "./config.js";
import { readModelsCache } from "./model-catalog.js";
import { readProviderKeys } from "./provider-auth.js";
import { addProvider } from "./provider-setup.js";

/** A stand-in endpoint: only `/models` matters to provider setup. */
function fakeFetch(models: string[], status = 200): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.endsWith("/models")) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify({ data: models.map(id => ({ id })) }), {
      status, headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

describe("addProvider", () => {
  it("keeps a permission change made while discovering the provider", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-provider-permissions-"));
    await savePersonalPermissions(home, { trust_codex: true });
    await addProvider(home, { name: "demo", baseUrl: "https://demo.example/v1" }, {
      fetchImpl: async input => {
        await savePersonalPermissions(home, { trust_codex: false });
        return fakeFetch(["model"])(input);
      },
    });
    expect(readPersonalPermissions(home).trustCodex).toBe(false);
    expect(JSON.parse(await readFile(join(home, "config.json"), "utf8")).providers.demo.models).toEqual(["model"]);
  });

  it("saves the config block from the endpoint listing without any model names", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-provider-setup-"));
    const workspace = join(tmpdir(), `luban-provider-ws-${Date.now()}`);
    const result = await addProvider(home, {
      name: "my-gateway",
      baseUrl: "https://gateway.example.com/v1",
      apiKey: "sk-test-secret",
    }, { workspace, fetchImpl: fakeFetch(["gpt-5-chat", "text-embedding-3-small", "deepseek-v4"]) });

    expect(result).toMatchObject({
      provider: "my-gateway",
      models: ["gpt-5-chat", "deepseek-v4"],
      discovered: true,
    });
    expect(result.warning).toBeUndefined();

    const raw = JSON.parse(await readFile(join(home, "config.json"), "utf8")) as {
      providers: Record<string, { base_url: string; models: string[] }>;
    };
    expect(raw.providers["my-gateway"]).toEqual({
      base_url: "https://gateway.example.com/v1",
      models: ["gpt-5-chat", "deepseek-v4"],
    });
    // The key lives in provider-auth.json, never config.json.
    expect(await readFile(join(home, "config.json"), "utf8")).not.toContain("sk-test-secret");
    expect(readProviderKeys(home)["my-gateway"]).toBe("sk-test-secret");

    const cache = readModelsCache(home);
    expect(cache.providers["my-gateway"]?.models).toEqual(["gpt-5-chat", "deepseek-v4"]);

    // A fresh config sees the provider and its discovered models right away.
    const config = loadConfig({ home, workspace });
    const discovered = config.models.filter(model => model.provider === "my-gateway");
    expect(discovered.map(model => model.model)).toEqual(["gpt-5-chat", "deepseek-v4"]);
  });

  it("keeps hand-typed model names only when the endpoint lists nothing", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-provider-setup-"));
    const workspace = join(tmpdir(), `luban-provider-ws-${Date.now()}`);
    const offline: typeof fetch = (async () => { throw new Error("connect ECONNREFUSED"); }) as typeof fetch;
    const result = await addProvider(home, {
      name: "offline-gateway",
      baseUrl: "https://offline.example.com/v1",
      models: ["typed-a", "typed-b"],
    }, { workspace, fetchImpl: offline });

    expect(result.discovered).toBe(false);
    expect(result.models).toEqual(["typed-a", "typed-b"]);
    expect(result.warning).toContain("已保留手填的 2 个模型名");
    const raw = JSON.parse(await readFile(join(home, "config.json"), "utf8")) as {
      providers: Record<string, { models: string[] }>;
    };
    expect(raw.providers["offline-gateway"]?.models).toEqual(["typed-a", "typed-b"]);
  });

  it("drops stale hand-typed names the endpoint no longer serves", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-provider-setup-"));
    const workspace = join(tmpdir(), `luban-provider-ws-${Date.now()}`);
    const result = await addProvider(home, {
      name: "my-gateway",
      baseUrl: "https://gateway.example.com/v1",
      models: ["stale-model", "fresh-model"],
    }, { workspace, fetchImpl: fakeFetch(["fresh-model", "brand-new"]) });

    expect(result.models).toEqual(["fresh-model", "brand-new"]);
    const raw = JSON.parse(await readFile(join(home, "config.json"), "utf8")) as {
      providers: Record<string, { models: string[] }>;
    };
    expect(raw.providers["my-gateway"]?.models).toEqual(["fresh-model", "brand-new"]);
    const config = loadConfig({ home, workspace });
    const ids = config.models.filter(model => model.provider === "my-gateway").map(model => model.model);
    expect(ids).toContain("fresh-model");
    expect(ids).not.toContain("stale-model");
  });

  it("rejects duplicate and built-in provider names", async () => {
    const home = await mkdtemp(join(tmpdir(), "luban-provider-setup-"));
    const workspace = join(tmpdir(), `luban-provider-ws-${Date.now()}`);
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { taken: { base_url: "https://a.example.com/v1" } },
    }, null, 2));
    await expect(addProvider(home, { name: "Taken", baseUrl: "https://b.example.com/v1" }, { workspace, fetchImpl: fakeFetch([]) }))
      .rejects.toThrow("已存在");
    await expect(addProvider(home, { name: "deepseek", baseUrl: "https://api.deepseek.com/v1" }, { workspace, fetchImpl: fakeFetch([]) }))
      .rejects.toThrow("内置服务商");
    await expect(addProvider(home, { name: "bad name!", baseUrl: "https://x.example.com/v1" }, { workspace, fetchImpl: fakeFetch([]) }))
      .rejects.toThrow("服务商名称");
    await expect(addProvider(home, { name: "valid-name", baseUrl: "not a url" }, { workspace, fetchImpl: fakeFetch([]) }))
      .rejects.toThrow("接口地址");
  });
});
