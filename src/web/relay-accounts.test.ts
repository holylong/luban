import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { openDevice, pairingKey } from "./client/relay-crypto.js";
import { pairingFile } from "./relay-pair.js";
import { randomBytes } from "node:crypto";
import { fleetList, pairFleet } from "./fleet-client.js";
import { execFileSync } from "node:child_process";
import { fleetReceiver } from "../core/mesh/fleet-receiver.js";
import { fleetSnapshot, FLEET_CHUNK } from "../core/mesh/fleet-snapshot.js";
import { sendFleet } from "../core/mesh/fleet-send.js";
import { sha256 } from "../core/mesh/sync.js";
import { defaultSandboxSettings } from "../core/sandbox.js";
import { BOX_TYPE, type SealedDevice } from "./relay-protocol.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LubanRelayServer } from "./relay.js";
import { TunnelClient } from "./tunnel.js";
import { instanceDeviceId } from "./device-id.js";
import { VERSION } from "../version.js";

/** Accounts are the multi-device path: one phone login, many enrolled laptops. */

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

async function startFakeNode(): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://node.local");
    if (url.pathname === "/api/echo" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", chunk => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        const body = Buffer.from(JSON.stringify({ ok: true, received: Buffer.concat(chunks).toString("utf8") }));
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": body.length });
        res.end(body);
      });
      return;
    }
    const body = Buffer.from(JSON.stringify({ ok: true, name: "fake-node", version: VERSION, workspace: "/tmp/ws" }));
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": body.length });
    res.end(body);
  });
  return { server, port: await listen(server) };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check().catch(() => false)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("timed out");
}

