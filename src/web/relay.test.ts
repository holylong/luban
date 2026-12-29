import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateTlsMaterial } from "./tls.js";
import { RelayAccountStore } from "./accounts.js";
import { LubanRelayServer } from "./relay.js";
import { TunnelClient } from "./tunnel.js";
import { pairingFile } from "./relay-pair.js";
import { BOX_TYPE, type SealedDevice } from "./relay-protocol.js";
import { openDevice, pairingKey } from "./client/relay-crypto.js";
import { VERSION } from "../version.js";
import { FRAME_CHUNK, FRAME_END, FRAME_HEAD, encodeFrame, encodeJsonFrame } from "./tunnel-frames.js";

// Exercise real sockets, long polls and streaming, but keep enrollment local.
async function enroll(accounts: RelayAccountStore) {
  const owner = await accounts.register("owner@example.test", "password-1");
  const session = await accounts.login(owner.email, "password-1");
  const deviceToken = await accounts.createDeviceToken(owner.id);
  return { cookie: `luban_account=${session.token}`, deviceToken, account: owner.id };
}

async function startFakeNode(): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://node.local");
    if (url.pathname === "/api/node") {
      const body = Buffer.from(JSON.stringify({ ok: true, name: "fake-node", version: VERSION, workspace: "/tmp/ws" }));
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": body.length });
      res.end(body);
      return;
    }
    if (url.pathname === "/api/echo" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", chunk => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json", "set-cookie": "luban_account=wrong" });
        res.end(JSON.stringify({ received: Buffer.concat(chunks).toString("utf8"), header: req.headers["x-custom"],
          cookie: req.headers.cookie, auth: req.headers.authorization, device: req.headers["x-luban-device-token"],
          queryToken: url.searchParams.get("token") }));
      });
      return;
    }
    if (url.pathname === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: job\ndata: {}\n\n");
      return;
    }
    if (url.pathname === "/api/slow") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" });
      res.write("data: one\n\n");
      const timer = setTimeout(() => { res.write("data: two\n\n"); res.end(); }, 150);
      res.on("close", () => clearTimeout(timer));
      return;
    }
    if (url.pathname === "/api/boom") {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("kaboom");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { server, port: address.port };
}

const identity = { deviceId: "dev-test-laptop", name: "fake-node", version: VERSION, workspace: "/tmp/ws" };

it("refuses accountless configurations instead of falling back to shared secrets", () => {
  expect(() => new LubanRelayServer()).toThrow(/账号库/u);
  expect(() => new LubanRelayServer({ accountsPath: " NONE " })).toThrow(/账号库/u);
  const accounts = new RelayAccountStore();
  expect(() => new LubanRelayServer({ accounts, host: "0.0.0.0" })).toThrow(/HTTPS/u);
  expect(() => new LubanRelayServer({ accounts, publicUrl: "http://relay.example" })).toThrow(/HTTPS/u);
  expect(new LubanRelayServer({ accounts, publicUrl: "https://relay.example/m/" }).publicBaseUrl()).toBe("https://relay.example");
});

