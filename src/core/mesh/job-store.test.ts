import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MeshJobStore } from "./job-store.js";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

describe("MeshJobStore", () => {
  it("reads only the newest requested records, but fills a project page past corrupt and unrelated jobs", async ({ onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), "luban-job-pages-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const store = new MeshJobStore(directory);
    for (let i = 0; i < 20; i++) {
      const path = store.path(`job-${i}`);
      const row = { id: `job-${i}`, project_id: i === 1 ? undefined : i === 3 ? "mine" : "other" };
      await writeFile(path, i === 2 ? "{" : JSON.stringify(row));
      await utimes(path, 100 + i, 100 + i);
    }
    vi.mocked(readFile).mockClear();
    expect(await store.list(0)).toEqual([]);
    expect((await store.list(2)).map(job => job.id)).toEqual(["job-19", "job-18"]);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect((await store.list(2, "mine")).map(job => job.id)).toEqual(["job-3", "job-1"]);
    expect(await store.list(Infinity)).toHaveLength(19);
  });

  it("reuses unchanged log-free rows without hiding detail logs or another window's edits", async ({ onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), "luban-job-overviews-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const store = new MeshJobStore(directory);
    const other = new MeshJobStore(directory);
    const job = await store.create({ source: "a", target: "b", instruction: "work", owner_pid: 123, instance_id: "old" });
    await store.log(job.id, "info", "detail");
    const overview = () => store.list(10, undefined, { omitLogs: true });
    const [row] = await overview();
    expect(row.logs).toEqual([]);
    row.title = "changed in memory";
    vi.mocked(readFile).mockClear();
    expect(await overview()).toMatchObject([{ title: "work", logs: [] }]);
    expect(readFile).not.toHaveBeenCalled();
    expect(await store.list()).toMatchObject([{ logs: [{ msg: "detail" }] }]);
    await other.update(job.id, { instance_id: "new", owner_pid: process.pid, title: "claimed" });
    expect(await overview()).toMatchObject([{ title: "claimed", logs: [] }]);
    expect(await store.transition(job.id, "queued", { status: "failed" }, row)).toBeUndefined();
    expect(await store.get(job.id)).toMatchObject({ status: "queued", logs: [{ msg: "detail" }] });
  });

  it("persists Python-compatible job records and logs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "luban-jobs-"));
    const store = new MeshJobStore(directory);
    const job = await store.create({ id: "job-test", source: "a", target: "b", instruction: "work" });
    await Promise.all([store.log(job.id, "tool", "read"), store.log(job.id, "info", "done")]);
    await store.finish(job.id, "done", "ok");
    const saved = await store.get(job.id);
    expect(saved?.status).toBe("done");
    expect(saved?.result).toBe("ok");
    expect(saved?.logs.map((line) => line.msg)).toEqual(["read", "done"]);
  });
});
