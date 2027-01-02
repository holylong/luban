import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkManifest, FLEET_CHUNK, writeFleetCopy, type FleetFile, type FleetSnapshot } from "./fleet-snapshot.js";

export interface FleetPeer {
  id: string;
  canRun: boolean;
  returnsArtifact?: boolean;
  call(input: unknown, signal: AbortSignal): Promise<unknown>;
}

interface Reply {
  id?: string; busy?: boolean; phase?: string; code?: number; missing?: string[]; received?: number;
  accepted?: boolean; artifact?: FleetFile; data?: string;
}

/** One offer, then poll rather than keeping an HTTP response open across a
 * human approval or a long build. Never retry a build on a lost receipt. */
export async function sendFleet(peer: FleetPeer, snapshot: FleetSnapshot, workspace: string, build: boolean,
  signal: AbortSignal, progress: (message: string) => void = () => {}) {
  if (build && !peer.canRun) throw new Error("对方只接收文件，未开启构建");
  const root = await realpath(workspace);
  const { files, blobs } = snapshot;
  const bytes = checkManifest(files);
  const offer = await peer.call({ op: "offer", files, build }, signal) as Reply;
  if (offer.busy) throw new Error("接收端正在处理其他任务");
  const id = offer.id;
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/u.test(id)) throw new Error("无效任务编号");
  const rpc = async (op: string, fields = {}) => await peer.call({ id, op, ...fields }, signal) as Reply;
  const stages: Record<string, string> = { review: "等待接收端同意", saving: "正在校验并写入副本", confirm: "等待接收端确认构建", running: "正在构建" };
  async function waitFor(expected: "upload" | "done") {
    let previous: string | undefined;
    for (;;) {
      const reply = await rpc("status");
      const phase = reply.phase;
      if (phase === expected) return reply;
      if (phase === "denied") throw new Error("接收端未同意本次操作");
      if (phase === "failed") throw new Error(`接收端任务失败${Number.isInteger(reply.code) ? `，退出码 ${reply.code}` : ""}，请检查对方接收窗口或后台状态`);
      if (!phase || !Object.hasOwn(stages, phase)) throw new Error("接收端状态异常");
      if (phase !== previous) progress(stages[phase]!);
      previous = phase;
      await delay(500, undefined, { signal });
    }
  }
  try {
    const { missing } = await waitFor("upload");
    if (!Array.isArray(missing) || new Set(missing).size !== missing.length || missing.some(hash => !blobs.has(hash))) {
      throw new Error("无效的增量请求");
    }
    const upload = Buffer.concat(missing.map(hash => blobs.get(hash)!));
    progress(`增量上传 ${upload.length} / ${bytes} 字节`);
    for (let offset = 0; offset < upload.length; offset += FLEET_CHUNK) {
      const chunk = upload.subarray(offset, offset + FLEET_CHUNK);
      const receipt = await rpc("data", { offset, data: chunk.toString("base64") });
      if (receipt.received !== offset + chunk.length) throw new Error("上传回执不匹配");
    }
    if (!(await rpc("finish")).accepted) throw new Error("接收端未确认上传");
    const { artifact, code } = await waitFor("done");
    if (build && code !== 0) throw new Error("未收到成功构建回执");
    const receipt = { id, files: files.length, bytes, uploaded: upload.length, code };
    if (!artifact && build && peer.returnsArtifact) throw new Error("未收到约定的构建产物");
    if (!artifact) return receipt;
    checkManifest([artifact]);
    if (!build || peer.returnsArtifact === false || artifact.path.includes("/")) throw new Error("无效产物");
    progress(`取回 ${artifact.path}（${artifact.size} 字节）`);
    const data = Buffer.alloc(artifact.size);
    for (let offset = 0; offset < data.length; offset += FLEET_CHUNK) {
      const reply = await rpc("read", { offset });
      if (typeof reply.data !== "string") throw new Error("缺少产物分块");
      const chunk = Buffer.from(reply.data, "base64");
      if (chunk.length !== Math.min(FLEET_CHUNK, data.length - offset)) throw new Error("不完整的产物");
      chunk.copy(data, offset);
    }
    const output = await writeFleetCopy(root, { files: [artifact], blobs: new Map([[artifact.hash, data]]) }, "out", signal);
    // Losing a cleanup acknowledgement cannot undo a verified local copy.
    await peer.call({ op: "saved", id }, AbortSignal.timeout(2000)).catch(() => undefined);
    return { ...receipt, artifact: join(output, artifact.path), sha256: artifact.hash };
  } catch (error) {
    // The remote owner remains in control if connectivity is lost.
    await peer.call({ op: "cancel", id }, AbortSignal.timeout(2000)).catch(() => undefined);
    throw error;
  }
}
