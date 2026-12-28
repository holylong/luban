/** Run after npm run build: node scripts/benchmark-startup.mjs [samples] [past jobs].
 * Time new processes to the first request, not the provider's generation speed.
 * Use a temporary home, synthetic job logs and a loopback-only model.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const samples = Number(process.argv[2] ?? 5);
const jobs = Number(process.argv[3] ?? 1200);
if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(jobs) || jobs < 0) throw Error("invalid sample/job count");
const home = await mkdtemp(join(tmpdir(), "luban-startup-"));
const workspace = join(home, "workspace");
const env = { HOME: home, USERPROFILE: home, XDG_DATA_HOME: home, LUBAN_HOME: home,
  LUBAN_NO_DAEMON: "1", LUBAN_USAGE_STATS: "off", LUBAN_UPDATES: "off", LUBAN_COMPUTER: "0" };
for (const name of ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[name]) env[name] = process.env[name];
const model = createServer(async (req, res) => {
  if (!req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  if (JSON.parse(body).messages.some(m => m.role === "user" && m.content === "benchmark")) model.emit("completion", performance.now());
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});

async function measure(desktop) {
  const args = desktop ? ["web", workspace, "--no-mesh", "--port", "0", "--parent-pid", String(process.pid)] : [workspace, "-p", "benchmark"];
  const signal = AbortSignal.timeout(20_000);
  const start = performance.now();
  const child = spawn(process.execPath, [cli, ...args], { cwd: workspace, env, signal, stdio: ["ignore", "pipe", "pipe"] });
  const exit = once(child, "close");
  const request = once(model, "completion", { signal });
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  const output = createInterface({ input: child.stdout });
  try {
    if (!desktop) {
      const [code] = await exit;
      if (code !== 0 || !modelRequests) throw Error(`CLI did not complete: ${stderr}`);
      return { prompt: (await request)[0] - start };
    }
    for await (const line of output) {
      if (!line.startsWith("luban web ")) continue;
      const url = line.slice("luban web ".length);
      const ready = performance.now();
      // Like the workbench, fetch the overview while the first job starts.
      const list = fetch(`${url}api/jobs`, { signal }).then(res => res.json());
      const submit = await fetch(`${url}api/jobs`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ instruction: "benchmark", interaction: "on" }), signal });
      if (!submit.ok || !(await submit.json()).job_id) throw Error(`submit failed: ${submit.status}`);
      const [received] = await request;
      if (!Array.isArray(await list)) throw Error("invalid job list");
      return { backend: ready - start, submit: received - ready, desktopTotal: received - start };
    }
    throw Error(`Backend did not start: ${stderr}`);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
}

let modelRequests = 0;
model.on("completion", () => modelRequests++);
try {
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const baseURL = `http://127.0.0.1:${model.address().port}/v1`;
  await mkdir(workspace);
  await writeFile(join(home, "config.json"), JSON.stringify({
    node: { host: "127.0.0.1", port: 0, udp_port: 0 }, computer: { enabled: false },
    model: { active: "mock/test", reconnect: false, max_retries: 0 },
    providers: { mock: { options: { baseURL, apiKey: "mock" }, models: ["test"] },
      "qwen-local": { base_url: baseURL }, "strata-local": { base_url: baseURL } },
  }));
  await mkdir(join(home, "jobs"));
  const logs = Array.from({ length: 24 }, () => ({ t: 0, level: "info", msg: "x".repeat(960) }));
  for (let i = 0; i < jobs; i++) {
    const id = `job-${i}`;
    await writeFile(join(home, "jobs", `${id}.json`), JSON.stringify({ id, status: "done", project_id: "workspace", logs }));
  }
  const results = [];
  for (let i = 0; i < samples; i++) {
    modelRequests = 0;
    results.push({ ...await measure(false), ...await measure(true) });
  }
  const medianMs = Object.fromEntries(Object.keys(results[0]).map(key => {
    const ms = results.map(row => row[key]).sort((a, b) => a - b);
    return [key, Math.round((ms[Math.floor((samples - 1) / 2)] + ms[Math.floor(samples / 2)]) / 2)];
  }));
  console.log({ samples, jobs, medianMs });
} finally {
  model.close();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
