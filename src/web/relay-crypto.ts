import { BOX, BOX_PATH, BOX_TYPE, DATA, DEVICE_ID, END, EPOCH, HEAD, MAX_BOX, keyInfo, recordIv, type SealedDevice } from "./relay-protocol.js";

const utf8 = new TextEncoder();
const text = new TextDecoder("utf-8", { fatal: true });
const bad = () => new Error("端到端验证失败，请检查配对密钥、电脑与手机时间及版本");

function encode(bytes: Uint8Array): string {
  let data = "";
  for (let i = 0; i < bytes.length; i += 8192) data += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(data).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decode(value: string) {
  const bytes = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const result = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) result[i] = bytes.charCodeAt(i);
  if (encode(result) !== value) throw bad();
  return result;
}

export async function pairingKey(value: string): Promise<CryptoKey> {
  if (!globalThis.crypto?.subtle) throw new Error("请用支持 Web Crypto 的浏览器通过 HTTPS 配对");
  if (!/^[\w-]{43}$/u.test(value)) throw new Error("请输入 luban pair 显示的 43 位配对密钥");
  return crypto.subtle.importKey("raw", decode(value), "HKDF", false, ["deriveKey"]);
}

/** Returned only after authenticating the encrypted device snapshot. No
 * server-supplied project, task or display name is used outside that box. */
export async function openDevice(device: SealedDevice, root: CryptoKey) {
  const { id, epoch, snapshot } = device;
  if (device.e2ee !== 1 || !DEVICE_ID.test(id) || (device.device_id && device.device_id !== id)
    || !epoch || !EPOCH.test(epoch) || !snapshot || snapshot.length > MAX_BOX || !BOX.test(snapshot)) throw bad();
  const salt = decode(epoch);
  const derive = (purpose: string) => crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt,
    info: utf8.encode(keyInfo(id, purpose)) }, root, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const sealed = decode(snapshot);
  const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12) }, await derive("meta"), sealed.subarray(12));
  const meta = JSON.parse(text.decode(bytes));
  if (typeof meta.name !== "string" || typeof meta.workspace !== "string" || !meta.projects) throw bad();
  const key = await derive("request");
  return {
    meta, epoch,
    async fetch(path: string, init: RequestInit, account: string, send: typeof fetch = fetch) {
      if (!account || meta.fleet) throw bad();
      return exchange(path, init, box => send(`${BOX_PATH}?node=${encodeURIComponent(id)}&relay_account=${encodeURIComponent(account)}`, {
        method: "POST", headers: { "content-type": BOX_TYPE }, body: box, signal: init.signal,
        redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
      }));
    },
    async fleet(body: string, send: (box: string) => Promise<Response>) {
      if (meta.fleet !== 1) throw bad();
      return exchange("/api/fleet", { method: "POST", body }, send);
    },
  };

  async function exchange(path: string, init: RequestInit, send: (box: string) => Promise<Response>) {
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    let body: string | undefined;
    if (init.body != null) {
      const payload = new Response(init.body, { headers });
      if (payload.headers.has("content-type")) headers.set("content-type", payload.headers.get("content-type")!);
      body = encode(new Uint8Array(await payload.arrayBuffer()));
    }
    const input = utf8.encode(JSON.stringify({ at: Date.now(), method, path, headers: Object.fromEntries(headers), body }));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, input);
    const box = encode(iv) + encode(new Uint8Array(encrypted));
    if (box.length > MAX_BOX) throw new Error("加密请求过大");
    const replyKey = await derive(`reply/${encode(iv)}`);
    const response = await send(box);
    // Outer errors are transport errors, never trusted as job receipts.
    if (response.status === 401) throw new Error("请重新登录中继");
    if (response.status === 503) throw new Error("电脑已离线或暂不可用");
    if (response.status !== 200 || response.headers.get("content-type") !== BOX_TYPE || !response.body) throw bad();
    return openResponse(response.body, replyKey);
  }
}

/** Authenticated NDJSON-sized records, not a buffered response. Only a verified
 * END can close a stream successfully; partial reads and early EOF fail. */
async function openResponse(body: ReadableStream<Uint8Array>, key: CryptoKey): Promise<Response> {
  const reader = body.getReader();
  let pending = "";
  let sequence = 0;
  async function next() {
    while (!pending.includes("\n")) {
      const result = await reader.read();
      if (result.done || pending.length > MAX_BOX) throw bad();
      pending += text.decode(result.value);
    }
    const end = pending.indexOf("\n");
    if (end > MAX_BOX) throw bad();
    const raw = decode(pending.slice(0, end));
    pending = pending.slice(end + 1);
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: recordIv(sequence++) }, key, raw));
  }
  const cancel = () => reader.cancel().catch(() => undefined);
  try {
    const first = await next();
    if (first[0] !== HEAD) throw bad();
    const { status, headers } = JSON.parse(text.decode(first.subarray(1)));
    if (status === 204 || status === 205 || status === 304) {
      const last = await next();
      if (last.length !== 1 || last[0] !== END) throw bad();
      await cancel();
      return new Response(null, { status, headers });
    }
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      async pull(controller) {
        try {
          const frame = await next();
          if (frame[0] === DATA) controller.enqueue(frame.subarray(1));
          else if (frame[0] === END && frame.length === 1) { controller.close(); await cancel(); }
          else throw bad();
        } catch (error) { controller.error(error); await cancel(); }
      }, cancel,
    });
    return new Response(stream, { status, headers });
  } catch (error) { await cancel(); throw error; }
}