function sessionCookie(response: Response): string {
  const getSetCookie = (response.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const all = getSetCookie ? getSetCookie.call(response.headers) : [response.headers.get("set-cookie") || ""];
  const value = all.map(item => item.split(";")[0]!).find(item => item.startsWith("luban_account="));
  if (!value) throw new Error(`no account cookie: ${all.join(" | ")}`);
  return value;
}

describe("relay accounts", () => {
  let relay: LubanRelayServer;
  let relayUrl: string;
  let node: { server: Server; port: number };
  let root: string;
  let tunnel: TunnelClient | undefined;

  const call = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${relayUrl}${path}`, { ...init, headers: { ...init.headers }, redirect: "manual" });

  async function register(email: string): Promise<string> {
    const response = await call("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "password-1" }),
    });
    expect(response.status).toBe(200);
    return sessionCookie(response);
  }

  async function enroll(cookie: string): Promise<string> {
    const response = await call("/api/account/device-token", { method: "POST", headers: { cookie } });
    expect(response.status).toBe(200);
    const body = await response.json() as { token: string; command: string };
    expect(body.command).toBe(`luban login relay ${relayUrl} --device-token-stdin`);
    expect(body.command).not.toContain(body.token);
    return body.token;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "luban-relay-accounts-"));
    relay = new LubanRelayServer({
      host: "127.0.0.1", port: 0,
      accountsPath: join(root, "accounts.json"),
    });
    relayUrl = await relay.start();
    node = await startFakeNode();
  });

  afterEach(async () => {
    tunnel?.stop();
    tunnel = undefined;
    await new Promise<void>(resolve => node.server.close(() => resolve()));
    await relay.stop();
    await rm(root, { recursive: true, force: true });
  });

  it("keeps the phone console public but gates account APIs", async () => {
    const page = await call("/m/");
    expect(page.status).toBe(200);
    const me = await call("/api/auth/me");
    expect(me.status).toBe(401);
    const nodes = await call("/relay/nodes");
    expect(nodes.status).toBe(401);
  });

  it("registers, stores the session cookie and logs out", async () => {
    const cookie = await register("owner@example.com");
    const me = await call("/api/auth/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    const { account } = await me.json();
    expect(account.email).toBe("owner@example.com");
    expect(await (await call("/relay/nodes", { headers: { cookie } })).json()).toMatchObject({ account_id: account.id });
    const crossSite = await call("/api/auth/logout", { method: "POST", headers: { cookie, origin: "https://other.test" } });
    expect(crossSite.status).toBe(403);
    expect((await call("/api/auth/me", { headers: { cookie } })).status).toBe(200);

    const logout = await call("/api/auth/logout", { method: "POST", headers: { cookie } });
    expect(logout.status).toBe(200);
    expect((await call("/api/auth/me", { headers: { cookie } })).status).toBe(401);
  });

  it("rejects a stale tab's account selection before enrollment, revocation, proxying or logout", async () => {
    const owner = await register("owner@example.com");
    const { account } = await (await call("/api/auth/me", { headers: { cookie: owner } })).json();
    const cookie = await register("other@example.com");
    const query = `?relay_account=${encodeURIComponent(account.id)}`;
    for (const [path, method] of [["/relay/nodes", "GET"], ["/api/events", "GET"], ["/api/jobs", "POST"],
      ["/api/account/device-token", "POST"], ["/api/account/devices/laptop", "DELETE"], ["/api/auth/logout", "POST"]]) {
      expect((await call(path + query, { method, headers: { cookie } })).status).toBe(401);
    }
    expect((await call("/relay/nodes" + query)).status).toBe(401);
    expect((await call("/relay/nodes" + query, { headers: { cookie: owner } })).status).toBe(200);
    expect((await call("/api/auth/me", { headers: { cookie } })).status).toBe(200);
  });

  it("shows an enrolled device with its live job status and scopes it to the account", async () => {
    const cookie = await register("owner@example.com");
    await enroll(cookie);
    const token = await enroll(cookie);
    tunnel = new TunnelClient({
      home: root, relayUrl,
      deviceToken: token,
      deviceId: "dev-aaaaaaaaaaaaaaaa",
      localPort: node.port,
      name: "laptop",
      version: VERSION,
      workspace: "/tmp/ws",
      status: () => ({
        updated_at: Date.now() / 1000,
        model: "test/model",
        sessions: [],
        jobs: [{
          id: "job-1", title: "Fix the build", instruction: "fix it", status: "working",
          progress: 42, updated_at: Date.now() / 1000, session_id: "session-1",
        }],
      }),
    });
    await tunnel.start();
    await waitFor(async () => {
      const reply = await call("/relay/nodes", { headers: { cookie } });
      const body = await reply.json() as { nodes: SealedDevice[] };
      return body.nodes.some(item => item.id === "dev-aaaaaaaaaaaaaaaa" && item.online && item.snapshot);
    });

    const nodes = await call("/relay/nodes", { headers: { cookie } });
    const body = await nodes.json() as { account_id: string; nodes: SealedDevice[] };
    for (const visible of [JSON.stringify(body), await readFile(join(root, "accounts.json"), "utf8")]) {
      expect(visible).not.toMatch(/laptop|\/tmp\/ws|test\/model|Fix the build|fix it|job-1|session-1/u);
    }
    const key = await pairingKey(pairingFile(root, relayUrl, token).get().toString("base64url"));
    const channel = await openDevice(body.nodes[0]!, key);
    expect(channel.meta).toMatchObject({
      name: "laptop",
      status: { model: "test/model", jobs: [{ id: "job-1", session_id: "session-1" }] },
    });

    const proxied = await channel.fetch("/api/echo", {
      method: "POST", headers: { "content-type": "text/plain" }, body: "hello",
    }, body.account_id, (path, init) => call(String(path), { ...init, headers: { ...init?.headers, cookie } }));
    expect(proxied.status).toBe(200);
    expect(await proxied.json()).toMatchObject({ ok: true, received: "hello" });

    // A different account sees no devices and cannot address the first account's device.
    const other = await register("other@example.com");
    const otherNodes = await call("/relay/nodes", { headers: { cookie: other } });
    const foreign = await otherNodes.json();
    expect(foreign.nodes).toEqual([]);
    const denied = await call(`/api/e2ee?node=dev-aaaaaaaaaaaaaaaa&relay_account=${foreign.account_id}`, {
      method: "POST", headers: { cookie: other, "content-type": BOX_TYPE }, body: "A".repeat(64),
    });
    expect(denied.status).toBe(503);
  });

  it("lists separate workspaces from one machine as separate nodes", async () => {
    const cookie = await register("owner@example.com");
    const token = await enroll(cookie);
    // A second computer logs in separately; its token must not replace the first.
    const secondToken = await enroll(cookie);
    const home = join(root, "home");
    const apiId = instanceDeviceId(home, "/tmp/api");
    const webId = instanceDeviceId(home, "/tmp/web");
    const first = new TunnelClient({
      home, relayUrl, deviceToken: token, deviceId: apiId,
      localPort: node.port, name: "laptop · api", version: VERSION, workspace: "/tmp/api",
    });
    const second = new TunnelClient({
      home, relayUrl, deviceToken: secondToken, deviceId: webId,
      localPort: node.port, name: "laptop · web", version: VERSION, workspace: "/tmp/web",
    });
    await first.start();
    await second.start();
    try {
      await waitFor(async () => {
        const body = await (await call("/relay/nodes", { headers: { cookie } })).json() as { nodes?: Array<{ id: string; online: boolean }> };
        return body.nodes?.length === 2 && body.nodes.every(item => item.online);
      });
      const body = await (await call("/relay/nodes", { headers: { cookie } })).json() as { nodes: SealedDevice[] };
      const opened = await Promise.all(body.nodes.map(async item => {
        const secret = pairingFile(home, relayUrl, item.id === apiId ? token : secondToken).get();
        return { id: item.id, ...(await openDevice(item, await pairingKey(secret.toString("base64url")))).meta };
      }));
      expect(opened).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: apiId, name: "laptop · api", workspace: "/tmp/api" }),
        expect.objectContaining({ id: webId, name: "laptop · web", workspace: "/tmp/web" }),
      ]));
    } finally {
      first.stop();
      second.stop();
    }
  });

  it("persists devices after they go offline and removes them", async () => {
    const cookie = await register("owner@example.com");
    const token = await enroll(cookie);
    tunnel = new TunnelClient({
      home: root, relayUrl, deviceToken: token, deviceId: "dev-bbbbbbbbbbbbbbbb",
      localPort: node.port, name: "desktop", version: VERSION, workspace: "/tmp/ws",
    });
    await tunnel.start();
    await waitFor(async () => {
      const body = await (await call("/api/account/devices", { headers: { cookie } })).json() as { devices?: unknown[] };
      return Boolean(body.devices?.length);
    });
    tunnel.stop();
    await waitFor(async () => {
      const body = await (await call("/api/account/devices", { headers: { cookie } })).json() as { devices?: Array<{ online: boolean }> };
      return body.devices?.[0]?.online === false;
    });
    const path = "/api/account/devices/dev-bbbbbbbbbbbbbbbb";
    const other = await register("other@example.com");
    expect(await (await call(path, { method: "DELETE", headers: { cookie: other } })).json()).toMatchObject({ removed: false });
    const remove = await call(path, { method: "DELETE", headers: { cookie } });
    expect(remove.status).toBe(200);
    expect(await remove.json()).toMatchObject({ removed: true });
    expect((await call("/tunnel/register", { method: "POST", headers: { "x-luban-device-token": token },
      body: JSON.stringify({ device_id: "dev-bbbbbbbbbbbbbbbb" }) })).status).toBe(401);
    expect((await (await call("/api/account/devices", { headers: { cookie } })).json() as { devices: unknown[] }).devices).toEqual([]);
  });

  it("binds polls and replies to the registering credential and revokes it on removal", async () => {
    const owner = await register("owner@example.com");
    const token = await enroll(owner);
    const sibling = await enroll(owner);
    const other = await enroll(await register("other@example.com"));
    const sealed = { e2ee: 1, epoch: "A".repeat(22), snapshot: "A".repeat(64) };
    const attach = (key: string, id: string) => call("/tunnel/register", {
      method: "POST", headers: { "x-luban-device-token": key },
      body: JSON.stringify({ device_id: id, ...sealed }),
    });
    const registered = await (await attach(token, "device-one")).json() as { node_id: string };
    expect(registered).not.toHaveProperty("access_url");
    expect((await call("/api/node?token=legacy-phone")).status).toBe(401);
    const poll = (key: string) => call("/tunnel/poll", {
      method: "POST", headers: { "x-luban-device-token": key }, body: JSON.stringify({ node_id: registered.node_id, ...sealed }),
    });
    for (const key of [other, sibling]) expect((await poll(key)).status).toBe(403);
    const { account_id } = await (await call("/relay/nodes", { headers: { cookie: owner } })).json();
    const pending = call(`/api/e2ee?node=device-one&relay_account=${account_id}`, {
      method: "POST", headers: { cookie: owner, "content-type": BOX_TYPE }, body: "A".repeat(64),
    });
    const { messages } = await (await poll(token)).json() as { messages: Array<{ id: string }> };
    for (const key of [other, sibling]) {
      const response = await call(`/tunnel/reply/${messages[0]!.id}`, {
        method: "POST", headers: { "x-luban-device-token": key, "x-luban-node-id": registered.node_id },
      });
      expect(response.status).toBe(403);
      expect(relay.inFlightCount()).toBe(1);
    }
    await attach(token, "device-one-extra");
    await attach(sibling, "device-two");
    const removed = await call("/api/account/devices/device-one", { method: "DELETE", headers: { cookie: owner } });
    expect(removed.status).toBe(200);
    expect((await pending).status).toBe(503);
    expect((await poll(token)).status).toBe(401);
    expect((await attach(token, "device-one")).status).toBe(401);
    expect((await attach(sibling, "device-two")).status).toBe(200);
    const result = await (await call("/relay/nodes", { headers: { cookie: owner } })).json();
    expect(result.nodes.map((item: { id: string }) => item.id)).toEqual(["device-two"]);
    expect(JSON.stringify(result)).not.toContain("credential");
  });

  it("isolates temporary receivers from phones, other accounts and the receiver's own token", async () => {
    const owner = await register("owner@example.com");
    const sender = { relayUrl, deviceToken: await enroll(owner) };
    const receiver = { relayUrl, deviceToken: await enroll(owner) };
    const foreign = { relayUrl, deviceToken: await enroll(await register("other@example.com")) };
    const key = randomBytes(32), deviceId = "recv-test-window";
    const signal = AbortSignal.timeout(8000);
    const list = (access: typeof sender) => fleetList(access, signal);
    const send = (access: typeof sender, id: string) => call(`/tunnel/fleet/send?node=${id}`, {
      method: "POST", headers: { "x-luban-device-token": access.deviceToken, "content-type": BOX_TYPE }, body: "A".repeat(64),
    });
    tunnel = new TunnelClient({ home: root, ...receiver, deviceId, localPort: node.port,
      name: "not-public", workspace: "/not-public", version: VERSION,
      fleet: { key, canRun: false, handle: async body => ({ echoed: JSON.parse(body.toString()) }) } });
    await tunnel.start();
    await waitFor(async () => (await list(sender)).length === 1);
    const windows = await list(sender);
    expect(windows[0]!.id).toBe(deviceId);
    expect(JSON.stringify(windows)).not.toMatch(/not-public|credential|canRun/u);
    expect(await list(receiver)).toEqual([]);
    expect(await list(foreign)).toEqual([]);
    expect((await send(foreign, deviceId)).status).toBe(503);
    expect((await send(receiver, deviceId)).status).toBe(503);
    const { nodes, account_id } = await (await call("/relay/nodes", { headers: { cookie: owner } })).json();
    expect(nodes).toEqual([]);
    expect((await call(`/api/e2ee?node=${deviceId}&relay_account=${account_id}`, { method: "POST",
      headers: { cookie: owner, "content-type": BOX_TYPE }, body: "A".repeat(64) })).status).toBe(503);
    await expect(pairFleet(sender, deviceId, randomBytes(32).toString("base64url"), signal)).rejects.toThrow(/配对失败/u);
    const peer = await pairFleet(sender, deviceId, key.toString("base64url"), signal);
    expect(peer.canRun).toBe(false);
    expect(await peer.call({ data: "private" }, signal)).toEqual({ echoed: { data: "private" } });
    const ordinary = await call("/tunnel/register", { method: "POST", headers: { "x-luban-device-token": receiver.deviceToken },
      body: JSON.stringify({ device_id: "phone-node", e2ee: 1, epoch: "A".repeat(22), snapshot: "A".repeat(64) }) });
    expect(ordinary.status).toBe(200);
    expect((await send(sender, "phone-node")).status).toBe(503);
    expect(await list(sender)).toHaveLength(1);
    await call("/api/account/devices/phone-node", { method: "DELETE", headers: { cookie: owner } });
    expect(await list(sender)).toEqual([]);
    await expect(peer.call({}, signal)).rejects.toThrow(/503/u);
  });

  it.skipIf(process.platform === "win32")("compiles C via a real relay, then transfers only the changed source", async ctx => {
    try { execFileSync("cc", ["--version"], { stdio: "ignore" }); } catch { return ctx.skip(); }
    const cookie = await register("builder@example.com");
    const sender = { relayUrl, deviceToken: await enroll(cookie) };
    const key = randomBytes(32), deviceId = "recv-build-window";
    const signal = AbortSignal.timeout(16_000);
    const a = join(root, "a"), b = join(root, "b");
    await mkdir(a); await mkdir(b);
    await writeFile(join(a, "main.c"), "int square(int n) {return n*n;}\n");
    await writeFile(join(a, "input.bin"), randomBytes(FLEET_CHUNK + 72));
    const approvals: string[] = [];
    const handle = fleetReceiver({ parent: await realpath(b), command: "cc -c main.c -o result.o", artifact: "result.o",
      sandbox: defaultSandboxSettings(), signal, log: () => {}, approve: async text => { approvals.push(text); return true; } });
    tunnel = new TunnelClient({ home: root, relayUrl, deviceToken: await enroll(cookie), deviceId,
      localPort: 0, name: "", workspace: "", version: VERSION, fleet: { key, canRun: true, handle } });
    await tunnel.start();
    await waitFor(async () => (await fleetList(sender, signal)).length === 1);
    const peer = await pairFleet(sender, deviceId, key.toString("base64url"), signal);
    const send = async () => sendFleet(peer, await fleetSnapshot(a, ".", [], signal), a, true, signal);
    const first = await send();
    expect(first).toMatchObject({ files: 2, uploaded: first.bytes, code: 0 });
    if (!("artifact" in first)) throw new Error("expected object file");
    expect(sha256(await readFile(first.artifact))).toBe(first.sha256);
    const changed = "int square(int n) {return n*n+1;}\n";
    await writeFile(join(a, "main.c"), changed);
    const second = await send();
    expect(second).toMatchObject({ files: 2, uploaded: changed.length, code: 0 });
    expect(second).not.toMatchObject({ sha256: first.sha256 });
    expect(approvals).toHaveLength(4);
  }, 20_000);

  it("removes undelivered Fleet requests when a sending enrollment is revoked", async () => {
    const owner = await register("revoke@example.com");
    const a = await enroll(owner), b = await enroll(owner);
    const sealed = { e2ee: 1, epoch: "A".repeat(22), snapshot: "A".repeat(64) };
    const post = (route: string, key: string, value: object) => call(`/tunnel/${route}`, {
      method: "POST", headers: { "x-luban-device-token": key }, body: JSON.stringify({ ...sealed, ...value }),
    });
    expect((await post("register", a, { device_id: "computer-a" })).status).toBe(200);
    const { node_id } = await (await post("fleet/register", b, { device_id: "recv-window" })).json();
    const pending = call("/tunnel/fleet/send?node=recv-window", { method: "POST",
      headers: { "x-luban-device-token": a, "content-type": BOX_TYPE }, body: "A".repeat(64) });
    await waitFor(async () => relay.inFlightCount() === 1);
    const removed = await call("/api/account/devices/computer-a", { method: "DELETE", headers: { cookie: owner } });
    expect(removed.status).toBe(200);
    expect((await pending).status).toBe(401);
    expect(relay.inFlightCount()).toBe(0);
    const poll = await post("poll", b, { node_id, wait_ms: 1000 });
    expect(await poll.json()).toMatchObject({ messages: [] });
  });

  it("rejects an unenrolled device token", async () => {
    tunnel = new TunnelClient({
      home: root, relayUrl, deviceToken: "not-a-device-token", deviceId: "dev-cccccccccccccccc",
      localPort: node.port, name: "intruder", version: VERSION, workspace: "/tmp/ws",
    });
    await tunnel.start();
    await new Promise(resolve => setTimeout(resolve, 350));
    const cookie = await register("owner@example.com");
    const body = await (await call("/relay/nodes", { headers: { cookie } })).json() as { nodes: unknown[] };
    expect(body.nodes).toEqual([]);
  });
});
