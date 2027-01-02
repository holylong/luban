import { createHash, randomBytes } from "node:crypto";
import type { FleetPeer } from "../core/mesh/fleet-send.js";
import type { LubanConfig } from "../core/types.js";
import { fleetAccess, fleetList, openFleet, type FleetAccess } from "./fleet-client.js";
import { fleetSender } from "./fleet-identity.js";
import { checkAlias, fleetStore, type FleetGrant } from "./fleet-store.js";
import { pairingKey } from "./relay-crypto.js";
import { relayOrigin } from "./relay-access.js";
import { relayLaunchSettings } from "./relay-launch.js";
import type { SealedDevice } from "./relay-protocol.js";

type Approval = (question: string, signal: AbortSignal) => Promise<boolean>;
const senderFor = (relay: FleetAccess, id: string) => fleetSender(createHash("sha256").update(relay.deviceToken).digest("hex"), id);
const fingerprint = (tag: string) => tag.slice(0, 12).toUpperCase();

/** Pin the original enrollment. Never send a newly saved token to a previous
 * relay or let an open terminal switch accounts behind an approval. */
function checkEnrollment(config: LubanConfig, relay: FleetAccess) {
  const settings = relayLaunchSettings(config, { remote: true });
  if (!config.sandbox.allowNetwork || !settings || settings.deviceToken !== relay.deviceToken || relayOrigin(settings.relayUrl) !== relay.relayUrl) {
    throw new Error("设备登录或网络权限已更改，请重新启动 luban");
  }
}

/** Only the local pair command has the bootstrap key. Find the matching
 * encrypted announcement locally, without sending the key or guessing by name. */
export async function pairByKey(config: LubanConfig, relay: FleetAccess, alias: string, input: string,
  signal: AbortSignal, print: (message: string) => void) {
  checkAlias(alias);
  checkEnrollment(config, relay);
  const store = fleetStore(config.home, relay);
  const grants = await store.read();
  if (grants.some(g => g.alias.toLowerCase() === alias.toLowerCase())) throw new Error("别名已存在，请先核对 luban fleet list");
  const key = input.trim();
  const root = await pairingKey(key).catch(() => { throw new Error("请输入对方 fleet receive --from 显示的 43 位密钥"); });
  const nodes = await fleetList(relay, signal);
  const matches = (await Promise.all(nodes.map(node => openFleet(relay, node, root).catch(() => undefined)))).filter(p => p?.paired);
  const peer = matches[0];
  if (matches.length !== 1 || !peer) throw new Error("没有唯一匹配的设备。请检查同账号登录、接收密钥以及对方是否运行 fleet receive --from");
  if (grants.some(g => g.id === peer.id)) throw new Error("此设备已配对，请核对 luban fleet list");
  const sender = senderFor(relay, peer.id);
  print(`配对 ${alias} · ${peer.id}。请在接收端核对设备指纹 ${fingerprint(sender)}，一致后 45 秒内确认。`);
  const reply = await peer.call({ op: "pair" }, signal);
  if (reply?.paired !== sender) throw new Error("设备未同意配对或指纹不符，请检查双方和中继版本");
  checkEnrollment(config, relay);
  await store.add({ direction: "send", alias, id: peer.id, sender, key });
}

/** A saved receive window accepts exactly one other enrollment. Reopening
 * reuses its key but not its epoch, cache, approvals, command or output path. */
export async function receiveGrant(config: LubanConfig, relay: FleetAccess, alias: string, signal: AbortSignal, approve: Approval) {
  checkAlias(alias);
  const store = fleetStore(config.home, relay);
  let grant = (await store.foreground()).find(g => g.alias.toLowerCase() === alias.toLowerCase());
  if (grant && (grant.direction !== "receive" || grant.alias !== alias)) throw new Error("此别名已占用，请核对 luban fleet list");
  const id = grant?.id ?? `recv-${randomBytes(16).toString("hex")}`;
  const key = grant ? Buffer.from(grant.key, "base64url") : randomBytes(32);
  let pending = false;
  async function check() {
    signal.throwIfAborted();
    checkEnrollment(config, relay);
    const records = await store.foreground();
    if (grant) await store.assertCurrent(grant, records);
  }
  return {
    id, key, check, get saved() { return Boolean(grant); },
    protect(handle: (body: Buffer) => Promise<unknown>) {
      return async (body: Buffer, sender?: string) => {
        if (typeof sender !== "string" || !/^[a-f0-9]{64}$/u.test(sender)) throw new Error("中继不支持设备授权，请先升级");
        await check();
        const pairing = body.length < 128 && JSON.parse(body.toString("utf8"))?.op === "pair";
        if (!grant) {
          if (!pairing || pending) throw new Error("请先完成设备配对");
          pending = true;
          try {
            const timeout = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
            const accepted = await approve(`仅当发送端显示的指纹也是 ${fingerprint(sender)} 时，才将它记为「${alias}」。允许保存配对？`, timeout);
            if (!accepted) return { paired: false };
            timeout.throwIfAborted();
            await check();
            const record: FleetGrant = { alias, direction: "receive", id, sender, key: key.toString("base64url") };
            await store.add(record);
            grant = record;
          } finally { pending = false; }
        }
        if (sender !== grant.sender) throw new Error("设备未获授权");
        return pairing ? { paired: sender } : handle(body);
      };
    },
  };
}

