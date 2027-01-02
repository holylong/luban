import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { defaultSandboxSettings } from "../sandbox.js";
import { checkFleetPath, checkManifest, fleetSnapshot, FLEET_BYTES, FLEET_CHUNK } from "./fleet-snapshot.js";
import { fleetReceiver } from "./fleet-receiver.js";
import { sendFleet, type FleetPeer } from "./fleet-send.js";
import { sha256 } from "./sync.js";

let a: string, b: string;
const signal = new AbortController().signal;
beforeEach(async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "luban-fleet-")));
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  a = join(root, "a"); b = join(root, "b");
  await mkdir(a); await mkdir(b);
  await writeFile(join(a, "main.c"), "int main(void){return 0;}\n");
});

function pair(command?: string, artifact?: string, approve = vi.fn(async () => true)) {
  const log = vi.fn();
  const handle = fleetReceiver({ parent: b, command, artifact, sandbox: defaultSandboxSettings(), approve, log, signal });
  const call = (value: unknown) => handle(Buffer.from(JSON.stringify(value)));
  const peer: FleetPeer = { id: "test-peer", canRun: Boolean(command), call };
  const send = async (build = false, path = ".") => sendFleet(peer, await fleetSnapshot(a, path, [], signal), a, build, signal);
  return { peer, send, call, approve, log };
}

it("transfers only new content into fresh directories, excluding sensitive and ignored files", async () => {
  execFileSync("git", ["init", "-q"], { cwd: a });
  await writeFile(join(a, ".gitignore"), "private.txt\n");
  for (const name of ["private.txt", ".env.local", "auth.json", "accounts.json", "relay-accounts.json", "key.pem", "debug.log"]) {
    await writeFile(join(a, name), "hidden");
  }
  await writeFile(join(a, "copy.c"), await readFile(join(a, "main.c")));
  await writeFile(join(a, "empty"), "");
  const { send, approve } = pair();
  const first = await send();
  expect(first.files).toBe(4);
  expect(first.uploaded).toBe(first.bytes - (await stat(join(a, "main.c"))).size);
  const [old] = await readdir(b);
  expect(await readdir(join(b, old!))).toEqual([".gitignore", "copy.c", "empty", "main.c"]);
  await writeFile(join(a, "main.c"), "changed");
  await rm(join(a, "copy.c"));
  expect((await send()).uploaded).toBe(7);
  expect((await send(false, "main.c")).uploaded).toBe(0);
  expect((await readdir(b)).length).toBe(3);
  expect(approve).toHaveBeenCalledTimes(3);
  expect(await readFile(join(b, old!, "main.c"), "utf8")).toContain("return 0");
});

it("does not accept sender commands or allow build in receive-only mode", async () => {
  const { call, send, approve } = pair();
  const { files } = await fleetSnapshot(a, ".", [], signal);
  await expect(send(true)).rejects.toThrow(/只接收/u);
  await expect(call({ op: "offer", files, build: true })).rejects.toThrow();
  await expect(call({ op: "offer", files, build: false, command: "echo no" })).rejects.toThrow();
  expect(approve).not.toHaveBeenCalled();
  const refused = pair(undefined, undefined, vi.fn(async () => false));
  await expect(refused.send()).rejects.toThrow(/未同意/u);
  expect(await readdir(b)).toEqual([]);
});

it("requires a separate local build decision after saving, without running on refusal", async () => {
  const approve = vi.fn(async () => false).mockResolvedValueOnce(true);
  const { send } = pair("echo accepted > built", "built", approve);
  await expect(send(true)).rejects.toThrow(/未同意/u);
  expect(approve).toHaveBeenCalledTimes(2);
  expect(await readdir(join(b, (await readdir(b))[0]!))).toEqual(["main.c"]);
});

it("consumes a one-time grant before upload, even on cancellation; expired or unpaired windows still ask", async () => {
  const { files } = await fleetSnapshot(a, "main.c", [], signal);
  const offer = Buffer.from(JSON.stringify({ op: "offer", files, build: false }));
  const approve = vi.fn(async () => false);
  const options = { parent: b, sandbox: defaultSandboxSettings(), approve, log: () => {}, signal, approvedUntil: Date.now() + 60_000 };
  const checkGrant = async () => {};
  const paired = fleetReceiver({ ...options, checkGrant });
  const { id } = await paired(offer) as { id: string };
  expect(await paired(offer)).toEqual({ busy: true });
  expect(await paired(Buffer.from(JSON.stringify({ op: "cancel", id })))).toEqual({ cancelled: true });
  expect(approve).not.toHaveBeenCalled();
  await paired(offer);
  await fleetReceiver({ ...options, checkGrant, approvedUntil: Date.now() - 1 })(offer);
  await fleetReceiver(options)(offer);
  expect(approve).toHaveBeenCalledTimes(3);
  expect(await readdir(b)).toEqual([]);
});

