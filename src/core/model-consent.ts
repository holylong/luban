import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writePrivateFile } from "./private-file.js";
import { readPermissionFile } from "./config-file.js";
import { CODEX_DESTINATION } from "./service-defaults.js";
import type { LubanConfig, ModelRef } from "./types.js";

// No project files, model cache or saved key can grant network consent. A
// different home, workspace, provider or base path is a different decision.
const grants = new Set<string>();
type Scope = Pick<LubanConfig, "home" | "workspace" | "localModelConsent" | "phoneModelConsent" | "codexMode">;
type Target = Pick<ModelRef, "provider" | "baseUrl" | "apiKey" | "headers"> & { api?: ModelRef["api"] };
export { CODEX_DESTINATION };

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

// Keep interactive process grants separate from other jobs sharing a backend.
function processGrant(scope: Scope, target: Target): string {
  return (scope.localModelConsent ? "local:" : scope.phoneModelConsent ? "phone:" : "") + grantId(scope, target);
}

export function allowModelAddress(scope: Scope, target: Target): void {
  grants.add(processGrant(scope, target));
}

// A file per destination avoids concurrent windows overwriting each other's
// decisions. Only a fingerprint is stored, never keys, headers or URL paths.
function savedGrant(scope: Scope, target: Target) {
  const id = createHash("sha256").update(grantId(scope, target)).digest("hex");
  return { path: join(scope.home, "model-consents", id), content: `v1:${id}\n` };
}

export function rememberedModelAddress(scope: Scope, target: Target): boolean {
  try {
    const { path, content } = savedGrant(scope, target);
    const info = lstatSync(path);
    return info.isFile() && info.nlink === 1 && info.size === content.length && readFileSync(path, "utf8") === content;
  } catch { return false; }
}

export async function rememberModelAddress(scope: Scope, target: Target): Promise<void> {
  if (!scope.localModelConsent) throw new Error("只能在本机交互中记住模型地址。");
  const { path, content } = savedGrant(scope, target);
  await writePrivateFile(path, content);
}

export async function forgetModelAddress(scope: Scope, target: Target): Promise<void> {
  await rm(savedGrant(scope, target).path, { force: true });
  grants.delete(processGrant(scope, target));
}

/** Only a workspace decision needs copying into a temporary worktree. Global
 * consent and environment settings must stay revocable at the next request. */
export function hasWorkspaceModelGrant(scope: Scope, target: Target): boolean {
  return grants.has(processGrant(scope, target)) || (scope.localModelConsent === true && rememberedModelAddress(scope, target));
}

export function canContactModel(scope: Scope, target: Target): boolean {
  try {
    const address = modelAddress(target);
    if (localEndpoint(new URL(address)) && !target.apiKey && !Object.keys(target.headers ?? {}).length) return true;
    if (hasWorkspaceModelGrant(scope, target)) return true;
    // Recheck on each request. A separately launched CLI can choose its own endpoint.
    if ((scope.localModelConsent || scope.phoneModelConsent) && scope.codexMode === "native"
      && target.provider === "codex" && target.api === "codex"
      && readPermissionFile(scope.home).trustCodex) return true;
    const trusted = process.env.LUBAN_TRUST_MODEL_URL;
    return Boolean(trusted && providerAddress(trusted) === address);
  } catch { return false; }
}

export function modelDisclosure(target: Target): string {
  const address = modelAddress(target);
  return `允许在此工作区向 ${address}（${target.provider}）发送消息、工作区信息、所选文件/图片、工具结果及相应凭据吗？同意后适用于后续请求（含模型列表刷新），可能产生费用。此授权与工具执行权限分开。`;
}
