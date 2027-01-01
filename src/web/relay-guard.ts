import { constants } from "node:fs";
import { access, lstat, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { loadMobileBundle, mobilePin } from "./relay-bundle.js";

export interface RelayIntegrity {
  /** Out-of-band SHA-256 of the trusted build's mobile-integrity.json. */
  sha256: string;
  alert?: () => Promise<void>;
  intervalMs?: number;
}

export const RELAY_DISABLED_EXIT = 78;
export class RelayDisabledError extends Error {
  constructor() {
    super("中继已停用，请核验发布包及账号库旁的 .relay-disabled 停用锁（见 docs/relay.md）");
  }
}

/** Only local integrity checks can trip the guard. No HTTP or auth failures
 * participate: an untrusted client must not be able to shut down the relay. */
export class RelayGuard {
  private readonly lock?: string;
  private readonly pin?: string;
  private readonly tripped = new AbortController();
  readonly disabled = this.tripped.signal;
  private timer?: NodeJS.Timeout;
  private stopping = false;

  constructor(private readonly root: string, accountsPath: string | undefined,
    private readonly integrity: RelayIntegrity | undefined, private readonly log: (line: string) => void) {
    if (accountsPath) this.lock = `${accountsPath}.relay-disabled`;
    if (integrity) {
      if (!this.lock) throw new Error("中继完整性保护需要持久化账号库路径");
      this.pin = mobilePin(integrity.sha256);
    }
  }

  async load(): Promise<ReadonlyMap<string, Buffer> | undefined> {
    if (this.stopping) throw new RelayDisabledError();
    // Always honour a lock, even if a subsequent restart lost its environment.
    if (this.lock) {
      const lock = await lstat(this.lock).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (lock) throw new RelayDisabledError();
      if (this.pin) {
        await mkdir(dirname(this.lock), { recursive: true, mode: 0o700 });
        await access(dirname(this.lock), constants.W_OK);
      }
    }
    try {
      return (await loadMobileBundle(this.root, this.pin)).files;
    } catch {
      if (this.pin) {
        await this.disable();
        throw new RelayDisabledError();
      }
      this.log("手机资源未构建或校验失败，仅提供内置提示页");
      return undefined;
    }
  }

  watch(stop: () => Promise<void>): void {
    if (!this.pin) return;
    // Re-arm after each read. A check from a stopped instance cannot lock a
    // replacement instance, even if the operator is swapping builds on disk.
    const timer = this.timer = setTimeout(async () => {
      try {
        await loadMobileBundle(this.root, this.pin);
      } catch {
        if (this.timer === timer) await this.disable(stop);
        return;
      }
      if (this.timer === timer) this.watch(stop);
    }, this.integrity?.intervalMs ?? 30_000);
    timer.unref();
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async disable(stop?: () => Promise<void>): Promise<void> {
    this.stopping = true;
    const closing = stop?.(); // Stop accepting connections before disk or SMTP I/O.
    this.log("安全告警：手机网页完整性校验失败，停用中继");
    let notify = true;
    try {
      await writeFile(this.lock!, `${new Date().toISOString()} mobile-integrity\n`, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") notify = false;
      else this.log("停用锁写入失败，请立即停用服务的自动重启并检查账号库目录");
    }
    await closing;
    if (notify && this.integrity?.alert) {
      try { await this.integrity.alert(); }
      catch { this.log("安全告警邮件发送失败，中继保持停用"); }
    }
    this.tripped.abort();
  }
}
