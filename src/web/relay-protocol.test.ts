import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RelayEndpoint } from "./relay-endpoint.js";
import { pairingFile } from "./relay-pair.js";
import { BOX_TYPE, DATA, END, FAIL, HEAD } from "./relay-protocol.js";
import { openDevice, pairingKey } from "./client/relay-crypto.js";
import { clearPairings, pairDevice, pairedFetch, PairedEvents, unlockDevices } from "./client/mobile-pairing.js";

const deviceId = "dev-0123456789abcdef-0000000000000001";
const metadata = { name: "my-laptop", workspace: "/private/项目", projects: { project: "/private/项目" } };
const advertise = (pc: RelayEndpoint) => ({ id: pc.device, online: true, e2ee: 1, epoch: pc.epoch, snapshot: pc.snapshot(metadata) });
const wire = (body: string) => new Response(body, { headers: { "content-type": BOX_TYPE } });
const header = Buffer.from(JSON.stringify({ status: 200, headers: { "content-type": "application/json" } }));

async function setup() {
  const secret = randomBytes(32).toString("base64url");
  const pc = new RelayEndpoint(Buffer.from(secret, "base64url"), deviceId);
  const device = advertise(pc);
  const phone = await openDevice(device, await pairingKey(secret));
  return { pc, phone, device, secret };
}

afterEach(() => { clearPairings(); vi.unstubAllGlobals(); });

it("keeps a private local key per relay and enrollment, including across concurrent readers and rotation", () => {
  const home = mkdtempSync(join(tmpdir(), "luban-pair-"));
  try {
    const first = pairingFile(home, "https://relay.test/m/", "fixture-device");
    const original = first.get();
    const dir = join(home, "relay-keys");
    expect(readdirSync(dir)).toHaveLength(1);
    if (process.platform !== "win32") expect(statSync(join(dir, readdirSync(dir)[0]!)).mode & 0o777).toBe(0o600);
    const other = pairingFile(home, "https://relay.test", "fixture-device");
    expect(other.get()).toEqual(original);
    expect(pairingFile(home, "https://different.test", "fixture-device").get()).not.toEqual(original);
    expect(pairingFile(home, "https://relay.test", "new-enrollment").get()).not.toEqual(original);
    const next = first.rotate();
    expect(next).not.toEqual(original);
    expect(other.get()).toEqual(next);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("authenticates snapshots and unlocks siblings only for the current login", async () => {
  const { device, secret } = await setup();
  const sibling = new RelayEndpoint(Buffer.from(secret, "base64url"), "dev-0123456789abcdef-0000000000000002");
  const list = [{ ...device, name: "NOT TRUSTED", workspace: "/other", projects: { other: "/other" } }, advertise(sibling)];
  const locked = await unlockDevices("alice", list);
  expect(locked[0]).toMatchObject({ locked: true, workspace: "", projects: {} });
  expect(locked[0]!.name).not.toContain("NOT TRUSTED");
  await expect(pairDevice("alice", device, randomBytes(32).toString("base64url"))).rejects.toThrow();
  await pairDevice("alice", device, secret);
  const devices = await unlockDevices("alice", list);
  for (const item of devices) expect(item).toMatchObject({ locked: false, ...metadata });
  const swapped = await unlockDevices("alice", [{ ...device, snapshot: list[1]!.snapshot }]);
  expect(swapped[0]!.locked).toBe(true);
  expect(() => pairedFetch("alice", device.id, "/api/node")).toThrow(/配对/u);
  expect((await unlockDevices("bob", list)).every(item => item.locked)).toBe(true);
  expect((await unlockDevices("alice", list)).every(item => item.locked)).toBe(true);
});

it("seals paths, parameters, bodies and receipts, accepting a timed request only once", async () => {
  const { pc, phone } = await setup();
  const path = "/api/jobs?project=private-project";
  const payload = JSON.stringify({ instruction: "在私有项目编译" });
  const response = await phone.fetch(path, { method: "POST", body: payload }, "alice", async (url, init) => {
    expect(url).toBe(`/api/e2ee?node=${deviceId}&relay_account=alice`);
    const box = String(init?.body);
    expect(box).toMatch(/^[\w-]+$/u);
    expect(box).not.toContain("private-project");
    const request = pc.accept(box);
    expect(request.path).toBe(path);
    expect(request.body?.toString()).toBe(payload);
    expect(() => pc.accept(box)).toThrow(/repeated/u);
    const records = request.record(HEAD, header) + request.record(DATA, Buffer.from(payload)) + request.record(END);
    expect(records).not.toContain("在私有项目编译");
    return wire(records);
  });
  expect(await response.text()).toBe(payload);
  await phone.fetch(path, {}, "alice", async (_, init) => {
    expect(() => pc.accept(String(init?.body), Date.now() + 100_000)).toThrow(/stale/u);
    return new Response(null, { status: 503 });
  }).catch(error => expect(error.message).toContain("离线"));
});

it.each(["truncated", "duplicate", "reordered", "failure", "other-request", "plaintext"])("does not report a successful receipt for %s streams", async mode => {
  const { pc, phone } = await setup();
  let previous = "";
  await (await phone.fetch("/api/node", {}, "alice", async (_, init) => {
    const request = pc.accept(String(init?.body));
    previous = request.record(HEAD, header) + request.record(END);
    return wire(previous);
  })).text();
  const read = async () => (await phone.fetch("/api/input", { method: "POST" }, "alice", async (_, init) => {
    const req = pc.accept(String(init?.body));
    const head = req.record(HEAD, header);
    const data = req.record(DATA, Buffer.from('{"ok":true}'));
    const end = req.record(mode === "failure" ? FAIL : END);
    switch (mode) {
      case "plaintext": return Response.json({ ok: true });
      case "truncated": return wire(head + data);
      case "duplicate": return wire(head + data + data + end);
      case "reordered": return wire(head + end + data);
      case "other-request": return wire(previous);
      default: return wire(head + data + end);
    }
  })).text();
  await expect(read()).rejects.toThrow();
});

it("dispatches a live encrypted SSE event split inside multi-byte text and across records", async () => {
  const { pc, device, secret } = await setup();
  await unlockDevices("alice", [device]);
  await pairDevice("alice", device, secret);
  await unlockDevices("alice", [device]);
  const fetcher = vi.fn(async (_: string, init: RequestInit) => {
    const request = pc.accept(String(init.body));
    expect(request.path).toBe("/api/events");
    const bytes = Buffer.from("event: job-event\ndata: 中文\n\n");
    const split = bytes.indexOf("中") + 1;
    return wire(request.record(HEAD, Buffer.from('{"status":200,"headers":{"content-type":"text/event-stream"}}'))
      + request.record(DATA, bytes.subarray(0, split)) + request.record(DATA, bytes.subarray(split)) + request.record(END));
  });
  vi.stubGlobal("fetch", fetcher);
  const source = new PairedEvents("alice", deviceId);
  try {
    const event = await new Promise<string>((resolve, reject) => {
      source.addEventListener("job-event", message => resolve((message as MessageEvent).data));
      source.onerror = () => reject(new Error("stream error"));
    });
    expect(event).toBe("中文");
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally { source.close(); }
});
