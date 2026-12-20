// Store an encrypted secret separately from creator.json, the agent workspace
// and the settings object that crosses the preload bridge.
const { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");

function voiceKey(directory, storage, env = process.env) {
  const file = join(directory, "doubao.key");
  const available = () => storage.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== "basic_text";
  return {
    configured() { return Boolean(env.LUBAN_DOUBAO_API_KEY?.trim()) || existsSync(file); },
    read() {
      if (env.LUBAN_DOUBAO_API_KEY?.trim()) return env.LUBAN_DOUBAO_API_KEY.trim();
      if (!existsSync(file)) return "";
      if (!available()) throw new Error("系统密钥库不可用，请设置 LUBAN_DOUBAO_API_KEY");
      try { return storage.decryptString(readFileSync(file)); }
      catch { throw new Error("无法解密豆包密钥，请重新配置"); }
    },
    save(value) {
      if (typeof value !== "string" || !/^[\x21-\x7e]{8,256}$/.test(value.trim())) throw new Error("豆包 API Key 格式无效");
      if (!available()) throw new Error("系统密钥库不可用，请设置 LUBAN_DOUBAO_API_KEY");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(file + ".tmp", storage.encryptString(value.trim()), { mode: 0o600 });
      renameSync(file + ".tmp", file);
    },
  };
}

module.exports = { voiceKey };
