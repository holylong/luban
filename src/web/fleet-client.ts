import http from "node:http";
import https from "node:https";
import { readFile } from "node:fs/promises";
import type { LubanConfig } from "../core/types.js";
import { relayLaunchSettings } from "./relay-launch.js";
import { relayOrigin } from "./relay-access.js";
import { openDevice, pairingKey } from "./relay-crypto.js";
import { BOX_TYPE, DEVICE_ID, MAX_BOX, type SealedDevice } from "./relay-protocol.js";

export interface FleetAccess {
  relayUrl: string;
  deviceToken: string;
  relayCa?: string;
}

export async function fleetAccess(config: Pick<LubanConfig, "remote" | "sandbox">): Promise<FleetAccess> {
  if (!config.sandbox.allowNetwork) throw new Error("网络访问已禁用");
  const relay = relayLaunchSettings(config, { remote: true });
  if (!relay?.deviceToken) throw new Error("请先在两台电脑分别运行 luban login relay，登录同一个账号");
  return { relayUrl: relayOrigin(relay.relayUrl), deviceToken: relay.deviceToken,
    relayCa: relay.relayCa ? await readFile(relay.relayCa, "utf8") : undefined };
}

// Never follow redirects or use a URL from a discovery reply. Buffer only one
// bounded RPC, including the authenticated END, not the whole project.
async function post(access: FleetAccess, path: string, body: string, signal: AbortSignal): Promise<Response> {
  const origin = relayOrigin(access.relayUrl);
  const transport = origin.startsWith("https:") ? https : http;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = transport.request(origin + path, {
      method: "POST", ca: access.relayCa, signal: AbortSignal.any([signal, AbortSignal.timeout(65_000)]),
      headers: { "x-luban-device-token": access.deviceToken, "content-type": body ? BOX_TYPE : "application/json" },
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", chunk => {
        size += chunk.length;
        if (size > MAX_BOX) res.destroy(new Error("中继响应过大"));
        else chunks.push(chunk);
      });
      res.on("end", () => {
        if (res.statusCode !== 200) {
          const reason = res.statusCode === 401 ? "请重新运行 luban login relay" : res.statusCode === 404
            ? "请升级中继以支持 fleet" : `中继请求失败 (HTTP ${res.statusCode})，请检查接收端是否在线`;
          reject(new Error(reason));
        } else resolve(new Response(new Uint8Array(Buffer.concat(chunks)), {
          headers: { "content-type": res.headers["content-type"] ?? "" },
        }));
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

export async function fleetList(access: FleetAccess, signal: AbortSignal): Promise<SealedDevice[]> {
  const response = await post(access, "/tunnel/fleet/list", "", signal);
  const { nodes } = await response.json() as { nodes: SealedDevice[] };
  if (!Array.isArray(nodes) || nodes.length > 32 || nodes.some(node => typeof node?.id !== "string" || !DEVICE_ID.test(node.id)
    || node.online !== true || typeof node.snapshot !== "string" || node.snapshot.length > 2048)
    || new Set(nodes.map(node => node.id)).size !== nodes.length) {
    throw new Error("无效的接收端清单");
  }
  return nodes;
}

/** Only the caller's local terminal holds this capability. Never put it in a
 * model prompt, tool arguments, workspace settings or a persisted session. */
export async function pairFleet(access: FleetAccess, id: string, secret: string, signal: AbortSignal) {
  const device = (await fleetList(access, signal)).find(item => item.id === id);
  if (!device) throw new Error("未找到接收端。请确认两台电脑分别登录同一账号，并运行 luban fleet list 核对编号。");
  const key = await pairingKey(secret.trim()).catch(() => { throw new Error("请输入对方 fleet receive 显示的 43 位临时接收密钥"); });
  const peer = await openFleet(access, device, key);
  if (peer.paired) throw new Error("这是指定设备的接收窗口，请使用 luban fleet pair 配对后按别名发送");
  return peer;
}

/** Only expose capabilities from authenticated metadata, never raw names or
 * shell commands. The crypto key stays in the local channel closure. */
export async function openFleet(access: FleetAccess, device: SealedDevice, key: CryptoKey) {
  const { id } = device;
  const channel = await openDevice(device, key).catch(() => {
    throw new Error("接收端配对失败，请核对编号与本次接收密钥");
  });
  if (channel.meta.fleet !== 1 || typeof channel.meta.canRun !== "boolean") throw new Error("不是 Fleet 接收端");
  return {
    id, canRun: channel.meta.canRun as boolean,
    paired: channel.meta.paired === true,
    platform: /^[a-z0-9_-]{1,24}\/[a-z0-9_-]{1,24}$/u.test(channel.meta.name) ? String(channel.meta.name) : undefined,
    returnsArtifact: typeof channel.meta.returnsArtifact === "boolean" ? channel.meta.returnsArtifact as boolean : undefined,
    async call(input: unknown, abort: AbortSignal) {
      const response = await channel.fleet(JSON.stringify(input), box =>
        post(access, `/tunnel/fleet/send?node=${encodeURIComponent(id)}`, box, abort));
      const result = await response.json();
      if (!response.ok) throw new Error("接收端拒绝了请求，请检查任务状态或重新配对");
      return result;
    },
  };
}
