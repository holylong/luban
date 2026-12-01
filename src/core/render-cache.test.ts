import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RenderCache, renderCacheKey } from "./render-cache.js";
import { findChrome } from "./render-html.js";
import { createTools } from "./tools.js";
import type { LubanConfig } from "./types.js";

const chrome = findChrome();
const integration = chrome ? it : it.skip;

const request = { target: "/work/index.html", width: 1280, height: 800, settleMs: 1500 };
const digest = "b1946ac92492d2347c6235b4d2611184";
const other = "9f86d081884c7d659a2feaa0c55ad015";

describe("render dedupe keys", () => {
  it("treats the same request against unchanged bytes as one key", () => {
    expect(renderCacheKey(request, digest)).toBe(renderCacheKey({ ...request }, String(digest)));
  });

  it("changes the key when anything about the request changes", () => {
    const base = renderCacheKey(request, digest);
    expect(renderCacheKey({ ...request, target: "/work/other.html" }, digest)).not.toBe(base);
    expect(renderCacheKey({ ...request, width: 1920 }, digest)).not.toBe(base);
    expect(renderCacheKey({ ...request, height: 1080 }, digest)).not.toBe(base);
    expect(renderCacheKey({ ...request, settleMs: 2500 }, digest)).not.toBe(base);
    expect(renderCacheKey({ ...request, probe: "window.scene.children.length" }, digest)).not.toBe(base);
  });

  it("re-arms when the bytes change, and only then", () => {
    const base = renderCacheKey(request, digest);
    expect(renderCacheKey(request, other)).not.toBe(base);
    // Rewriting identical content (same digest) is not a reason to draw again.
    expect(renderCacheKey(request, digest)).toBe(base);
  });

  it("never keys a URL by file identity", () => {
    expect(renderCacheKey({ ...request, target: "https://example.com" })).toBe(
      renderCacheKey({ ...request, target: "https://example.com" }, digest),
    );
  });
});

describe("render cache", () => {
  it("returns what it stored and forgets the rest", () => {
    const cache = new RenderCache();
    expect(cache.get("a")).toBeUndefined();
    cache.set("a", "payload");
    expect(cache.get("a")).toBe("payload");
  });

  it("evicts the least recently used entry, counting reads as use", () => {
    const cache = new RenderCache(2);
    cache.set("a", "A");
    cache.set("b", "B");
    expect(cache.get("a")).toBe("A");
    cache.set("c", "C");
    expect(cache.size).toBe(2);
    expect(cache.get("a")).toBe("A");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBe("C");
  });
});

describe("render_html dedupe", () => {
  async function setup() {
    // Chromium from a snap (Ubuntu's default) cannot read /tmp, so the fixture
    // has to live inside the repository or the page loads as ERR_FILE_NOT_FOUND.
    const root = join(process.cwd(), ".luban");
    await mkdir(root, { recursive: true });
    const workspace = await mkdtemp(join(root, "test-render-cache-"));
    const model = { id: "test/model", provider: "test", model: "model", name: "model", baseUrl: "", apiKey: "", api: "openai" as const, capabilities: { vision: false, thinking: false, tools: true, responses: false } };
    const config: LubanConfig = {
      home: workspace, workspace, project: "test", model, models: [model], maxTokens: 1000,
      temperature: 0, timeoutMs: 1000, maxSteps: 10, backendUrl: "", permissionMode: "allow",
    };
    await writeFile(join(workspace, "index.html"), "<!doctype html><html><head><title>one</title></head><body><h1>hello</h1></body></html>", "utf8");
    return { workspace, tools: createTools(config), signal: new AbortController().signal };
  }

  integration("serves an identical render of an unchanged file from the cache", async () => {
    const { tools, signal } = await setup();
    const render = tools.get("render_html")!;
    const first = JSON.parse(await render.execute({ path: "index.html", width: 320, height: 240, wait_ms: 300 }, signal)) as Record<string, unknown>;
    expect(first.cached).toBeUndefined();
    const second = JSON.parse(await render.execute({ path: "index.html", width: 320, height: 240, wait_ms: 300 }, signal)) as Record<string, unknown>;
    expect(second.cached).toBe(true);
    expect(second.screenshot).toBe(first.screenshot);
    expect(String(second.note)).toMatch(/unchanged/u);
  });

  integration("renders again once the file changes", async () => {
    const { workspace, tools, signal } = await setup();
    const render = tools.get("render_html")!;
    await render.execute({ path: "index.html", width: 320, height: 240, wait_ms: 300 }, signal);
    await writeFile(join(workspace, "index.html"), "<!doctype html><html><head><title>two</title></head><body><h1>changed</h1></body></html>", "utf8");
    const second = JSON.parse(await render.execute({ path: "index.html", width: 320, height: 240, wait_ms: 300 }, signal)) as Record<string, unknown>;
    expect(second.cached).toBeUndefined();
    expect(second.title).toBe("two");
    expect(await readFile(join(workspace, "index.html"), "utf8")).toContain("changed");
  });
});
