import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { AgentRunner, initialMessages } from "../core/agent.js";
import { loadConfig } from "../core/config.js";
import { fleetReceiver } from "../core/mesh/fleet-receiver.js";
import { fleetSnapshot } from "../core/mesh/fleet-snapshot.js";
import { sendFleet } from "../core/mesh/fleet-send.js";
import { scanWorkspace, sha256 } from "../core/mesh/sync.js";
import { VERSION } from "../version.js";
import { RelayAccountStore } from "./accounts.js";
import { fleetAccess, fleetList, openFleet, pairFleet } from "./fleet-client.js";
import { fleetDirectory, pairByKey, receiveGrant, terminalFleet } from "./fleet-pair.js";
import { backgroundPolicy, checkAlias, fleetStore } from "./fleet-store.js";
import { pairingKey } from "./relay-crypto.js";
import { LubanRelayServer } from "./relay.js";
import { TunnelClient } from "./tunnel.js";

async function tempRoot() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "luban-fleet-pair-")));
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

it("scopes private grants to an enrollment, excludes them from Mesh and refuses alias substitution", async () => {
  const home = await tempRoot();
  const access = { relayUrl: "https://relay.example", deviceToken: randomBytes(32).toString("hex") };
  const store = fleetStore(home, access);
  const grant = { direction: "send" as const, alias: "办公室-1", id: `recv-${randomBytes(16).toString("hex")}`,
    sender: randomBytes(32).toString("hex"), key: randomBytes(32).toString("base64url") };
  for (const alias of ["recv-test", "../node", "a b", "a\n", "\u202etest", "192.0.2.1", "x".repeat(33)]) {
    expect(() => checkAlias(alias)).toThrow();
  }
  await store.add(grant);
  await expect(store.add({ ...grant, alias: "new" })).rejects.toThrow(/覆盖/u);
  expect(await fleetStore(home, { ...access, deviceToken: "other" }).read()).toEqual([]);
  expect(await fleetStore(home, { ...access, relayUrl: "https://other.example" }).read()).toEqual([]);
  expect(await scanWorkspace(home, [])).toEqual({});
  await store.forget(grant.alias);
  await store.add({ ...grant, key: randomBytes(32).toString("base64url") });
  await expect(store.assertCurrent(grant)).rejects.toThrow(/撤销/u);
  const dir = join(home, "relay-keys");
  const file = join(dir, (await readdir(dir))[0]!);
  if (process.platform !== "win32") {
    await chmod(file, 0o644);
    await expect(store.read()).rejects.toThrow(/权限/u);
    await chmod(file, 0o600);
  }
  await writeFile(file, `broken ${grant.key}`);
  await expect(store.read()).rejects.toThrow(/^本机 Fleet 授权记录损坏或权限不安全$/u);
});

it("requires a separate, unique, enrollment-bound background grant and never transfers one on alias reuse", async () => {
  const home = await tempRoot();
  const access = { relayUrl: "https://relay.example", deviceToken: randomBytes(32).toString("hex") };
  const store = fleetStore(home, access);
  const receive = (alias: string) => ({ direction: "receive" as const, alias, id: `recv-${randomBytes(16).toString("hex")}`,
    sender: randomBytes(32).toString("hex"), key: randomBytes(32).toString("base64url") });
  const a = receive("A"), b = receive("B"), send = { ...receive("C"), direction: "send" as const };
  const policy = backgroundPolicy(home);
  expect(() => backgroundPolicy(".")).toThrow();
  expect(() => backgroundPolicy(join(home, "relay-keys"))).toThrow();
  expect(() => backgroundPolicy(home, "node build.js\nother")).toThrow();
  expect(() => backgroundPolicy(home, undefined, "bin")).toThrow();
  expect(() => backgroundPolicy(home, "echo ok", "../bin")).toThrow();
  await expect(store.add({ ...a, background: policy })).rejects.toThrow();
  for (const grant of [a, b, send]) await store.add(grant);
  expect(await store.background()).toBeUndefined();
  await expect(store.setBackground(send, policy)).rejects.toThrow();
  await expect(store.setBackground(a, { ...policy, command: "echo nope" })).rejects.toThrow();
  await store.setBackground(a, policy);
  const saved = (await store.background())!;
  expect(saved).toEqual({ ...a, background: policy });
  await expect(store.foreground()).rejects.toThrow(/fleet stop/u);
  await expect(store.setBackground(b, policy)).rejects.toThrow(/fleet stop/u);
  await expect(store.assertCurrent(a)).rejects.toThrow(/撤销/u);
  expect(await fleetStore(home, { ...access, deviceToken: "changed" }).background()).toBeUndefined();
  await store.setBackground(saved);
  expect(await store.foreground()).toEqual([a, b, send]);
  await store.setBackground(a, backgroundPolicy(home, "node build.js", "product"));
  await expect(store.setBackground(saved)).rejects.toThrow(/撤销/u);
  await store.forget(a.alias);
  await store.add(receive(a.alias));
  await expect(store.setBackground(a, policy)).rejects.toThrow(/撤销/u);
  expect(await store.background()).toBeUndefined();
});