describe("relay tunnel", () => {
  let relay: LubanRelayServer;
  let relayUrl: string;
  let node: Awaited<ReturnType<typeof startFakeNode>>;
  let tunnel: TunnelClient;
  let cookie: string;
  let deviceToken: string;
  const guest = (path: string, init: RequestInit = {}) => fetch(`${relayUrl}${path}`, { ...init, redirect: "manual" });
  const phone = (path: string, init: RequestInit = {}) => guest(path, { ...init, headers: { cookie, ...init.headers } });
  let home: string, account: string;
  const nodes = async () => (await (await phone("/relay/nodes")).json() as { nodes: SealedDevice[] }).nodes;
  const channel = async () => openDevice((await nodes())[0]!,
    await pairingKey(pairingFile(home, relayUrl, deviceToken).get().toString("base64url")));
  const workspace = async (path: string, init: RequestInit = {}) => (await channel()).fetch(path, init, account,
    (url, options) => phone(String(url), options));
  const outer = (id: string) => phone(`/api/e2ee?node=${id}&relay_account=${account}`, {
    method: "POST", headers: { "content-type": BOX_TYPE }, body: "A".repeat(64),
  });

  beforeEach(async () => {
    const accounts = new RelayAccountStore();
    relay = new LubanRelayServer({ accounts, pollWaitMs: 1000 });
    relayUrl = await relay.start();
    ({ cookie, deviceToken, account } = await enroll(accounts));
    home = mkdtempSync(join(tmpdir(), "luban-tunnel-"));
    node = await startFakeNode();
    tunnel = new TunnelClient({ home, relayUrl, deviceToken, localPort: node.port, ...identity });
    await tunnel.start();
    await expect.poll(async () => (await nodes())[0]?.online).toBe(true);
  });

  afterEach(async () => {
    tunnel.stop();
    await new Promise<void>(resolve => node.server.close(() => resolve()));
    await relay.stop();
    rmSync(home, { recursive: true, force: true });
  });

  it("only exposes the login shell, assets and service health to a guest", async () => {
    const health = await guest("/relay/health");
    expect(await health.json()).toEqual({ ok: true, service: "luban-relay", version: VERSION });
    const shell = await guest("/m/");
    expect(shell.status).toBe(200);
    expect(shell.headers.get("content-type")).toContain("text/html");
    expect(await shell.text()).toContain("luban");
    for (const path of ["/api/node", "/api/offline", "/relay/nodes", "/api/jobs"]) {
      const response = await guest(`${path}?token=old-phone`, { headers: {
        cookie: "luban_token=old-phone", authorization: "Bearer old-phone", "x-luban-token": "old-phone",
      } });
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ ok: false, auth_required: true });
    }
  });

  it("cleans old bookmarks without exchanging credentials for cookies", async () => {
    for (const path of ["/login?token=old", "/m?token=old", "/m/?token=old", "/m/index.html?token=old"]) {
      const response = await guest(path);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/m/");
      expect(response.headers.get("set-cookie")).toBeNull();
    }
  });

  it("rejects malformed cookies and device credentials used as a phone login", async () => {
    for (const value of ["%", deviceToken]) {
      const response = await guest(`/api/node?token=${value}`, { headers: { cookie: `luban_account=${value}` } });
      expect(response.status).toBe(401);
    }
  });

  it("never accepts phone sessions or shared node keys at tunnel endpoints", async () => {
    for (const path of ["/tunnel/register", "/tunnel/poll", "/tunnel/reply/unknown"]) {
      const response = await phone(path, { method: "POST", headers: { "x-luban-node-token": "old-key" }, body: "{}" });
      expect(response.status).toBe(401);
    }
  });

  it("forwards a proxied request to the node and streams the answer back", async () => {
    const response = await workspace("/api/node");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ name: "fake-node", workspace: "/tmp/ws" });
  });

  it("forwards method, body and custom headers but no credentials", async () => {
    const response = await workspace("/api/echo?token=obsolete", {
      method: "POST", headers: { "content-type": "application/json", "x-custom": "kept",
        authorization: "Bearer old", "x-luban-device-token": deviceToken },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.json()).toEqual({ received: '{"hello":"world"}', header: "kept", queryToken: null });
  });

  it("rejects cross-site mutations even with a valid session", async () => {
    const response = await phone("/api/echo", { method: "POST", headers: { origin: "https://other.example" } });
    expect(response.status).toBe(403);
    expect((await phone("/api/echo", { method: "POST", headers: { origin: relayUrl } })).status).toBe(426);
    expect((await phone("/api/events")).status).toBe(426);
    expect((await phone("/tunnel/register", { method: "POST", headers: { "x-luban-device-token": deviceToken },
      body: JSON.stringify({ device_id: identity.deviceId, workspace: "/tmp/ws" }) })).status).toBe(426);
  });

  it("does not redirect a stale or foreign device selection to another computer", async () => {
    expect((await outer("not-my-device")).status).toBe(503);
    expect((await workspace("/api/node")).status).toBe(200);
  });

  it("preserves the upstream status and body", async () => {
    const response = await workspace("/api/boom");
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("kaboom");
  });

  it("delivers SSE chunks while the stream is still open", async () => {
    const response = await workspace("/api/slow");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toContain("data: one");
    expect(decoder.decode((await reader.read()).value)).toContain("data: two");
    await reader.cancel().catch(() => undefined);
  });

  it("answers 503 offline and routes the stable device ID to the replacement after reconnect", async () => {
    const oldId = tunnel.nodeId;
    tunnel.stop();
    await expect.poll(async () => (await nodes())[0]?.online).toBe(false);
    const offline = await outer(identity.deviceId);
    expect(offline.status).toBe(503);
    expect(await offline.json()).toMatchObject({ ok: false });
    tunnel = new TunnelClient({ home, relayUrl, deviceToken, localPort: node.port, ...identity });
    await tunnel.start();
    await expect.poll(async () => (await nodes())[0]?.online).toBe(true);
    expect(tunnel.nodeId).not.toBe(oldId);
    expect(await nodes()).toHaveLength(1);
    expect((await workspace("/api/node")).status).toBe(200);
  });

  it("ends a live stream on rotation, refuses the retired phone, and accepts a new pairing", async () => {
    const old = await channel();
    const send = (url: RequestInfo | URL, init?: RequestInit) => phone(String(url), init);
    const response = await old.fetch("/api/events", { signal: AbortSignal.timeout(7000) }, account, send);
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    pairingFile(home, relayUrl, deviceToken).rotate();
    await expect(reader.read()).rejects.toThrow();
    await expect.poll(async () => {
      const current = (await nodes())[0];
      return current?.online && current.epoch !== old.epoch;
    }, { timeout: 5000 }).toBe(true);
    await expect(old.fetch("/api/node", {}, account, send)).rejects.toThrow();
    expect(await (await workspace("/api/node")).json()).toMatchObject({ name: "fake-node" });
  }, 10_000);

  it("delivers a request after the node's poll idled out", async () => {
    // Wait past one poll window to catch stale waiters swallowing requests.
    await new Promise(resolve => setTimeout(resolve, 1300));
    const reply = await workspace("/api/node", { signal: AbortSignal.timeout(3000) });
    expect(await reply.json()).toMatchObject({ name: "fake-node" });
  });

  it("tells the node to stop when the phone goes away", async () => {
    const controller = new AbortController();
    const pending = workspace("/api/slow", { signal: controller.signal }).catch(() => undefined);
    await expect.poll(() => relay.inFlightCount(), { interval: 10 }).toBe(1);
    controller.abort();
    await pending;
    await expect.poll(() => relay.inFlightCount()).toBe(0);
  });
});

