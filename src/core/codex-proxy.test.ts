import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codexProxy, modelFetch } from "./codex-proxy.js";
import { refreshCodexAuth } from "./codex-auth.js";
import { interactionFetch } from "./interaction-log.js";
import { CODEX_DESTINATION, DEFAULT_CODEX_ISSUER } from "./service-defaults.js";
import type { LubanConfig } from "./types.js";

const responses = CODEX_DESTINATION + "/responses";
const config = {} as LubanConfig;
const settings = (server = "127.0.0.1:7890", bypass = "<local>;*.lan") => async () => [
  "    ProxyEnable    REG_DWORD    0x1",
  "    ProxyServer    REG_SZ    " + server,
  "    ProxyOverride    REG_SZ    " + bypass,
].join("\r\n");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("native Codex proxy selection", () => {
  it("uses only an enabled Windows proxy applicable to HTTPS", async () => {
    const check = (read: () => Promise<string>) => codexProxy("chatgpt.com", {}, read);
    expect(await check(settings())).toBe("http://127.0.0.1:7890/");
    expect(await check(settings("http=first:80;https=second:8080;socks=third:123"))).toBe("http://second:8080/");
    expect(await check(settings("http=first:80"))).toBeUndefined();
    expect(await check(async () => (await settings()()).replace("0x1", "0x0"))).toBeUndefined();
    expect(await check(async () => "")).toBeUndefined();
    expect(await check(settings(undefined, "*.lan;CHATGPT.COM:443"))).toBeUndefined();
    expect(await codexProxy("auth.openai.com", {}, settings(undefined, "*.openai.com"))).toBeUndefined();
  });

  it("gives environment settings precedence and checks the target port and domain boundaries", async () => {
    const read = vi.fn(settings());
    const env = { HTTPS_PROXY: "https://proxy.test:8443", HTTP_PROXY: "http://fallback.test:8080" };
    expect(await codexProxy("chatgpt.com", { ...env, NO_PROXY: "chatgpt.com:80,gpt.com" }, read)).toBe("https://proxy.test:8443/");
    expect(await codexProxy("chatgpt.com", { http_proxy: env.HTTP_PROXY }, read)).toBe("http://fallback.test:8080/");
    expect(await codexProxy("auth.openai.com", { ...env, no_proxy: ".openai.com:443" }, read)).toBeUndefined();
    expect(await codexProxy("chatgpt.com", { NO_PROXY: "*" }, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    await expect(codexProxy("chatgpt.com", { HTTPS_PROXY: "http://secret@bad:port" }, read)).rejects.toThrow(/^Codex 代理地址无效/);
  });

  it("shares the proxy with token refresh without changing other models or following redirects", async () => {
    vi.stubEnv("https_proxy", "http://127.0.0.1:8080");
    vi.stubEnv("no_proxy", "");
    const probe = vi.fn().mockImplementation(async () => new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", probe);
    await interactionFetch(config, 0, responses, { method: "POST" });
    await refreshCodexAuth({ issuer: DEFAULT_CODEX_ISSUER, accessToken: "test", refreshToken: "test", path: "" });
    const dispatcher = probe.mock.calls[0]![1].dispatcher;
    expect(dispatcher).toBeDefined();
    expect(probe.mock.calls[0]![1].redirect).toBe("error");
    expect(probe.mock.calls[1]![1]).toMatchObject({ dispatcher, redirect: "error" });
    await interactionFetch(config, 0, "http://localhost:8080/responses", {});
    await modelFetch("https://chatgpt.com.example.org/backend-api/codex/responses", {});
    expect(probe.mock.calls[2]![1]).not.toHaveProperty("dispatcher");
    expect(probe.mock.calls[3]![1]).not.toHaveProperty("dispatcher");
  });

  it("CONNECTs to the target through the specified proxy without sending model credentials to it", async () => {
    const server = createServer();
    const attempts: unknown[] = [];
    server.on("connect", (request, socket) => {
      attempts.push([request.url, request.headers.authorization]);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected a TCP address");
      vi.stubEnv("https_proxy", "http://127.0.0.1:" + address.port);
      vi.stubEnv("no_proxy", "");
      await expect(interactionFetch(config, 0, responses, {
        headers: { authorization: "Bearer test" }, signal: AbortSignal.timeout(3000),
      })).rejects.toThrow();
      expect(attempts).toEqual([["chatgpt.com:443", undefined]]);
    } finally {
      server.close();
    }
  });
});
