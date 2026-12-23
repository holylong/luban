import { createServer, type Server } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MeshRuntime } from "../core/mesh/runtime.js";
import type { LubanConfig } from "../core/types.js";
import { LubanWebServer } from "./server.js";

/**
 * `POST /api/providers` is how the desktop workbench adds a provider without
 * restarting luban. The endpoint asks the provider for `/models`, stores the
 * catalog, and updates the node snapshot so the picker shows the new models.
 */
function testConfig(root: string): LubanConfig {
  const workspace = join(root, "workspace");
  const model = { id: "test/model", provider: "test", model: "model", name: "Test Model", baseUrl: "http://127.0.0.1", apiKey: "", api: "openai" };
  return {
    home: join(root, "home"), workspace, project: "web-project", model, models: [model],
    maxTokens: 1000, temperature: 0, timeoutMs: 5_000, maxSteps: 5,
    backendUrl: "", permissionMode: "allow", concise: false,
    history: { enabled: false, directory: "", maxMessagesPerSession: 0 },
    mesh: {
      enabled: true, nodeName: "web-node", host: "127.0.0.1", port: 0, udpPort: 0,
      capabilities: ["agent", "nodejs"], contacts: [], token: "", syncMode: "chunk",
      chunkSize: 1024, syncIgnore: [".luban", ".git", "node_modules"], conflictPolicy: "auto",
      jobsDir: join(root, "home", "jobs"), workspacesDir: join(root, "home", "workspaces"),
      projects: {}, maxWorkers: 1, jobTimeoutSeconds: 30, queueTimeoutSeconds: 30,
    },
  } as unknown as LubanConfig;
}

/** Minimal OpenAI-compatible provider exposing `/v1/models`. */
function providerStub(ids: string[]): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      if (request.url?.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: ids.map(id => ({ id })) }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") { reject(new Error("no port")); return; }
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}/v1` });
    });
  });
}

let server: LubanWebServer;
let provider: Server;
let base: string;
let providerBase: string;
let home: string;

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "luban-providers-web-"));
  const config = testConfig(root);
  home = config.home;
  const stub = await providerStub(["gpt-6-luna", "claude-sonnet-4", "text-embedding-3-small"]);
  provider = stub.server;
  providerBase = stub.baseUrl;
  server = new LubanWebServer(config, new MeshRuntime(config), { host: "127.0.0.1", port: 0 });
  base = (await server.start()).replace(/\/$/u, "");
});

afterEach(async () => {
  await server.stop();
  await new Promise<void>(resolve => provider.close(() => resolve()));
});

const call = async (path: string, body?: Record<string, unknown>) => {
  const response = await fetch(`${base}${path}`, body
    ? { method: "POST", headers: { "content-type": "application/json", "x-luban-web": "1" }, body: JSON.stringify(body) }
    : undefined);
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};

describe("providers endpoint", { timeout: 20_000 }, () => {
  it("adds a provider without model names and lists the discovered models at once", async () => {
    const added = await call("/api/providers", {
      name: "local-gateway", base_url: providerBase, api_key: "sk-local-secret",
    });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      ok: true, provider: "local-gateway",
      models: ["gpt-6-luna", "claude-sonnet-4"],
      discovered: true,
    });

    const raw = await readFile(join(home, "config.json"), "utf8");
    expect(raw).not.toContain("sk-local-secret");
    const saved = JSON.parse(raw) as { providers: Record<string, { base_url: string; models: string[] }> };
    expect(saved.providers["local-gateway"]).toMatchObject({
      base_url: providerBase, models: ["gpt-6-luna", "claude-sonnet-4"],
    });

    const node = await call("/api/node");
    const models = node.body.models as { provider: string; id: string }[];
    expect(models.some(model => model.provider === "local-gateway" && model.id.includes("gpt-6-luna"))).toBe(true);
  });

  it("rejects an invalid provider name with 400", async () => {
    const invalid = await call("/api/providers", { name: "bad name!", base_url: providerBase });
    expect(invalid.status).toBe(400);
    expect(String(invalid.body.error)).toContain("服务商名称");
  });
});
