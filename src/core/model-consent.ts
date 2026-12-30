import { resolve } from "node:path";
import type { LubanConfig, ModelRef } from "./types.js";

// No project files, model cache or saved key can grant network consent. A
// different home, workspace, provider or base path is a different decision.
const grants = new Set<string>();
type Scope = Pick<LubanConfig, "home" | "workspace">;
type Target = Pick<ModelRef, "provider" | "baseUrl" | "apiKey" | "headers"> & { api?: ModelRef["api"] };
export const CODEX_DESTINATION = "https://chatgpt.com/backend-api/codex";

export function localEndpoint(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** Canonical URL for the prompt, credential binding and the outbound guard. */
export function providerAddress(baseUrl: string): string {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error("模型服务地址无效，请配置完整的 HTTPS 地址。"); }
  if (!/^https?:\/\//iu.test(baseUrl) || /[\s\\?#]/u.test(baseUrl) || url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && localEndpoint(url)))) {
    throw new Error("模型地址不得含凭据、查询参数或片段；仅本机回环地址可用 HTTP。");
  }
  return url.href.replace(/\/+$/u, "");
}

export function modelAddress(target: Target): string {
  return target.api === "codex" ? CODEX_DESTINATION : providerAddress(target.baseUrl);
}

function grantId(scope: Scope, target: Target): string {
  return JSON.stringify([resolve(scope.home), resolve(scope.workspace), target.provider, modelAddress(target)]);
}

export function allowModelAddress(scope: Scope, target: Target): void {
  grants.add(grantId(scope, target));
}

export function canContactModel(scope: Scope, target: Target): boolean {
  try {
    const address = modelAddress(target);
    if (localEndpoint(new URL(address)) && !target.apiKey && !Object.keys(target.headers ?? {}).length) return true;
    if (grants.has(grantId(scope, target))) return true;
    const trusted = process.env.LUBAN_TRUST_MODEL_URL;
    return Boolean(trusted && providerAddress(trusted) === address);
  } catch { return false; }
}

export function modelDisclosure(target: Target): string {
  const address = modelAddress(target);
  return `允许本进程在此工作区向 ${address}（${target.provider}）发送消息、工作区信息、所选文件/图片、工具结果及相应凭据吗？同意后适用于后续请求（含模型列表刷新），可能产生费用。拒绝后可切换到本机模型。`;
}
