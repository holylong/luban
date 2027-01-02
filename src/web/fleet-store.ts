import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { isAbsolute, join, parse, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkFleetPath } from "../core/mesh/fleet-snapshot.js";
import { sensitivePath } from "../core/paths.js";
import { writePrivateFile } from "../core/private-file.js";
import { withFileLock } from "../core/session-lock.js";
import type { FleetAccess } from "./fleet-client.js";
import { relayOrigin } from "./relay-access.js";

/** A second, explicit local grant. A pairing alone never authorizes a write. */
export interface FleetBackground {
  revision: string;
  parent: string;
  mode: "files" | "build";
  command?: string;
  artifact?: string;
}

function validateBackground(value: FleetBackground) {
  const { revision, parent, mode, command, artifact } = value;
  const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
  if (typeof revision !== "string" || !/^[a-f0-9]{32}$/u.test(revision)
    || typeof parent !== "string" || !isAbsolute(parent) || parse(parent).root === parent || resolve(parent) !== parent
    || unsafe.test(parent) || sensitivePath(parent)) throw new Error("后台接收目录或授权记录无效");
  if (mode === "files" && command === undefined && artifact === undefined) return;
  if (mode !== "build" || typeof command !== "string" || !command.trim() || command.length > 4096 || unsafe.test(command)) {
    throw new Error("后台执行须指定有效的单行 --command，--artifact 不能单独使用");
  }
  if (artifact !== undefined) checkFleetPath(artifact);
}

export function backgroundPolicy(parent: string, command?: string, artifact?: string): FleetBackground {
  const policy: FleetBackground = { revision: randomBytes(16).toString("hex"), parent, mode: command === undefined ? "files" : "build" };
  if (command !== undefined) policy.command = command.trim();
  if (artifact !== undefined) policy.artifact = artifact.replaceAll("\\", "/");
  validateBackground(policy);
  return policy;
}

export interface FleetGrant {
  alias: string;
  direction: "send" | "receive";
  id: string;
  sender: string;
  key: string;
  background?: FleetBackground;
}

export function checkAlias(alias: string): void {
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u.test(alias) || /^recv-/iu.test(alias) || alias.normalize() !== alias) {
    throw new Error("设备别名限 1–32 个字母、汉字、数字、下划线或短横线，以字母、汉字或数字开头，不能以 recv- 开头");
  }
}

const digest = (input: string) => createHash("sha256").update(input).digest("hex");

/** Single private, atomically replaced file per enrollment. Never put grants
 * in project config, session state, relay snapshots or account metadata. */
export function fleetStore(home: string, access: FleetAccess) {
  const dir = join(home, "relay-keys");
  const scope = digest(`fleet/1\0${relayOrigin(access.relayUrl)}\0${access.deviceToken}`);
  const path = join(dir, `fleet-${scope}.key`);
  const invalid = () => new Error("本机 Fleet 授权记录损坏或权限不安全");
  function assertCurrent(grant: FleetGrant, records: FleetGrant[]) {
    if (!records.some(item => isDeepStrictEqual(grant, item))) {
      throw new Error("Fleet 设备配对已撤销或更改，请重新打开 luban");
    }
  }
  function validate(items: FleetGrant[]) {
    if (!Array.isArray(items) || items.length > 64 || Buffer.byteLength(JSON.stringify(items)) > 65536) throw invalid();
    for (const grant of items) {
      if (!grant || typeof grant.alias !== "string" || !["send", "receive"].includes(grant.direction)
        || typeof grant.id !== "string" || !/^recv-[a-f0-9]{16,64}$/u.test(grant.id)
        || typeof grant.sender !== "string" || !/^[a-f0-9]{64}$/u.test(grant.sender)
        || typeof grant.key !== "string" || !/^[\w-]{43}$/u.test(grant.key)
        || Buffer.from(grant.key, "base64url").toString("base64url") !== grant.key) throw invalid();
      checkAlias(grant.alias);
      if (grant.background !== undefined) {
        if (!grant.background || grant.direction !== "receive") throw invalid();
        validateBackground(grant.background);
      }
    }
    if (items.filter(item => item.background).length > 1) throw invalid();
    if (new Set(items.map(item => item.alias.toLowerCase())).size !== items.length || new Set(items.map(item => item.id)).size !== items.length) {
      throw new Error("别名或设备已配对，请先运行 luban fleet list 核对，不会覆盖已有授权");
    }
  }
  async function read(): Promise<FleetGrant[]> {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw invalid();
    });
    if (!info) return [];
    if (!info.isFile() || info.nlink !== 1 || info.size > 65536
      || (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077)))) throw invalid();
    let items: FleetGrant[];
    // JSON syntax errors can include a fragment of secret material.
    try { items = JSON.parse(await readFile(path, "utf8")); } catch { throw invalid(); }
    validate(items);
    return items;
  }
  async function change(update: (grants: FleetGrant[]) => FleetGrant[]) {
    await mkdir(dir, { mode: 0o700, recursive: true });
    await withFileLock(path, async () => {
      const next = update(await read());
      validate(next);
      if (next.length) await writePrivateFile(path, JSON.stringify(next));
      else await unlink(path);
    });
  }
  return {
    read,
    add: (grant: FleetGrant) => change(items => {
      if (grant.background !== undefined) throw invalid();
      return [...items, grant];
    }),
    async background() {
      return (await read()).find((item): item is FleetGrant & { background: FleetBackground } => Boolean(item.background));
    },
    async foreground() {
      const records = await read();
      if (records.some(item => item.background)) throw new Error("后台接收已启用，请先运行 luban fleet stop");
      return records;
    },
    // Compare under the same lock as forget. Reusing a name while the user
    // was reading the warning cannot redirect consent to a new enrollment.
    setBackground: (grant: FleetGrant, policy?: FleetBackground) => change(items => {
      assertCurrent(grant, items);
      if (grant.direction !== "receive") throw invalid();
      if (policy && items.some(item => item.background)) throw new Error("请先运行 luban fleet stop 关闭现有后台接收");
      const selected = items.find(item => item.alias === grant.alias)!;
      if (policy) selected.background = policy;
      else delete selected.background;
      return items;
    }),
    forget: (alias: string) => change(items => {
      const next = items.filter(item => item.alias !== alias);
      if (next.length === items.length) throw new Error("没有此别名，请用 luban fleet list 核对");
      return next;
    }),
    async assertCurrent(grant: FleetGrant, records?: FleetGrant[]) {
      assertCurrent(grant, records ?? await read());
    },
  };
}