it("writes a head frame the relay can parse", () => {
  const frame = encodeJsonFrame(FRAME_HEAD, { status: 204, headers: {} });
  expect(frame.readUInt8(0)).toBe(FRAME_HEAD);
  expect(encodeFrame(FRAME_CHUNK, "x").length).toBe(6);
  expect(encodeFrame(FRAME_END).length).toBe(5);
});

it("serves the login shell and gates the tunneled API over TLS with a private CA", async () => {
  const dir = mkdtempSync(join(tmpdir(), "luban-tls-test-"));
  const { ca, key, cert } = generateTlsMaterial({ hosts: ["127.0.0.1", "localhost"], dir });
  const accounts = new RelayAccountStore();
  const relay = new LubanRelayServer({ accounts, tls: { key, cert } });
  const relayUrl = await relay.start();
  const { cookie, deviceToken } = await enroll(accounts);
  const node = await startFakeNode();
  const tunnel = new TunnelClient({ home: dir, relayUrl, deviceToken, localPort: node.port, relayCa: ca, ...identity });
  function get(path: string, signedIn = false): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = httpsRequest(relayUrl + path, { ca, headers: signedIn ? { cookie } : {} }, res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(Buffer.from(chunk)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end();
    });
  }
  try {
    await tunnel.start();
    await expect.poll(() => tunnel.currentState).toBe("online");
    expect((await get("/m/")).status).toBe(200);
    expect((await get("/api/node")).status).toBe(401);
    expect((await get("/api/node", true)).status).toBe(426);
    const reply = await get("/relay/nodes", true);
    expect(reply.status).toBe(200);
    expect(reply.text).not.toContain("fake-node");
    const key = await pairingKey(pairingFile(dir, relayUrl, deviceToken).get().toString("base64url"));
    expect((await openDevice(JSON.parse(reply.text).nodes[0], key)).meta.name).toBe("fake-node");
  } finally {
    tunnel.stop();
    await new Promise<void>(resolve => node.server.close(() => resolve()));
    await relay.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
