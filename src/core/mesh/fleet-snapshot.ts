import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { promisify } from "node:util";
import { workspaceGlob } from "../glob.js";
import { resolveInside, sensitivePath } from "../paths.js";
import { DEFAULT_SYNC_IGNORE, ignoreGlobs, safeWorkspacePath, sha256 } from "./sync.js";

// Keep the temporary cache bounded and private to a single receive process.
// 3 layers of base64 (data, inner body, sealed request) must fit MAX_BOX.
export const FLEET_CHUNK = 768 * 1024;
export const FLEET_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 8000;
export interface FleetFile { path: string; size: number; hash: string; executable: boolean }
export interface FleetSnapshot { files: FleetFile[]; blobs: Map<string, Buffer> }

export function checkFleetPath(path: string): void {
  if (typeof path !== "string" || !path || path.length > 512 || sensitivePath(path)
    || /[\\:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) || path.split("/").some(part => !part || /[ .]$/u.test(part)
      || /^(?:\.luban|\.dagent|node_modules|relay-keys|(?:relay-)?accounts\.json|\.git|\.gitmodules|\.svn|\.hg)$/iu.test(part)
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
    throw new Error("不支持敏感、保留或不可移植的文件路径");
  }
}

export function checkManifest(files: FleetFile[]): number {
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES || Buffer.byteLength(JSON.stringify(files)) > 1536 * 1024) {
    throw new Error("文件清单为空或过大（最多 8000 个文件、1.5 MiB 清单）");
  }
  const paths = new Set<string>(), sizes = new Map<string, number>();
  let total = 0;
  for (const file of files) {
    if (!file || typeof file !== "object" || Object.keys(file).some(key => !["path", "size", "hash", "executable"].includes(key))) {
      throw new Error("无效文件清单");
    }
    checkFleetPath(file.path);
    const id = file.path.normalize("NFC").toLowerCase();
    if (paths.has(id) || !Number.isSafeInteger(file.size) || file.size < 0 || typeof file.executable !== "boolean"
      || typeof file.hash !== "string" || !/^[a-f0-9]{64}$/u.test(file.hash)
      || (sizes.has(file.hash) && sizes.get(file.hash) !== file.size)) throw new Error("重复路径或无效文件清单");
    total += file.size;
    if (total > FLEET_BYTES) throw new Error("快照超过 128 MiB");
    paths.add(id);
    sizes.set(file.hash, file.size);
  }
  return total;
}

/** No links (including hardlinks), devices, special files or unbounded reads.
 * The approved root itself must not be redirected by a build script. */
export async function fleetFile(root: string, name: string, remaining = FLEET_BYTES) {
  checkFleetPath(name);
  if (await realpath(root) !== root) throw new Error("根目录已改变");
  const path = await safeWorkspacePath(root, name);
  await resolveInside(root, name);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > remaining) throw new Error("仅支持普通文件，快照和产物分别限 128 MiB");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== info.ino || opened.dev !== info.dev || opened.size !== info.size) {
      throw new Error("读取时文件已改变");
    }
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error("读取时文件已改变");
      offset += bytesRead;
    }
    const file = { path: name, size: data.length, hash: sha256(data), executable: Boolean(info.mode & 0o111) };
    return { file, data };
  } finally { await handle.close(); }
}

async function projectFiles(root: string, ignore: string[], signal: AbortSignal) {
  const patterns = ignoreGlobs([...new Set([...DEFAULT_SYNC_IGNORE, ...ignore, ".hg", ".svn", "accounts.json", "relay-accounts.json"])]);
  const paths = await workspaceGlob("**/*", { cwd: root, onlyFiles: true, dot: true,
    ignore: [...patterns, "**/fleet-in-*/**", "**/fleet-out-*/**", "**/.gitmodules"] });
  // Intersect with Git's own view instead of interpreting .gitignore as globs.
  // A broken repository must not silently turn into a send-everything scan.
  try {
    const { stdout } = await promisify(execFile)("git", ["-c", "core.fsmonitor=false", "ls-files", "-co", "--exclude-standard", "-z", "--", "."],
      { cwd: root, signal, timeout: 15000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: "C" } });
    const included = new Set(stdout.split("\0"));
    return paths.filter(path => included.has(path)).sort();
  } catch (error) {
    signal.throwIfAborted();
    if (!String(error).includes("not a git repository") && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (paths.some(path => /(^|\/)\.gitignore$/u.test(path)) || await lstat(join(root, ".git")).catch(() => undefined)) {
      throw new Error("不能核对 Git 忽略规则，请检查仓库或改为发送单个文件");
    }
    return paths.sort();
  }
}

export async function fleetSnapshot(workspace: string, input: string, ignore: string[], signal: AbortSignal): Promise<FleetSnapshot> {
  const root = await realpath(workspace);
  if (root === parse(root).root || sensitivePath(root)) throw new Error("不能发送根目录或敏感工作区");
  // Only a literal dot can authorize the whole tree, never a normalized alias.
  const names = input === "." ? await projectFiles(root, ignore, signal) : [input.replaceAll("\\", "/").replace(/^\.\//u, "")];
  if (names.length > MAX_FILES) throw new Error("文件超过 8000 个，请缩小范围");
  const files: FleetFile[] = [], blobs = new Map<string, Buffer>();
  let remaining = FLEET_BYTES;
  for (const name of names) {
    signal.throwIfAborted();
    const { file, data } = await fleetFile(root, name, remaining);
    remaining -= file.size;
    files.push(file);
    blobs.set(file.hash, data);
  }
  checkManifest(files);
  return { files, blobs };
}

/** Never merge into a live project. No mode bits beyond the owner's are sent. */
export async function writeFleetCopy(parent: string, snapshot: FleetSnapshot, direction: "in" | "out", signal: AbortSignal) {
  signal.throwIfAborted();
  checkManifest(snapshot.files);
  if (await realpath(parent) !== parent) throw new Error("目标目录已改变");
  const root = await mkdtemp(join(parent, `fleet-${direction}-`));
  try {
    for (const file of snapshot.files) {
      signal.throwIfAborted();
      const data = snapshot.blobs.get(file.hash);
      if (!data || data.length !== file.size || sha256(data) !== file.hash) throw new Error("文件完整性校验失败");
      const path = await safeWorkspacePath(root, file.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, data, { flag: "wx", mode: direction === "in" && file.executable ? 0o700 : 0o600 });
    }
    return root;
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
