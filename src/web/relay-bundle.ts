import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Only these public files and the mobile entry's build graph belong on the relay.
const PUBLIC = ["mobile.html", "sw.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"];
const CHUNK = /^assets\/[\w-]+-[\w-]{8,}\.(?:js|css)$/u;
const MANIFEST = "mobile-integrity.json";
const MAX_BYTES = 16 * 1024 * 1024;

// The early theme picker in mobile.html is the sole inline script. Never grant
// permission to scripts by hashing whatever HTML happens to be on disk at boot.
export const MOBILE_CSP = [
  "default-src 'none'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'none'",
  "script-src 'self' 'sha256-RH3zR0bsmq855HPxho7+cwmLe1GtITE9awgS+UV0heE='", "style-src 'self'",
  "connect-src 'self'", "img-src 'self' data: blob:", "font-src 'self'", "manifest-src 'self'", "worker-src 'self'",
].join("; ");

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function mobilePin(value: string): string {
  const pin = value.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/u.test(pin)) throw new Error("LUBAN_RELAY_MOBILE_SHA256 必须是 64 位十六进制摘要");
  return pin;
}

async function readRegular(path: string, limit: number): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || !info.size || info.size > limit) throw new Error("手机资源类型或大小异常");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw new Error("手机资源已替换");
    // A concurrent writer must not turn a small file into an unbounded read.
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("手机资源大小已变更");
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

async function snapshot(root: string, names: string[]) {
  if (names.length > 128 || !PUBLIC.every(name => names.includes(name))
    || !names.some(name => /^assets\/mobile-[\w-]+\.js$/u.test(name))
    || names.some(name => !PUBLIC.includes(name) && !CHUNK.test(name))) throw new Error("手机资源清单无效");
  if (!(await lstat(join(root, "assets"))).isDirectory()) throw new Error("手机资源目录无效");
  const files = new Map<string, Buffer>();
  const hashes: Record<string, string> = {};
  let remaining = MAX_BYTES;
  for (const name of names.sort()) {
    const body = await readRegular(join(root, name), remaining);
    remaining -= body.length;
    files.set(name, body);
    hashes[name] = sha256(body);
  }
  return { files, manifest: Buffer.from(`${JSON.stringify(hashes)}\n`) };
}

/** Build only. Never derive a new reference manifest on the serving host. */
export async function writeMobileManifest(root: string, chunks: Iterable<string>): Promise<void> {
  const { manifest } = await snapshot(root, [...PUBLIC, ...chunks]);
  await writeFile(join(root, MANIFEST), manifest);
}

/** Authenticate the manifest before interpreting it. Only the exact bytes
 * checked here may be sent to a browser, even if disk contents change later. */
export async function loadMobileBundle(root: string, expected?: string) {
  if (!(await lstat(root)).isDirectory()) throw new Error("手机网页目录无效");
  const manifest = await readRegular(join(root, MANIFEST), 32 * 1024);
  const digest = sha256(manifest);
  if (expected !== undefined && digest !== mobilePin(expected)) throw new Error("手机资源清单与可信摘要不符");
  const checked = await snapshot(root, Object.keys(JSON.parse(manifest.toString("utf8"))));
  if (!manifest.equals(checked.manifest)) throw new Error("手机资源与清单不符");
  return { files: checked.files as ReadonlyMap<string, Buffer>, digest };
}