it("pairs two separate enrollments, pins the sender, reopens and builds by alias through a real Relay without LAN", async () => {
  const root = await tempRoot();
  const accounts = new RelayAccountStore(join(root, "accounts.json"));
  const relay = new LubanRelayServer({ accounts });
  const relayUrl = await relay.start();
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(24_000)]);
  let window: TunnelClient | undefined;
  onTestFinished(async () => { stop.abort(); window?.stop(); await relay.stop(); });
  const owner = await accounts.register("pair@example.com", randomBytes(16).toString("hex"));
  async function enroll(label: string) {
    const home = join(root, label), workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });
    const config = loadConfig({ home, workspace, mesh: false, allow: true });
    const nodeTokenFile = join(home, "relay.env"), deviceTokenEnv = `LUBAN_TEST_FLEET_${label}`;
    await writeFile(nodeTokenFile, `${deviceTokenEnv}=${await accounts.createDeviceToken(owner.id)}\n`);
    config.remote = { ...config.remote, enabled: true, relayUrl, deviceTokenEnv, nodeTokenFile };
    const access = await fleetAccess(config);
    return { config, access, store: fleetStore(home, access) };
  }
  const a = await enroll("A"), b = await enroll("B"), sibling = await enroll("C");
  const approve = vi.fn(async (_text: string) => true);
  const review = vi.fn(async () => false);
  const command = `node -e "require('fs').copyFileSync('input.txt','product.bin')"`;
  async function receive() {
    const grant = await receiveGrant(b.config, b.access, "笔记本", signal, approve);
    const handle = fleetReceiver({ parent: b.config.workspace, signal, sandbox: b.config.sandbox, approve: review,
      command, artifact: "product.bin", log: () => {}, checkGrant: grant.check,
      approvedUntil: grant.saved ? Date.now() + 600_000 : undefined });
    window = new TunnelClient({ ...b.access, home: b.config.home, deviceId: grant.id, name: "", workspace: "", version: VERSION,
      localPort: 0, fleet: { key: grant.key, paired: true, canRun: true, returnsArtifact: true, handle: grant.protect(handle) } });
    await window.start();
    await expect.poll(() => window?.currentState, { timeout: 5000 }).toBe("online");
    return grant;
  }
  const first = await receive();
  const key = first.key.toString("base64url");
  expect(first.saved).toBe(false);
  expect(await terminalFleet(a.config)).toBeUndefined();
  expect(await (await fleetDirectory(a.config, a.access)).list(signal)).toEqual({ devices: [], unknown: [first.id] });
  await expect(pairFleet(a.access, first.id, key, signal)).rejects.toThrow(/指定设备/u);
  const notice = vi.fn();
  const pair = () => pairByKey(a.config, a.access, "构建机", key, signal, notice);
  approve.mockResolvedValueOnce(false);
  await expect(pair()).rejects.toThrow(/未同意/u);
  expect(await a.store.read()).toEqual([]);
  expect(await b.store.read()).toEqual([]);
  await pair();
  const fingerprint = notice.mock.calls[1]![0].match(/设备指纹 ([A-F0-9]{12})，/u)?.[1];
  expect(fingerprint).toBeDefined();
  expect(approve.mock.calls[1]![0]).toContain(`指纹也是 ${fingerprint} `);
  expect(first.saved).toBe(true);
  expect(await terminalFleet(b.config)).toBeUndefined();
  const directory = (await terminalFleet(a.config))!;
  await expect(directory.connect("未配对", signal)).rejects.toThrow(/未配对/u);
  // Even knowing the bootstrap key does not give another login the right to send.
  const other = await openFleet(sibling.access, (await fleetList(sibling.access, signal))[0]!, await pairingKey(key));
  await expect(other.call({ op: "pair" }, signal)).rejects.toThrow(/拒绝/u);
  await expect(other.call({ op: "offer", files: [], build: false }, signal)).rejects.toThrow(/拒绝/u);
  expect(approve).toHaveBeenCalledTimes(2);
  window!.stop();
  await expect.poll(() => directory.devices(signal), { timeout: 5000 }).toEqual([{ alias: "构建机", state: "offline" }]);
  await expect(directory.connect("构建机", signal)).rejects.toThrow(/离线/u);
  const reopened = await receive();
  expect(reopened.saved).toBe(true);
  expect(reopened.id).toBe(first.id);
  const data = "hello, fleet!";
  await writeFile(join(a.config.workspace, "input.txt"), data);
  const calls = [{ name: "fleet_devices", args: {} }, { name: "fleet_build", args: { peer: "构建机", path: "." } }];
  const prompts: string[] = [], progress: string[] = [];
  const runner = new AgentRunner({ ...a.config, localModelConsent: true }, { async complete(messages, tools) {
    prompts.push(JSON.stringify({ messages, tools }));
    const next = calls.shift();
    return { content: next ? "" : "已完成", reasoning: "", usage: { input: 1, output: 1 }, toolCalls: next ? [
      { id: next.name, type: "function" as const, function: { name: next.name, arguments: JSON.stringify(next.args) } },
    ] : [] };
  } }, undefined, 0, { fleet: directory });
  onTestFinished(() => runner.close());
  const consent = vi.fn(async () => "once" as const);
  const result = await runner.run([...initialMessages(a.config.workspace), { role: "user", content: "把这个项目发到构建机，运行构建并带回产物" }],
    "agent", signal, event => { if (event.type === "status" && event.progress) progress.push(event.text); }, consent);
  expect(result.ok).toBe(true);
  expect(consent).toHaveBeenCalledOnce();
  expect(consent).toHaveBeenCalledWith(expect.objectContaining({ name: "fleet_build", approvalLocalOnly: true, approvalOnceOnly: true }), { peer: "构建机", path: "." });
  expect(progress.join(" ")).toMatch(/构建机.*增量上传.*取回 product.bin/u);
  expect(review).not.toHaveBeenCalled();
  const outputs = result.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)));
  expect(outputs[0]).toEqual([{ alias: "构建机", platform: `${process.platform}/${process.arch}`, state: "online", canRun: true, returnsArtifact: true }]);
  expect(outputs[1]).toMatchObject({ peer: "构建机", code: 0, files: 1, uploaded: data.length, sha256: sha256(data) });
  expect(await readFile(outputs[1].artifact, "utf8")).toBe(data);
  for (const secret of [key, first.id, a.access.deviceToken, b.access.deviceToken, "copyFileSync"]) expect(prompts.join("")).not.toContain(secret);
  expect(await readFile(join(root, "accounts.json"), "utf8")).not.toMatch(/构建机|笔记本|input\.txt|product\.bin|recv-/u);
  const peer = await directory.connect("构建机", signal);
  await expect(sendFleet(peer, await fleetSnapshot(a.config.workspace, ".", [], signal), a.config.workspace, true, signal)).rejects.toThrow(/未同意/u);
  expect(review).toHaveBeenCalledOnce();
  await b.store.forget("笔记本");
  await expect(reopened.check()).rejects.toThrow(/撤销/u);
  await expect(peer.call({ op: "pair" }, signal)).rejects.toThrow(/拒绝/u);
  await a.store.forget("构建机");
  await expect(peer.call({ op: "pair" }, signal)).rejects.toThrow(/撤销/u);
  expect(await terminalFleet(a.config)).toBeUndefined();
}, 30_000);
