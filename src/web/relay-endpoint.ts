import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { BOX, DEVICE_ID, MAX_BOX, keyInfo, recordIv } from "./relay-protocol.js";
import { filterForwardedHeaders } from "./tunnel-frames.js";

function encrypt(key: ArrayBuffer, iv: Uint8Array, bytes: Buffer) {
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), iv);
  return Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

const SKEW = 90_000;

/** A new epoch on process start/rotation means the replay set need not be
 * persisted. Never evict a still-valid request, even at the capacity limit. */
export class RelayEndpoint {
  readonly epoch = randomBytes(16).toString("base64url");
  private readonly accepted = new Map<string, number>();
  private highWater = 0;

  constructor(private readonly master: Buffer, readonly device: string) {
    if (master.length !== 32 || !DEVICE_ID.test(device)) throw new Error("无效的配对配置");
  }

  active(key: Buffer) { return this.master.equals(key); }

  private derive(purpose: string) {
    return hkdfSync("sha256", this.master, Buffer.from(this.epoch, "base64url"), keyInfo(this.device, purpose), 32);
  }

  snapshot(value: unknown): string {
    const iv = randomBytes(12);
    return Buffer.concat([iv, encrypt(this.derive("meta"), iv, Buffer.from(JSON.stringify(value)))]).toString("base64url");
  }

  accept(box: string, now = Date.now()) {
    if (typeof box !== "string" || box.length > MAX_BOX || !BOX.test(box)) throw new Error("invalid envelope");
    const raw = Buffer.from(box, "base64url");
    const iv = raw.subarray(0, 12);
    const nonce = iv.toString("base64url");
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(this.derive("request")), iv);
    decipher.setAuthTag(raw.subarray(-16));
    const bytes = Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]);
    const { at, method, path, headers = {}, body } = JSON.parse(bytes.toString("utf8"));
    this.highWater = Math.max(this.highWater, now);
    for (const [id, expires] of this.accepted) {
      if (expires >= this.highWater) break;
      this.accepted.delete(id);
    }
    if (!Number.isSafeInteger(at) || Math.abs(at - this.highWater) > SKEW || this.accepted.has(nonce)
      || this.accepted.size >= 32768) throw new Error("stale or repeated request");
    if ((method !== "GET" && method !== "POST") || typeof path !== "string" || !path.startsWith("/api/")
      || /[\s\\#]/u.test(path) || (body !== undefined && typeof body !== "string")) throw new Error("invalid request");
    const url = new URL(path, "http://localhost");
    if (!url.pathname.startsWith("/api/") || /^\/api\/(?:account|auth|e2ee)(?:\/|$)/u.test(url.pathname)) throw new Error("invalid route");
    for (const field of ["token", "node", "relay_account"]) url.searchParams.delete(field);
    this.accepted.set(nonce, this.highWater + 2 * SKEW);
    const key = this.derive(`reply/${nonce}`);
    let sequence = 0;
    return {
      method, path: url.pathname + url.search, headers: filterForwardedHeaders(headers),
      body: body ? Buffer.from(body, "base64url") : undefined,
      record(type: number, data = Buffer.alloc(0) as Buffer) {
        const sealed = encrypt(key, recordIv(sequence++), Buffer.concat([Buffer.from([type]), data]));
        return sealed.toString("base64url") + "\n";
      },
    };
  }
}
