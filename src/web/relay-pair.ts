import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { relayOrigin } from "./relay-access.js";

/** A new enrollment must never inherit the pairing key of a previous owner.
 * Neither the account password nor a relay-issued token is key material. */
export function pairingFile(home: string, relayUrl: string, deviceToken: string) {
  if (!deviceToken.trim()) throw new Error("请先运行 luban login relay 绑定电脑");
  const dir = join(home, "relay-keys");
  const id = createHash("sha256").update(`${relayOrigin(relayUrl)}\0${deviceToken}`).digest("hex");
  return localSecret(dir, `${id}.key`);
}

export function localSecret(dir: string, filename: string) {
  const path = join(dir, filename);
  const read = () => {
    const bytes = readFileSync(path);
    if (bytes.length !== 32) throw new Error(`本机密钥文件无效：${filename}`);
    return bytes;
  };
  const create = (replace = false) => {
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const temp = `${path}.${randomBytes(12).toString("hex")}.tmp`;
    writeFileSync(temp, randomBytes(32), { flag: "wx", mode: 0o600 });
    try {
      if (replace) renameSync(temp, path);
      else linkSync(temp, path); // concurrent terminal + daemon: never replace the winner
    } catch (error) {
      if (replace || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally { rmSync(temp, { force: true }); }
    return read();
  };
  return {
    get() {
      try { return read(); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return create();
      }
    },
    rotate: () => create(true),
  };
}

export async function runPair(args: string[]): Promise<number> {
  const [{ Command }, { loadConfig }, { ensureDeviceIdentity }, { relayLaunchSettings }] = await Promise.all([
    import("commander"), import("../core/config.js"), import("./device-id.js"), import("./relay-launch.js"),
  ]);
  const options = new Command().name("luban pair").description("在本机终端显示手机端到端配对密钥")
    .option("--rotate", "替换密钥，使当前绑定的所有手机重新配对")
    .option("--relay <url>", "显式中继地址，配合 LUBAN_RELAY_DEVICE_TOKEN")
    .parse(args, { from: "user" }).opts<{ rotate?: boolean; relay?: string }>();
  if (!process.stdout.isTTY) throw new Error("配对密钥仅在本机交互终端显示，请勿重定向或在会话中运行");
  const config = loadConfig();
  const relay = relayLaunchSettings(config, { remote: true, relay: options.relay });
  if (!relay?.deviceToken) throw new Error("请先运行 luban login relay 绑定电脑");
  const file = pairingFile(config.home, relay.relayUrl, relay.deviceToken);
  const key = options.rotate ? file.rotate() : file.get();
  process.stdout.write(`电脑：${ensureDeviceIdentity(config.home).id}  中继：${relayOrigin(relay.relayUrl)}\n` +
    `请在手机「设备 → 配对」中输入以下密钥。不要发给中继、聊天助手或他人。\n${key.toString("base64url")}\n`);
  return 0;
}
