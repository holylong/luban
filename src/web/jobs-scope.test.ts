import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MeshRuntime } from "../core/mesh/runtime.js";
import type { LubanConfig } from "../core/types.js";
import { LubanWebServer } from "./server.js";

function testConfig(root: string): LubanConfig {
  const workspace = join(root, "workspace");
  const model = {
    id: "test/model", provider: "test", model: "model", name: "Test Model",
    baseUrl: "http://127.0.0.1", apiKey: "", api: "openai" as const,
    capabilities: { vision: false, thinking: false, tools: true, responses: false },
  };
  return {
    home: join(root, "home"), workspace, project: "conductor", model, models: [model],
    maxTokens: 1000, temperature: 0, timeoutMs: 5_000, maxSteps: 5,
    backendUrl: "", permissionMode: "allow",
    mesh: {
      enabled: false, nodeName: "web-node", host: "127.0.0.1", port: 0, udpPort: 0,
      capabilities: ["agent", "nodejs"], contacts: [], token: "", syncMode: "chunk",
      chunkSize: 1024, syncIgnore: [".luban", ".git", "node_modules"], conflictPolicy: "auto",
      jobsDir: join(root, "home", "jobs"), workspacesDir: join(root, "home", "workspaces"),
      projects: {}, maxWorkers: 1, jobTimeoutSeconds: 30, queueTimeoutSeconds: 30,
    },
  };
}

async function ids(url: string): Promise<string[]> {
  const reply = await fetch(url);
  expect(reply.status).toBe(200);
  const body = await reply.json() as Array<{ id: string }>;
  return body.map(job => job.id).sort();
}

/**
 * The job directory is one folder per machine, so every console on this
 * computer saw every workspace's turns. A phone pinned to the `/tmp/luban-phone`
 * test node therefore listed a Conductor conversation as if it were its own.
 */
describe("job list scope", () => {
  it("answers one workspace at a time, with an explicit whole-machine escape hatch", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-jobs-scope-"));
    const config = testConfig(root);
    await mkdir(config.workspace, { recursive: true });
    const mesh = new MeshRuntime(config);
    await mesh.start();
    const web = new LubanWebServer(config, mesh, { port: 0 });
    const base = await web.start();
    try {
      await mesh.store.create({ id: "job-here", source: "a", target: "a", instruction: "本地工作区", project_id: "conductor" });
      await mesh.store.create({ id: "job-other", source: "a", target: "a", instruction: "别的项目", project_id: "luban-phone" });
      // A job written before the field existed stays visible everywhere.
      await mesh.store.create({ id: "job-legacy", source: "a", target: "a", instruction: "老任务" });

      // No project named: the desktop console still sees the whole machine.
      expect(await ids(`${base}api/jobs`)).toEqual(["job-here", "job-legacy", "job-other"]);
      expect(await ids(`${base}api/jobs?project=conductor`)).toEqual(["job-here", "job-legacy"]);
      expect(await ids(`${base}api/jobs?project=luban-phone`)).toEqual(["job-legacy", "job-other"]);
    } finally {
      await web.stop();
      await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 20_000);
});

/**
 * The console polls the job list every 2.5s and only reads the summary rows: a
 * reply that carried up to 500 log lines of every run was ~2MB, and the
 * renderer kept a copy per poll until it died of memory (which the desktop shell
 * treated as a crash and answered with a rebuild that took the foreground).
 */
describe("job list payload", () => {
  it("keeps run logs out of the polled list and serves the tail with the detail", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-jobs-payload-"));
    const config = testConfig(root);
    await mkdir(config.workspace, { recursive: true });
    const mesh = new MeshRuntime(config);
    await mesh.start();
    const web = new LubanWebServer(config, mesh, { port: 0 });
    const base = await web.start();
    try {
      await mesh.store.create({ id: "job-heavy", source: "a", target: "a", instruction: "长任务", project_id: "conductor" });
      await mesh.store.update("job-heavy", { logs: [{ t: 1, level: "info", msg: "bash: npm test" }] });
      // The replay buffer lives in the runtime; seeding it is the cheapest way to
      // exercise `?since=` without running a real agent.
      const streams = (mesh as unknown as {
        jobStreams: Map<string, Array<{ seq: number; at: number; event: unknown }>>;
      }).jobStreams;
      streams.set("job-heavy", [
        { seq: 1, at: 1, event: { kind: "thinking", text: "first" } },
        { seq: 2, at: 2, event: { kind: "delta", text: "second" } },
      ]);

      const list = await (await fetch(`${base}api/jobs?project=conductor`)).json() as Array<{ id: string; logs: unknown[] }>;
      expect(list.find(job => job.id === "job-heavy")?.logs).toEqual([]);

      const detail = await (await fetch(`${base}api/jobs/job-heavy`)).json() as {
        logs: Array<{ msg: string }>; events: Array<{ seq: number }>;
      };
      expect(detail.logs.map(log => log.msg)).toEqual(["bash: npm test"]);
      expect(detail.events.map(event => event.seq)).toEqual([1, 2]);

      const tail = await (await fetch(`${base}api/jobs/job-heavy?since=1`)).json() as { events: Array<{ seq: number }>; event_next: number };
      expect(tail.events.map(event => event.seq)).toEqual([2]);
      expect(tail.event_next).toBe(2);
      const phone = await (await fetch(`${base}api/jobs/job-heavy?mobile=1&since=1`)).json();
      expect(phone).toMatchObject({ logs: [], events: [{ seq: 2 }], event_next: 2, event_complete: true, approvals: [], questions: [] });
      streams.set("job-heavy", [{ seq: 8, at: 3, event: { kind: "delta", text: "after gap" } }]);
      expect(await (await fetch(`${base}api/jobs/job-heavy?mobile=1&since=2`)).json()).toMatchObject({ event_complete: false });
    } finally {
      await web.stop();
      await mesh.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 20_000);
});
