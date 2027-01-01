import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writePrivateFile } from "./private-file.js";
import { withFileLock } from "./session-lock.js";
import { stripJsonComments } from "./json-comments.js";
import { CODEX_DESTINATION } from "./service-defaults.js";

type JsonObject = Record<string, unknown>;

export function record(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function parseObject(source: string): JsonObject {
  const parsed = JSON.parse(stripJsonComments(source));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
  return parsed as JsonObject;
}

export function readJson(path: string, forUpdate = false): JsonObject {
  try { return parseObject(readFileSync(path, "utf8")); }
  catch (error) {
    if (forUpdate && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("无法读取个人配置，请先修复 config.json，未覆盖原文件", { cause: error });
    }
    return {};
  }
}

export function hasReviewedMode(permission: JsonObject): boolean {
  return permission.mode_reviewed === true
    && (permission.mode === "ask" || permission.mode === "edits" || permission.mode === "allow");
}

/** Check the file we actually read. Another window can atomically replace
 * config.json between the path check and the read. */
function globalSnapshot(path: string, forUpdate: boolean): { config: JsonObject; shareable: boolean; source?: string } {
  const empty = { config: {}, shareable: false };
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return empty;
    if (!entry.isFile()) throw new Error("config.json must be a regular file");
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || (process.platform !== "win32" && info.uid !== process.getuid?.())) {
        throw new Error("config.json must be owned by the current user and not linked");
      }
      if (forUpdate && process.platform !== "win32" && !(info.mode & 0o200)) throw new Error("config.json is read-only");
      const source = readFileSync(fd, "utf8");
      const config = parseObject(source);
      const shareable = process.platform === "win32" || !(info.mode & 0o022);
      return { config, shareable, source };
    } finally { closeSync(fd); }
  } catch (error) {
    if (forUpdate) throw new Error("请检查 config.json 的内容、所有者和文件权限，未覆盖原文件", { cause: error });
    return empty;
  }
}

export function readGlobalConfig(home: string, forUpdate = false): JsonObject {
  return globalSnapshot(join(home, "config.json"), forUpdate).config;
}

/** A private rewrite must never activate previously ignored grants. Both
 * startup and interactive changes must check this under the same file lock. */
export function globalConfigForUpdate(path: string) {
  const snapshot = globalSnapshot(path, true);
  const permission = record(snapshot.config.permission);
  if (!snapshot.shareable && (permission.daemon_trusted_model_url === CODEX_DESTINATION
    || (hasReviewedMode(permission) && (permission.share_with_phone === true
      || (permission.mode === "allow" && permission.terminal_allow_all_commands === true))))) {
    throw new Error("请先核对 config.json 的全局授权并移除组和其他用户的写权限");
  }
  return snapshot;
}

/** Serialize the whole read/modify/replace, not just the rename. Do not hold
 * this lock during network requests. Return false to skip a no-op write. */
export async function updateGlobalConfig<T>(home: string, change: (config: JsonObject) => T | Promise<T>): Promise<T> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const path = join(home, "config.json");
  return withFileLock(path, async () => {
    const { config } = globalConfigForUpdate(path);
    const result = await change(config);
    if (result !== false) await writePrivateFile(path, `${JSON.stringify(config, null, 2)}\n`);
    return result;
  });
}

/** Never use a project file, job payload or merged settings for a grant. */
export function readPermissionFile(home: string) {
  const { config, shareable } = globalSnapshot(join(home, "config.json"), false);
  const permission = record(config.permission);
  const modeReviewed = hasReviewedMode(permission);
  return {
    permission, sandbox: record(config.sandbox), modeReviewed, shareable,
    shareWithPhone: shareable && modeReviewed && permission.share_with_phone === true,
    trustCodex: shareable && permission.daemon_trusted_model_url === CODEX_DESTINATION,
  };
}
