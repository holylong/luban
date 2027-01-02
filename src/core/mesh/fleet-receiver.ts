import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { SandboxSettings } from "../types.js";
import { fleetBuild } from "./fleet-build.js";
import { checkFleetPath, checkManifest, fleetFile, FLEET_CHUNK, writeFleetCopy, type FleetFile } from "./fleet-snapshot.js";

interface WindowOptions {
  parent: string;
  command?: string;
  artifact?: string;
  sandbox: SandboxSettings;
  signal: AbortSignal;
  /** One local pre-approval, valid only inside an already paired window. */
  approvedUntil?: number;
  checkGrant?: () => Promise<void>;
  approve: (question: string, signal: AbortSignal, action: "files" | "build") => Promise<boolean>;
  log: (message: string) => void;
  /** Daemon logs must never contain remote filenames, build output or local paths. */
  event?: (event: "saved" | "built" | "failed" | "denied") => void;
}

type Phase = "review" | "upload" | "saving" | "confirm" | "running" | "done" | "denied" | "failed";
interface Transfer {
  id: string;
  files: FleetFile[];
  build: boolean;
  preapproved: boolean;
  phase: Phase;
  stop: AbortController;
  signal: AbortSignal;
  lastActivity: number;
  missing: FleetFile[];
  incoming?: Buffer;
  received: number;
  code?: number;
  output?: { file: FleetFile; data: Buffer };
}

/** One active transaction. Neither the destination nor the command nor the
 * return path is an RPC argument. A new window starts with an empty cache. */