export interface FleetDevice {
  alias: string;
  state: "online" | "offline" | "unverified";
  platform?: string;
  canRun?: boolean;
  returnsArtifact?: boolean;
}
export interface FleetDirectory {
  devices(signal: AbortSignal): Promise<FleetDevice[]>;
  connect(alias: string, signal: AbortSignal): Promise<FleetPeer>;
}

export function deviceLabel(device: FleetDevice): string {
  const { alias, state, platform, canRun, returnsArtifact } = device;
  if (state !== "online") return `${alias} · ${state === "offline" ? "离线" : "验证失败，请核对配对"}`;
  return `${alias} · 在线 · ${platform ?? "未知平台"} · ${canRun ? (returnsArtifact ? "预设命令 + 产物回传" : "预设命令") : "仅接收"}`;
}

/** No network on TUI startup. Pin alias → grant for the lifetime of the
 * terminal. An alias deleted and re-used cannot redirect a pending approval. */
export async function fleetDirectory(config: LubanConfig, relay: FleetAccess) {
  const store = fleetStore(config.home, relay);
  const grants = await store.read();
  const outgoing = grants.filter(g => g.direction === "send");
  async function resolve(grant: FleetGrant, node: SealedDevice) {
    const peer = await openFleet(relay, node, await pairingKey(grant.key));
    if (!peer.paired || grant.sender !== senderFor(relay, peer.id)) throw new Error("设备身份不匹配");
    return peer;
  }
  async function list(signal: AbortSignal) {
    checkEnrollment(config, relay);
    const nodes = await fleetList(relay, signal);
    const current = await store.read();
    const devices = await Promise.all(outgoing.map(async (grant): Promise<FleetDevice> => {
      const { alias } = grant;
      const node = nodes.find(item => item.id === grant.id);
      try {
        await store.assertCurrent(grant, current);
        if (!node) return { alias, state: "offline" };
        const { platform, canRun, returnsArtifact } = await resolve(grant, node);
        return { alias, state: "online", platform, canRun, returnsArtifact };
      } catch { return { alias, state: "unverified" }; }
    }));
    const unknown = nodes.filter(node => !outgoing.some(g => g.id === node.id)).map(node => node.id);
    return { devices, unknown };
  }
  const directory: FleetDirectory = {
    async devices(signal) { return (await list(signal)).devices; },
    async connect(alias, signal) {
      const grant = outgoing.find(g => g.alias === alias);
      if (!grant) throw new Error("未配对的设备别名，请核对 luban fleet list 或重启终端刷新配对。不要尝试其他设备。");
      const check = async () => { checkEnrollment(config, relay); await store.assertCurrent(grant); };
      await check();
      const node = (await fleetList(relay, signal)).find(item => item.id === grant.id);
      if (!node) throw new Error(`${alias} 离线，请在对方检查 luban fleet status 或打开对应的 fleet receive --from 窗口`);
      const peer = await resolve(grant, node);
      return { id: alias, canRun: peer.canRun, returnsArtifact: peer.returnsArtifact,
        async call(input, abort) { await check(); return peer.call(input, abort); } };
    },
  };
  return { directory, list, hasTargets: outgoing.length > 0, incoming: grants.filter(g => g.direction === "receive").map(g => g.alias),
    background: grants.find(g => g.background)?.alias };
}

export async function terminalFleet(config: LubanConfig): Promise<FleetDirectory | undefined> {
  if (!config.remote.enabled || !config.sandbox.allowNetwork || !relayLaunchSettings(config, { remote: true })?.deviceToken) return undefined;
  const { directory, hasTargets } = await fleetDirectory(config, await fleetAccess(config));
  return hasTargets ? directory : undefined;
}
