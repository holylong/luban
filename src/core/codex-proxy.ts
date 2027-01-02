import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ProxyAgent } from "undici";
import { CODEX_DESTINATION, DEFAULT_CODEX_ISSUER } from "./service-defaults.js";

const internetSettings = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`;
let settings: { until: number; value: Promise<string> } | undefined;

// Share the lookup across concurrent turns, but pick up changes in a running daemon.
function windowsSettings(): Promise<string> {
  if (process.platform !== "win32" || !process.env.SystemRoot) return Promise.resolve("");
  if (!settings || settings.until <= Date.now()) {
    const reg = join(process.env.SystemRoot, "System32", "reg.exe");
    const value = promisify(execFile)(reg, ["query", internetSettings, "/v", "Proxy*"],
      { windowsHide: true, encoding: "utf8", timeout: 2000 }).then(result => result.stdout, () => "");
    settings = { until: Date.now() + 30_000, value };
  }
  return settings.value;
}

function windowsProxy(host: string, registry: string): string | undefined {
  if (!/^\s*ProxyEnable\s+REG_DWORD\s+0x1\s*$/im.test(registry)) return;
  const bypass = registry.match(/^\s*ProxyOverride\s+REG_SZ\s+(.+)$/im)?.[1] ?? "";
  for (const entry of bypass.split(";")) {
    const pattern = entry.trim().replace(/^https:\/\//i, "").replace(/:443$/, "");
    const escaped = pattern.split("*").map(part => part.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&")).join(".*");
    if (new RegExp("^" + escaped + "$", "i").test(host)) return;
  }
  const server = registry.match(/^\s*ProxyServer\s+REG_SZ\s+(.+)$/im)?.[1]?.trim();
  if (!server?.includes("=")) return server;
  // Windows can assign a different proxy to each target protocol.
  return server.match(/(?:^|;)\s*https\s*=\s*([^;]+)/i)?.[1]?.trim();
}

export async function codexProxy(host: string, env: NodeJS.ProcessEnv, readSettings = windowsSettings): Promise<string | undefined> {
  for (const entry of (env.no_proxy ?? env.NO_PROXY ?? "").toLowerCase().split(/[,\s]+/)) {
    const domain = entry.replace(/:443$/, "").replace(/^\*?\./, "");
    if (domain === "*" || host === domain || host.endsWith("." + domain)) return;
  }
  const explicit = env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY;
  const server = explicit?.trim() || windowsProxy(host, await readSettings());
  if (!server) return;
  try {
    const url = new URL(server.includes("://") ? server : "http://" + server);
    if (["http:", "https:"].includes(url.protocol) && url.pathname === "/" && !url.search && !url.hash) return url.href;
  } catch { /* Do not echo credentials from a malformed proxy URL. */ }
  throw new Error("Codex 代理地址无效，请检查 HTTP(S) 代理设置");
}

let current: { uri: string; dispatcher: ProxyAgent } | undefined;

// Never replace the global dispatcher. Local providers, LAN services and web
// tools must keep their own routing and address checks.
export async function modelFetch(input: string, init: RequestInit): Promise<Response> {
  if (input !== `${CODEX_DESTINATION}/responses` && input !== `${DEFAULT_CODEX_ISSUER}/oauth/token`) return fetch(input, init);
  const uri = await codexProxy(new URL(input).hostname, process.env);
  if (!uri) return fetch(input, init);
  const { ProxyAgent } = await import("undici");
  if (current?.uri !== uri) {
    const previous = current;
    current = { uri, dispatcher: new ProxyAgent(uri) };
    void previous?.dispatcher.close().catch(() => {});
  }
  const request = { ...init, dispatcher: current.dispatcher };
  return fetch(input, request);
}
