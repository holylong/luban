import { openDevice, pairingKey } from "./relay-crypto.js";
import { machineIdForDevice, type RelayMachineInstance } from "./mobile-machines.js";
import type { SealedDevice } from "../relay-protocol.js";

// Deliberately memory-only. The relay serves this origin's JS, so never grant a
// future page access to a saved key. Re-pair on reload or after switching logins.
const roots = new Map<string, CryptoKey>();
const channels = new Map<string, Awaited<ReturnType<typeof openDevice>>>();
let owner = "";
let generation = 0;

export function clearPairings() {
  generation++;
  owner = "";
  roots.clear();
  channels.clear();
}

export async function pairDevice(account: string, device: SealedDevice, secret: string) {
  const current = generation;
  const key = await pairingKey(secret.trim());
  await openDevice(device, key);
  if (current !== generation || owner !== account) throw new Error("登录状态已改变");
  roots.set(machineIdForDevice(device), key);
}

export type MobileDevice = RelayMachineInstance & SealedDevice & { locked?: boolean };
export async function unlockDevices(account: string, list: SealedDevice[], signal?: AbortSignal): Promise<MobileDevice[]> {
  if (!account) throw new Error("缺少登录账号");
  if (owner !== account) { clearPairings(); owner = account; }
  const current = generation;
  const next = new Map<string, Awaited<ReturnType<typeof openDevice>>>();
  const devices = await Promise.all(list.map(async item => {
    const machine = machineIdForDevice(item);
    const key = roots.get(machine);
    const locked = { id: item.id, device_id: item.id, online: item.online, epoch: item.epoch, snapshot: item.snapshot,
      e2ee: item.e2ee, name: `电脑 ${machine.slice(-6)}`, workspace: "", version: "", projects: {}, locked: true,
      last_seen: Number((item as MobileDevice).last_seen) || 0, connected_at: Number((item as MobileDevice).connected_at) || 0 };
    if (!key) return locked;
    try {
      const channel = await openDevice(item, key);
      next.set(item.id, channel);
      const { name, workspace, version, projects, status } = channel.meta;
      return { ...locked, name, workspace, version, projects, status, locked: false };
    } catch { return locked; }
  }));
  if (signal?.aborted || current !== generation) throw new Error("登录状态已改变");
  channels.clear();
  for (const [id, channel] of next) channels.set(id, channel);
  for (const id of roots.keys()) if (!devices.some(device => machineIdForDevice(device) === id)) roots.delete(id);
  return devices;
}

export function pairedFetch(account: string, node: string | undefined, path: string, init: RequestInit = {}) {
  const channel = node && owner === account && channels.get(node);
  if (!channel) throw new Error("请先在「设备」中配对电脑，或刷新设备列表");
  return channel.fetch(path, init, account);
}

/** Native EventSource can only issue plaintext GETs. Use a sealed fetch and
 * parse the local server's SSE events incrementally, reconnecting with a new IV. */
export class PairedEvents extends EventTarget {
  private readonly controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  onopen?: () => void;
  onerror?: () => void;
  constructor(private account: string, private node: string) {
    super();
    queueMicrotask(() => void this.connect());
  }
  close() { clearTimeout(this.timer); this.controller.abort(); }
  private async connect() {
    const { signal } = this.controller;
    if (signal.aborted) return;
    try {
      const response = await pairedFetch(this.account, this.node, "/api/events", { signal });
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) throw new Error();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      try {
        if (!signal.aborted) this.onopen?.();
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done || signal.aborted) break;
          pending += decoder.decode(value, { stream: true });
          const messages = pending.split(/\r?\n\r?\n/u);
          pending = messages.pop()!;
          if (pending.length > 16 * 1024 * 1024) throw new Error();
          for (const item of messages) {
            const event = /^event: *(.*)$/mu.exec(item)?.[1];
            if (!event) continue;
            const data = item.split(/\r?\n/u).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
            this.dispatchEvent(new MessageEvent(event, { data }));
          }
        }
      } finally { await reader.cancel().catch(() => undefined); }
    } catch { /* polling continues while the event stream reconnects */ }
    if (!signal.aborted) {
      this.onerror?.();
      this.timer = setTimeout(() => void this.connect(), 3000);
    }
  }
}
