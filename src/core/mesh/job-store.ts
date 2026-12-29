import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AttachedImage, WebJobMode, WorkspacePreset } from "../types.js";

export type MeshJobStatus = "queued" | "pending" | "working" | "paused" | "done" | "failed" | "cancelled";

export interface MeshJobLog {
  t: number;
  level: string;
  msg: string;
}

export interface MeshJob {
  id: string;
  source: string;
  target: string;
  kind: string;
  /** Keep the tool boundary across queuing and process restarts. */
  mode?: WebJobMode;
  preset?: WorkspacePreset;
  project_id: string;
  workspace: string;
  instruction: string;
  images?: AttachedImage[];
  title: string;
  status: MeshJobStatus;
  progress: number;
  logs: MeshJobLog[];
  result: string;
  error: string;
  created_at: number;
  updated_at: number;
  done_at: number | null;
  log_offset: number;
  lease_seconds?: number;
  lease_deadline?: number;
  runtime?: string;
  instance_id?: string;
  /** Local process owning the job; absent on older records. */
  owner_pid?: number;
  session_id?: string;
  /** A new job that appends its instruction to an existing session. */
  continues_session?: boolean;
  resume_count?: number;
  queued_at?: number;
}

export class MeshJobStore {
  private writes: Promise<void> = Promise.resolve();
  // Cache only the log-free rows polled by the workbench. Serialized copies
  // cannot be mutated by callers, and full reads always go back to disk.
  private readonly overviews = new Map<string, { stamp: string; body: string }>();

  constructor(readonly directory: string) {}

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  path(id: string): string {
    if (!/^[a-zA-Z0-9._-]+$/u.test(id)) throw new Error(`invalid job id: ${id}`);
    return join(this.directory, `${id}.json`);
  }

