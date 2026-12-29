import { lookup } from "node:dns/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";

// Unlike the workspace browser, conversational links must not be a proxy to
// local services (including luban's own loopback file API). DNS may change
// between requests: validate each redirect and connect to the checked IP.
const reserved = new BlockList();
for (const [start, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) reserved.addSubnet(start, bits);
const unicast = new BlockList();
unicast.addSubnet("2000::", 3, "ipv6");
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");

function publicAddress(address: string): boolean {
  return isIP(address) === 4 ? !reserved.check(address)
    : unicast.check(address, "ipv6") && !reserved.check(address, "ipv6");
}

export async function publicPage(url: URL, signal: AbortSignal, headers: Record<string, string>) {
  for (let hops = 0; hops <= 5; hops++) {
    signal.throwIfAborted();
    if (!/^https?:$/u.test(url.protocol) || url.username || url.password) throw new Error("Expected a public HTTP(S) link");
    const host = url.hostname.replace(/^\[|\]$/gu, "");
    const entries = await lookup(host, { all: true, order: "ipv4first" });
    if (!entries.length || !entries.every(entry => publicAddress(entry.address))) throw new Error("聊天模式只允许读取公网链接");
    const message = await new Promise<IncomingMessage>((resolve, reject) => {
      const get = url.protocol === "https:" ? httpsGet : httpGet;
      get(url, { agent: false, signal, headers, family: entries[0]!.family,
        lookup: (_host, _options, done) => done(null, entries[0]!.address, entries[0]!.family),
      }, resolve).on("error", reject);
    });
    const status = message.statusCode ?? 500;
    if (status < 200 || status >= 300) {
      message.destroy();
      if (![301, 302, 303, 307, 308].includes(status) || !message.headers.location) throw new Error(`web HTTP ${status}`);
      url = new URL(message.headers.location, url);
      continue;
    }
    if (status === 204 || status === 205) { message.destroy(); throw new Error("web response has no body"); }
    const info = new Headers();
    for (const key of ["content-length", "content-type"] as const) if (message.headers[key]) info.set(key, message.headers[key]);
    return { ok: true as const, headers: info, body: Readable.toWeb(message) as ReadableStream<Uint8Array>, url: url.href };
  }
  throw new Error("Too many redirects");
}
