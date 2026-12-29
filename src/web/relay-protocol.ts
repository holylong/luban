/** v1 is deliberately the only workspace protocol. Keep Android's RelayCrypto in sync. */
export const BOX_PATH = "/api/e2ee";
export const BOX_TYPE = "application/x-luban-e2ee";
export const MAX_BOX = 4 * 1024 * 1024;
export const DEVICE_ID = /^[a-zA-Z0-9_-]{6,80}$/u;
export const EPOCH = /^[a-zA-Z0-9_-]{22}$/u;
export const BOX = /^[a-zA-Z0-9_-]{38,}$/u;
export const HEAD = 1, DATA = 2, END = 3, FAIL = 4;

/** HKDF salt is a fresh, computer-generated 128-bit epoch. Requests and
 * snapshots carry random 96-bit GCM IVs. Each response has its own key, bound
 * to the authenticated request IV. Its record number is the 96-bit GCM IV. */
export function keyInfo(device: string, purpose: string): string {
  return `luban/relay/1/${device}/${purpose}`;
}

export function recordIv(sequence: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= 0xffffffff) throw new Error("加密流过长");
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, sequence);
  return iv;
}

export interface SealedDevice {
  id: string;
  device_id?: string;
  online: boolean;
  e2ee?: number;
  epoch?: string;
  snapshot?: string;
}