  async create(fields: Partial<MeshJob> & Pick<MeshJob, "source" | "target" | "instruction">): Promise<MeshJob> {
    const now = Date.now() / 1000;
    const job: MeshJob = {
      id: fields.id || `job-${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      source: fields.source,
      target: fields.target,
      kind: fields.kind || "task",
      ...(fields.mode ? { mode: fields.mode } : {}),
      ...(fields.preset ? { preset: fields.preset } : {}),
      project_id: fields.project_id || "",
      workspace: fields.workspace || "",
      instruction: fields.instruction,
      ...(fields.images?.length ? { images: fields.images } : {}),
      title: fields.title || fields.instruction.slice(0, 60) || fields.kind || "task",
      status: fields.status || "queued",
      progress: fields.progress || 0,
      logs: fields.logs || [],
      result: fields.result || "",
      error: fields.error || "",
      created_at: fields.created_at || now,
      updated_at: fields.updated_at || now,
      done_at: fields.done_at ?? null,
      log_offset: fields.log_offset || 0,
      ...(fields.lease_seconds ? { lease_seconds: fields.lease_seconds } : {}),
      ...(fields.lease_deadline ? { lease_deadline: fields.lease_deadline } : {}),
      ...(fields.runtime ? { runtime: fields.runtime } : {}),
      ...(fields.instance_id ? { instance_id: fields.instance_id } : {}),
      ...(fields.owner_pid ? { owner_pid: fields.owner_pid } : {}),
      ...(fields.session_id ? { session_id: fields.session_id } : {}),
      ...(fields.continues_session ? { continues_session: true } : {}),
    };
    await this.put(job);
    return job;
  }

  async get(id: string): Promise<MeshJob | undefined> {
    try {
      return JSON.parse(await readFile(this.path(id), "utf8")) as MeshJob;
    } catch {
      return undefined;
    }
  }

  /**
   * Newest jobs first, optionally narrowed to one project.
   *
   * The job directory is per machine, not per workspace: a relay node serving
   * one project used to list the sessions of every other project on this
   * computer, which is how a phone ended up reading another workspace's turns.
   * A job without a project predates the field and stays visible everywhere.
   */
  async list(limit = 50, project?: string, options: { omitLogs?: boolean; signal?: AbortSignal } = {}): Promise<MeshJob[]> {
    limit = Math.floor(limit);
    if (!(limit > 0)) return [];
    await this.initialize();
    const names = (await readdir(this.directory)).filter(name => name.endsWith(".json"));
    // Sort cheap metadata first. Never queue thousands of log reads in front
    // of the session save and job creation for the user's first instruction.
    const files: { path: string; mtime: number; stamp: string }[] = [];
    for (let i = 0; i < names.length; i += 48) {
      if (options.signal?.aborted) return [];
      const batch = await Promise.all(names.slice(i, i + 48).map(async name => {
        const path = join(this.directory, name);
        const info = await stat(path).catch(() => undefined);
        if (info?.isFile()) return { path, mtime: info.mtimeMs, stamp: `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` };
      }));
      for (const file of batch) if (file) files.push(file);
    }
    files.sort((a, b) => b.mtime - a.mtime);
    const jobs: MeshJob[] = [];
    for (let i = 0; i < files.length && jobs.length < limit;) {
      if (options.signal?.aborted) return [];
      const batch = files.slice(i, i + (project ? 8 : Math.min(8, limit - jobs.length)));
      i += batch.length;
      const rows = await Promise.all(batch.map(({ path, stamp }) => this.readRow(path, options.omitLogs ? stamp : undefined)));
      // Keep scanning past other projects and unreadable files until the
      // requested number of matching jobs (or the end of history) is reached.
      for (const job of rows) {
        if (job && (!project || !job.project_id || job.project_id === project)) jobs.push(job);
        if (jobs.length >= limit) break;
      }
    }
    return jobs;
  }

  private async readRow(path: string, overviewStamp?: string): Promise<MeshJob | undefined> {
    try {
      const cached = this.overviews.get(path);
      if (cached && cached.stamp === overviewStamp) return JSON.parse(cached.body) as MeshJob;
      const job = JSON.parse(await readFile(path, "utf8")) as MeshJob;
      if (!overviewStamp) return job;
      job.logs = [];
      const body = JSON.stringify(job);
      if (body.length <= 16_384) {
        this.overviews.set(path, { stamp: overviewStamp, body });
        if (this.overviews.size > 512) this.overviews.delete(this.overviews.keys().next().value!);
      }
      return job;
    } catch { return undefined; } // Removed or mid-write.
  }

  async put(job: MeshJob): Promise<void> {
    await this.serial(async () => {
      await this.atomicWrite(this.path(job.id), `${JSON.stringify(job, null, 1)}\n`);
    });
  }

  async update(id: string, fields: Partial<MeshJob>): Promise<MeshJob | undefined> {
    let updated: MeshJob | undefined;
    await this.serial(async () => {
      const job = await this.get(id);
      if (!job) return;
      updated = { ...job, ...fields, updated_at: Date.now() / 1000 };
      await this.writeUnlocked(updated);
    });
    return updated;
  }

  async log(id: string, level: string, message: string): Promise<void> {
    try {
      await this.serial(async () => {
        const job = await this.get(id);
        if (!job) return;
        job.logs = [...(job.logs || []), { t: Date.now() / 1000, level, msg: String(message).slice(0, 2000) }].slice(-1000);
        job.updated_at = Date.now() / 1000;
        await this.writeUnlocked(job);
      });
    } catch {
      // Job log lines are best-effort; a blocked write must never take down the node.
    }
  }

  async transition(id: string, expected: MeshJobStatus, fields: Partial<MeshJob>,
    owner?: Pick<MeshJob, "instance_id" | "owner_pid">): Promise<MeshJob | undefined> {
    let updated: MeshJob | undefined;
    await this.serial(async () => {
      const job = await this.get(id);
      if (!job || job.status !== expected) return;
      if (owner && (job.instance_id !== owner.instance_id || job.owner_pid !== owner.owner_pid)) return;
      updated = { ...job, ...fields, updated_at: Date.now() / 1000 };
      await this.writeUnlocked(updated);
    });
    return updated;
  }

  async finish(id: string, status: MeshJobStatus, result = "", error = ""): Promise<void> {
    await this.update(id, { status, result, error, done_at: Date.now() / 1000 });
  }

  private async writeUnlocked(job: MeshJob): Promise<void> {
    await this.atomicWrite(this.path(job.id), `${JSON.stringify(job, null, 1)}\n`);
  }

  private async atomicWrite(path: string, content: string): Promise<void> {
    await this.initialize();
    const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(temporary, content, "utf8");
    try {
      await this.renameWithRetry(temporary, path);
    } catch {
      await unlink(temporary).catch(() => undefined);
      // Fall back to an in-place overwrite when the atomic rename is blocked
      // by a transient Windows file lock or real-time antivirus scan.
      await writeFile(path, content, "utf8");
    }
  }

  private async renameWithRetry(temporary: string, path: string): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporary, path);
        return;
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
        if (!["EPERM", "EBUSY", "EACCES"].includes(code) || attempt >= 15) throw error;
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 20 * (attempt + 1)));
      }
    }
  }

  private async serial(operation: () => Promise<void>): Promise<void> {
    const next = this.writes.then(operation, operation);
    this.writes = next.catch(() => undefined);
    await next;
  }
}
