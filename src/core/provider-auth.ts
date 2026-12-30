import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { providerAddress } from "./model-consent.js";
import { writePrivateFile } from "./private-file.js";

const writes = new Map<string, Promise<void>>();
interface VaultEntry {
  getPassword(): string | null;
  setPassword(value: string): void;
  deleteCredential(): boolean;
}
// Old unbound plaintext is retained for explicit replacement/removal, never sent.
type StoredKey = string | { endpoint: string; key: string } | { endpoint: string; account: string };
type Store = Record<string, StoredKey>;

function vault(account: string): VaultEntry {
  const { Entry } = createRequire(import.meta.url)("@napi-rs/keyring");
  // A kernel-only keyring can disappear on logout. Require persistent storage.
  return new Entry("luban.provider", account, { linux: { store: "secret-service" } });
}

function validProvider(provider: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(provider)
    && !["__proto__", "constructor", "prototype"].includes(provider);
}

function validKey(key: unknown): key is string {
  return typeof key === "string" && key.trim().length > 0 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(key);
}

function readStore(home: string): Store {
  let source: string;
  try { source = readFileSync(join(home, "provider-auth.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("Unable to read provider credentials.");
  }
  try {
    const parsed: Store = JSON.parse(source);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    for (const [provider, item] of Object.entries(parsed)) {
      if (!validProvider(provider)) throw new Error();
      if (typeof item === "string") { if (!validKey(item)) throw new Error(); continue; }
      if (providerAddress(item.endpoint) !== item.endpoint) throw new Error();
      if ("account" in item ? !/^[a-f0-9-]{36}$/u.test(item.account) || "key" in item : !validKey(item.key)) throw new Error();
    }
    return parsed;
  } catch { throw new Error("Invalid provider credential file."); }
}

export function hasProviderKey(home: string, provider: string): boolean {
  return Object.hasOwn(readStore(home), provider);
}

/** Resolve only bound credentials. No fallback to another endpoint or to a
 * plaintext credential if the system store is locked. */
export function readProviderKeys(home: string, destinations?: ReadonlyMap<string, string>): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const [provider, item] of Object.entries(readStore(home))) {
    if (typeof item === "string") continue;
    if (destinations) {
      const url = destinations.get(provider);
      if (!url || providerAddress(url) !== item.endpoint) continue;
    }
    try {
      const key = "account" in item ? vault(item.account).getPassword() : item.key;
      if (!validKey(key)) throw new Error();
      keys[provider] = key;
    } catch { throw new Error(`无法读取 ${provider} 的系统凭据，请解锁系统凭据库。`); }
  }
  return keys;
}

/** Stage a unique keychain item, publish its reference atomically, then
 * retire the previous item. A failed write must not destroy the old key. */
export async function saveProviderKey(home: string, provider: string, key: string | null, baseUrl?: string): Promise<void> {
  if (!validProvider(provider)) throw new Error("Invalid provider name.");
  if (key !== null && !validKey(key)) throw new Error("Invalid provider API key.");
  const directory = resolve(home);
  const previous = writes.get(directory) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(async () => {
    const keys = readStore(directory);
    const old = keys[provider];
    let staged: VaultEntry | undefined;
    if (key === null) delete keys[provider];
    else {
      const endpoint = providerAddress(baseUrl ?? "");
      if (process.env.LUBAN_CREDENTIAL_STORE === "file") keys[provider] = { endpoint, key };
      else {
        const account = randomUUID();
        try {
          staged = vault(account);
          staged.setPassword(key);
        } catch { throw new Error("无法保存到系统凭据库。请解锁凭据库或改用服务商环境变量；未自动降级为明文。"); }
        keys[provider] = { endpoint, account };
      }
    }
    try { await writePrivateFile(join(directory, "provider-auth.json"), `${JSON.stringify(keys, null, 2)}\n`); }
    catch (error) {
      try { staged?.deleteCredential(); } catch { /* Preserve the write error. */ }
      throw error;
    }
    if (old && typeof old !== "string" && "account" in old) {
      try { vault(old.account).deleteCredential(); }
      catch { throw new Error("凭据引用已更新，但旧的系统凭据未清除，请在系统凭据库中检查 luban.provider。"); }
    }
  });
  writes.set(directory, pending);
  try { await pending; } finally { if (writes.get(directory) === pending) writes.delete(directory); }
}