it("rechecks device authorization after a delayed build decision", async () => {
  let revoked = false;
  const approve = vi.fn(async (text: string) => { revoked = text.includes("执行"); return true; });
  const handle = fleetReceiver({ parent: b, command: "echo ok > result", signal, sandbox: defaultSandboxSettings(),
    log: () => {}, approve, checkGrant: async () => { if (revoked) throw new Error("revoked"); } });
  const peer: FleetPeer = { id: "test", canRun: true, call: input => handle(Buffer.from(JSON.stringify(input))) };
  await expect(sendFleet(peer, await fleetSnapshot(a, ".", [], signal), a, true, signal)).rejects.toThrow(/任务失败/u);
  expect(approve).toHaveBeenCalledTimes(2);
  expect(await readdir(join(b, (await readdir(b))[0]!))).toEqual(["main.c"]);
});

it("round trips a multi-chunk binary, never overwriting or executing a local file", async () => {
  const data = Buffer.alloc(FLEET_CHUNK + 64, 0xfe);
  await writeFile(join(a, "source.bin"), data);
  await writeFile(join(a, "result.bin"), "keep");
  const { send, call, peer } = pair(`node -e "require('fs').copyFileSync('source.bin','result.bin')"`, "result.bin");
  const { files } = await fleetSnapshot(a, "source.bin", [], signal);
  const offer = { op: "offer", files, build: false };
  let reads = 0;
  peer.call = async input => {
    if ((input as { op: string }).op === "read") {
      expect(await call(offer)).toEqual({ busy: true });
      reads++;
    }
    return call(input);
  };
  const result = await send(true, "source.bin");
  expect(reads).toBe(2);
  await expect(call({ op: "read", id: result.id, offset: 0 })).rejects.toThrow();
  expect(await call(offer)).toHaveProperty("id");
  expect(result).toMatchObject({ files: 1, code: 0, sha256: sha256(data) });
  if (!("artifact" in result)) throw new Error("missing artifact");
  expect((await readFile(result.artifact)).equals(data)).toBe(true);
  expect(await readFile(join(a, "result.bin"), "utf8")).toBe("keep");
  if (process.platform !== "win32") expect((await stat(result.artifact)).mode & 0o111).toBe(0);
});

it("rejects tampered or incomplete chunks and does not publish a partial tree", async () => {
  const { call } = pair();
  const { files } = await fleetSnapshot(a, ".", [], signal);
  const { id } = await call({ op: "offer", files, build: false }) as { id: string };
  await expect(call({ op: "finish", id })).rejects.toThrow();
  await expect(call({ op: "read", id, offset: 0 })).rejects.toThrow();
  const data = Buffer.alloc(files[0]!.size).toString("base64");
  await call({ op: "data", id, offset: 0, data });
  await expect(call({ op: "data", id, offset: 0, data })).rejects.toThrow();
  await call({ op: "finish", id });
  await vi.waitFor(async () => expect(await call({ op: "status", id })).toMatchObject({ phase: "failed" }));
  expect(await readdir(b)).toEqual([]);
});

it("blocks sensitive names, case collisions, oversized transfers and link traversal", async () => {
  for (const path of ["../bad", "x/../bad", "/root", "x\\..\\b", "C:/file", "x:stream", "a/.git/config", ".luban/skills/x",
    "dir/.env", "dir/relay-accounts.json", "accounts.json", "nul.txt", "hi\nthere", "hi\u2028there"]) {
    expect(() => checkFleetPath(path), path).toThrow();
  }
  await expect(fleetSnapshot(a, "./.", [], signal)).rejects.toThrow();
  const { files } = await fleetSnapshot(a, ".", [], signal);
  expect(() => checkManifest([...files, { ...files[0]!, path: "Main.c" }])).toThrow();
  expect(() => checkManifest([{ ...files[0]!, size: FLEET_BYTES + 1 }])).toThrow();
  await link(join(a, "main.c"), join(a, "linked"));
  await expect(fleetSnapshot(a, "linked", [], signal)).rejects.toThrow();
  if (process.platform !== "win32") {
    await symlink(b, join(a, "outside"));
    await writeFile(join(b, "private"), "no");
    await expect(fleetSnapshot(a, "outside/private", [], signal)).rejects.toThrow();
  }
});

it("does not start a build with an artifact already present in the input", async () => {
  const { send, approve } = pair("echo no", "MAIN.C");
  await expect(send(true)).rejects.toThrow(/产物已存在/u);
  expect(approve).not.toHaveBeenCalled();
  expect(await readdir(b)).toEqual([]);
});

it("reports non-zero exit and refuses linked output without returning local diagnostics", async () => {
  const failed = pair("echo local-only && exit 17");
  await expect(failed.send(true)).rejects.toThrow(/退出码 17/u);
  expect(failed.log).toHaveBeenCalledWith(expect.stringContaining("local-only"));
  if (process.platform !== "win32") {
    const linked = pair("ln -s main.c output", "output");
    await expect(linked.send(true)).rejects.toThrow(/接收端任务失败/u);
  }
  expect(await readdir(a)).toEqual(["main.c"]);
});