export function fleetReceiver(options: WindowOptions) {
  const { command, artifact, log, approve } = options;
  if (artifact) {
    checkFleetPath(artifact);
    if (!command) throw new Error("指定 --artifact 还需要 --command");
  }
  let cache = new Map<string, Buffer>();
  let active: Transfer | undefined;
  let nextUntil = options.checkGrant ? options.approvedUntil ?? 0 : 0;

  function fail(job: Transfer, error: unknown) {
    job.phase = "failed";
    job.incoming = undefined;
    options.event?.("failed");
    log(`任务失败：${error instanceof Error ? error.message : "传输中断"}`);
  }

  async function review(job: Transfer, total: number) {
    const preview = job.files.slice(0, 8).map(file => file.path).join("、") + (job.files.length > 8 ? "…" : "");
    const summary = `收到 ${job.files.length} 个文件，${total} 字节${job.build ? "，请求构建" : "，仅传文件"}。\n${preview}`;
    if (job.preapproved) log(`已使用一次预授权，后续任务将重新询问。${summary}`);
    const yes = job.preapproved || await approve(`${summary}\n接收到新目录？`, job.signal, "files");
    if (options.checkGrant) await options.checkGrant();
    job.signal.throwIfAborted();
    if (!yes) { job.phase = "denied"; options.event?.("denied"); return; }
    const unique = new Map(job.files.map(file => [file.hash, file]));
    job.missing = [...unique.values()].filter(file => !cache.has(file.hash));
    job.incoming = Buffer.alloc(job.missing.reduce((size, file) => size + file.size, 0));
    job.lastActivity = Date.now();
    job.phase = "upload";
  }

  async function finish(job: Transfer) {
    const next = new Map<string, Buffer>();
    for (const file of job.files) {
      const previous = cache.get(file.hash);
      if (previous) next.set(file.hash, previous);
    }
    let cursor = 0;
    for (const file of job.missing) {
      // Don't pin a whole past upload for one unchanged file.
      next.set(file.hash, Buffer.from(job.incoming!.subarray(cursor, cursor + file.size)));
      cursor += file.size;
    }
    job.incoming = undefined;
    if (options.checkGrant) await options.checkGrant();
    const root = await writeFleetCopy(options.parent, { files: job.files, blobs: next }, "in", job.signal);
    job.signal.throwIfAborted();
    cache = next;
    options.event?.("saved");
    log(`已接收：${root}（新增传输 ${cursor} 字节）`);
    if (job.build && command) {
      job.phase = "confirm";
      const yes = (job.preapproved && Date.now() < options.approvedUntil!) || await approve(`请先检查副本。项目脚本可读写本机，独立目录不是安全沙箱。\n命令：${command}\n回传：${artifact ?? "无"}\n仅本次执行？`, job.signal, "build");
      job.signal.throwIfAborted();
      if (!yes) { job.phase = "denied"; options.event?.("denied"); return; }
      // Some destinations alias differently named paths. Never return an
      // input file as the result of a successful build.
      if (artifact && await lstat(join(root, artifact)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      })) throw new Error("产物路径已存在，请从输入中移除该文件");
      if (options.checkGrant) await options.checkGrant();
      job.signal.throwIfAborted();
      job.phase = "running";
      const signal = AbortSignal.any([job.signal, AbortSignal.timeout(600_000)]);
      const result = await fleetBuild(root, command, options.sandbox, signal);
      job.code = result.code;
      log(`构建退出码：${result.code}${result.log ? `\n${result.log}` : ""}`);
      if (result.code !== 0) { job.phase = "failed"; options.event?.("failed"); return; }
      if (artifact) {
        const { file, data } = await fleetFile(root, artifact);
        job.output = { file: { ...file, path: basename(file.path), executable: false }, data };
      }
    }
    job.signal.throwIfAborted();
    job.lastActivity = Date.now();
    job.phase = "done";
    if (job.build) options.event?.("built");
  }

  return async (body: Buffer): Promise<unknown> => {
    options.signal.throwIfAborted();
    const input = JSON.parse(body.toString("utf8"));
    if (input.op === "offer") {
      if (active && !active.signal.aborted) {
        // Keep an artifact reserved until the sender has saved it. Abandoned
        // transfers cannot hold a window indefinitely after a disconnect.
        const transferring = active.phase === "upload" || (active.phase === "done" && active.output);
        if (transferring && Date.now() - active.lastActivity > 120_000) active.stop.abort();
        else if (transferring || !["done", "denied", "failed"].includes(active.phase)) return { busy: true };
      }
      if (Object.keys(input).some(key => !["op", "files", "build"].includes(key)) || typeof input.build !== "boolean"
        || (input.build && !command)) throw new Error("不允许执行");
      const files: FleetFile[] = input.files;
      const total = checkManifest(files);
      if (input.build && artifact && files.some(file => file.path.normalize().toLowerCase() === artifact.normalize().toLowerCase())) {
        throw new Error("产物已存在于输入中");
      }
      const stop = new AbortController();
      const signal = AbortSignal.any([options.signal, stop.signal]);
      const job: Transfer = { id: randomUUID(), build: input.build, files, phase: "review", stop, signal,
        preapproved: Date.now() < nextUntil, lastActivity: Date.now(), missing: [], received: 0 };
      // Consume before awaiting anything. Even a cancelled task spends the grant.
      nextUntil = 0;
      active = job;
      void review(job, total).catch(error => fail(job, error));
      return { id: job.id };
    }
    const job = active;
    if (!job || job.id !== input.id) throw new Error("无效任务");
    job.signal.throwIfAborted();
    if (input.op === "cancel") {
      job.stop.abort();
      job.incoming = undefined;
      job.output = undefined;
      return { cancelled: true };
    }
    if (input.op === "status") return { phase: job.phase, code: job.code, artifact: job.output?.file,
      missing: job.phase === "upload" ? job.missing.map(file => file.hash) : undefined };
    if (job.phase === "upload" && job.incoming) {
      if (input.op === "data" && input.offset === job.received && typeof input.data === "string") {
        const chunk = Buffer.from(input.data, "base64");
        if (!chunk.length || chunk.length !== Math.min(FLEET_CHUNK, job.incoming.length - job.received)) throw new Error("分块长度错误");
        job.received += chunk.copy(job.incoming, job.received);
        job.lastActivity = Date.now();
        return { received: job.received };
      }
      if (input.op === "finish" && job.received === job.incoming.length) {
        job.phase = "saving";
        void finish(job).catch(error => fail(job, error));
        return { accepted: true };
      }
    }
    if (input.op === "read" && job.phase === "done" && job.output && Number.isSafeInteger(input.offset)
      && input.offset >= 0 && input.offset < job.output.data.length) {
      job.lastActivity = Date.now();
      return { data: job.output.data.subarray(input.offset, input.offset + FLEET_CHUNK).toString("base64") };
    }
    if (input.op === "saved" && job.phase === "done" && job.output) {
      job.output = undefined;
      return { released: true };
    }
    throw new Error("无效的传输状态");
  };
}
