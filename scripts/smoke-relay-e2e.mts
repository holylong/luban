import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { MeshRuntime } from "../src/core/mesh/runtime.js";
import { LubanWebServer } from "../src/web/server.js";
import { LubanRelayServer } from "../src/web/relay.js";
import { TunnelClient } from "../src/web/tunnel.js";
import { VERSION } from "../src/version.js";
import { instanceDeviceId } from "../src/web/device-id.js";
import { pairingFile } from "../src/web/relay-pair.js";
import { openDevice, pairingKey } from "../src/web/client/relay-crypto.js";
import { BOX_TYPE, type SealedDevice } from "../src/web/relay-protocol.js";

/**
 * Full-chain smoke test: phone → relay → tunnel → local web → job runner.
 *
 * The job runner is scripted (like the unit tests do) so the check exercises
 * the transport, auth and streaming rather than a live model.
 */
const root = await mkdtemp(join(tmpdir(), "luban-e2e-"));
const workspace = join(root, "workspace");
await mkdir(workspace, { recursive: true });
await writeFile(join(workspace, "README.md"), "e2e\n", "utf8");
const config = loadConfig({ home: join(root, "home"), workspace, mesh: false, meshName: "e2e-node" });
config.project = "e2e";
config.permissionMode = "allow";

const relay = new LubanRelayServer({ accountsPath: join(root, "accounts.json") });
const relayUrl = await relay.start();
const login = await fetch(`${relayUrl}/api/auth/register`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "owner@example.test", password: "e2e-only" }),
});
const cookie = login.headers.get("set-cookie")?.split(";")[0];
if (!login.ok || !cookie) throw new Error("no account session");
const control = (path: string, init: RequestInit = {}) =>
  fetch(`${relayUrl}${path}`, { ...init, headers: { cookie, ...init.headers } });
const enrollment = await control("/api/account/device-token", { method: "POST" });
const { token: deviceToken } = await enrollment.json();
if (!enrollment.ok || !deviceToken) throw new Error("device enrollment failed");

const mesh = new MeshRuntime(config);
mesh.setJobRunner(async (job, signal, log, record) => {
  log("info", "thinking about it");
  // Structured events are what the console renders as tool cards, so emit them
  // the way the real agent runner does.
  if (!record) throw new Error("missing event recorder");
  record({ kind: "tool-start", callId: "call-1", name: "read_file", args: { path: "README.md" }, summary: "README.md" });
  record({ kind: "tool-end", callId: "call-1", name: "read_file", ok: true, elapsedMs: 12, preview: "e2e\n" });
  for (let i = 0; i < 5 && !signal.aborted; i++) {
    await new Promise(resolveStep => setTimeout(resolveStep, 120));
  }
  return { ok: true, text: `done: ${job.instruction}` };
});
const web = new LubanWebServer(config, mesh, { host: "127.0.0.1", port: 0, token: "local-tok" });
await mesh.start();
await web.start();
const deviceId = instanceDeviceId(config.home, workspace);
const tunnel = new TunnelClient({
  home: config.home, deviceId,
  relayUrl, deviceToken, localPort: web.port, localHost: "127.0.0.1", localToken: "local-tok",
  name: "e2e-node", version: VERSION, workspace, projects: { e2e: workspace },
});
await tunnel.start();

if (mesh.isServing()) throw new Error("remote control unexpectedly opened LAN mesh");
const sleep = (ms: number) => new Promise(resolveTimer => setTimeout(resolveTimer, ms));

// Wait for the node to appear online through the relay.
let device: SealedDevice | undefined;
let account = "";
for (let i = 0; i < 60 && !device; i++) {
  const reply = await control("/relay/nodes");
  const body = await reply.json();
  if (JSON.stringify(body).includes(workspace)) throw new Error("relay received workspace path");
  account = body.account_id;
  device = body.nodes?.find((item: SealedDevice) => item.id === deviceId && item.online);
  if (!device) await sleep(100);
}
if (!device || !account) throw new Error("missing device");
const rootKey = await pairingKey(pairingFile(config.home, relayUrl, deviceToken).get().toString("base64url"));
const channel = await openDevice(device, rootKey);
const phone = (path: string, init: RequestInit = {}) => channel.fetch(path, init, account, async (outer, options) => {
  if (outer !== `/api/e2ee?node=${deviceId}&relay_account=${account}` || options?.method !== "POST"
    || !/^[\w-]+$/u.test(String(options?.body))) throw new Error("unsealed workspace request");
  const response = await control(outer, options);
  if (response.headers.get("content-type") !== BOX_TYPE) throw new Error(`unexpected transport: ${response.status}`);
  return response;
});
console.log("paired through relay:", channel.meta.name);

const nodeInfo = await (await phone("/api/node")).json();
console.log("api/node through tunnel:", nodeInfo.name, nodeInfo.workspace === workspace ? "workspace-ok" : "workspace-MISMATCH");

// Submit a job the way the phone console does.
const submitted = await (await phone("/api/jobs", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ instruction: "整理 README 并总结", project_id: "e2e", mode: "edits", interaction: "on" }),
})).json();
console.log("submitted:", submitted.job_id, submitted.status);

// The job detail stream is a JSON endpoint the console polls (the SSE channel
// is /api/events, checked separately below). Poll it the way the phone does:
// `complete` only says the replay window covers what exists so far, so the
// loop ends on the job's terminal status, not on that flag.
let since = 0;
let sawTool = false;
let final: { status: string; result?: string } = { status: "queued" };
const startedAt = Date.now();
while (Date.now() - startedAt < 20_000) {
  const reply = await (await phone(`/api/jobs/${submitted.job_id}/stream?since=${since}`)).json();
  for (const record of reply.events || []) {
    since = Math.max(since, record.seq);
    if (JSON.stringify(record.event).includes("read_file")) sawTool = true;
  }
  final = await (await phone(`/api/jobs/${submitted.job_id}`)).json();
  if (["done", "failed", "cancelled"].includes(final.status)) break;
  await sleep(150);
}
console.log("stream replayed tool events:", sawTool, "| after", Date.now() - startedAt, "ms");

// The SSE channel carries live job updates; confirm it streams through the tunnel.
const eventsResponse = await phone("/api/events");
const contentType = eventsResponse.headers.get("content-type") || "";
const sseStreaming = contentType.includes("text/event-stream");
await eventsResponse.body?.cancel().catch(() => undefined);
console.log("SSE /api/events streams through tunnel:", sseStreaming);

console.log("job final:", final.status, "|", (final.result || "").slice(0, 40));

// The local token must never leak into what the phone sees.
const raw = JSON.stringify(final);
console.log("local token leaked:", raw.includes("local-tok"));

tunnel.stop();
await web.stop();
await mesh.stop();
await relay.stop();
await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
const pass = channel.meta.workspace === workspace && nodeInfo.workspace === workspace && sawTool && sseStreaming
  && final.status === "done" && final.result?.includes("整理 README 并总结") && !raw.includes("local-tok");
console.log(pass ? "E2E PASS" : "E2E FAIL");
process.exit(pass ? 0 : 1);
