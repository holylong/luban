import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayAccountStore } from "./accounts.js";
import { loadMobileBundle, MOBILE_CSP, writeMobileManifest } from "./relay-bundle.js";
import { RelayDisabledError } from "./relay-guard.js";
import { LubanRelayServer, type RelayServerOptions } from "./relay.js";

const entry = "assets/mobile-abcdefgh.js";
const chunks = [entry, "assets/shared-abcdefgh.js", "assets/mobile-12345678.css"];
const shell = `<!doctype html><title>luban</title><script type="module" src="./${entry}"></script>`;

it("permits the existing pre-paint script, not arbitrary inline scripts", async () => {
  const source = await readFile(new URL("./client/mobile.html", import.meta.url), "utf8");
  const inline = source.replace(/\r\n?/gu, "\n").match(/<script>([\s\S]+?)<\/script>/u)![1]!;
  expect(MOBILE_CSP).toContain(`'sha256-${createHash("sha256").update(inline).digest("base64")}'`);
  expect(MOBILE_CSP).not.toMatch(/unsafe-inline|unsafe-eval/u);
});

describe("relay mobile integrity", () => {
  let root: string, mobileRoot: string, accountsPath: string, lock: string, sha256: string;
  let relay: LubanRelayServer;
  const create = (options: RelayServerOptions = {}) => new LubanRelayServer({ mobileRoot, accountsPath, ...options });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "luban-guard-"));
    mobileRoot = join(root, "web-ui");
    accountsPath = join(root, "state", "accounts.json");
    lock = `${accountsPath}.relay-disabled`;
    await mkdir(join(mobileRoot, "assets"), { recursive: true });
    await writeFile(join(mobileRoot, "mobile.html"), shell);
    for (const name of [...chunks, "sw.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"]) {
      await writeFile(join(mobileRoot, name), `original ${name}`);
    }
    await writeMobileManifest(mobileRoot, chunks);
    sha256 = createHash("sha256").update(await readFile(join(mobileRoot, "mobile-integrity.json"))).digest("hex");
  });

  afterEach(async () => {
    await relay?.stop();
    await rm(root, { recursive: true, force: true });
  });

  it("serves only checked phone bytes, never a file named by the caller or replaced after startup", async () => {
    const extras = ["creator.html", "index.html", "assets/main-12345678.js", "assets/extra-12345678.css", "debug.json"];
    for (const name of extras) await writeFile(join(mobileRoot, name), "not for phones");
    relay = create();
    const url = await relay.start();
    await writeFile(join(mobileRoot, entry), "changed");
    await writeFile(join(mobileRoot, "mobile.html"), "changed");
    for (const route of ["/m/", "/m/index.html?theme=light"]) {
      const page = await fetch(url + route);
      expect(await page.text()).toBe(shell);
      expect(page.headers.get("content-security-policy")).toBe(MOBILE_CSP);
      expect(page.headers.get("permissions-policy")).toContain("camera=()");
      expect(page.headers.get("referrer-policy")).toBe("no-referrer");
      expect(page.headers.get("x-frame-options")).toBe("DENY");
    }
    for (const name of [...chunks, "sw.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"]) {
      const asset = await fetch(`${url}/m/${name}`);
      expect(asset.headers.get("x-content-type-options")).toBe("nosniff");
      expect(asset.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(asset.headers.get("cache-control")).toContain("no-store");
      expect(await asset.text()).toBe(`original ${name}`);
    }
    for (const name of [...extras.filter(x => x !== "index.html"), "mobile.html", "mobile-integrity.json", "assets%2Fmobile-abcdefgh.js"]) {
      expect((await fetch(`${url}/m/${name}`)).status).toBe(404);
    }
    await relay.stop();
    const restart = await relay.start();
    expect(await (await fetch(`${restart}/m/`)).text()).toContain("校验失败");
    expect((await fetch(`${restart}/m/${entry}`)).status).toBe(404);
    expect((await fetch(`${restart}/relay/health`)).ok).toBe(true);
    await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("checks the external pin before listening and requires manual recovery even after a clean replacement", async () => {
    const alert = vi.fn(async () => {});
    const integrity = { sha256, alert };
    await writeFile(join(mobileRoot, entry), "different release");
    await writeMobileManifest(mobileRoot, chunks);
    relay = create({ integrity });
    await expect(relay.start()).rejects.toBeInstanceOf(RelayDisabledError);
    expect(relay.port).toBe(0);
    expect(await readFile(lock, "utf8")).toMatch(/^\S+ mobile-integrity\n$/u);
    if (process.platform !== "win32") expect((await stat(lock)).mode & 0o777).toBe(0o600);
    await writeFile(join(mobileRoot, entry), `original ${entry}`);
    await writeMobileManifest(mobileRoot, [...chunks].reverse());
    expect((await loadMobileBundle(mobileRoot, sha256)).digest).toBe(sha256);
    for (const restart of [create({ integrity }), create()]) {
      await expect(restart.start()).rejects.toBeInstanceOf(RelayDisabledError);
    }
    expect(alert).toHaveBeenCalledTimes(1);
    await rm(lock);
    relay = create({ integrity });
    expect((await fetch(`${await relay.start()}/relay/health`)).ok).toBe(true);
  });

  it("stops the live listener and persists a lock before notifying, even when delivery fails", async () => {
    const log = vi.fn();
    const alert = vi.fn(async () => { throw new Error("private SMTP diagnostic"); });
    relay = create({ integrity: { sha256, intervalMs: 20, alert }, log });
    const url = await relay.start();
    const health = () => fetch(`${url}/relay/health`);
    await writeFile(join(mobileRoot, "unrelated.txt"), "private");
    expect((await fetch(`${url}/m/unrelated.txt`)).status).toBe(404);
    expect((await fetch(`${url}/api/auth/logout`, { method: "POST", headers: { origin: "https://other.test" } })).status).toBe(403);
    expect((await health()).ok).toBe(true);
    expect(alert).not.toHaveBeenCalled();
    await rm(join(mobileRoot, "sw.js"));
    await expect.poll(() => relay.disabled.aborted).toBe(true);
    await expect(health()).rejects.toThrow();
    expect(await readFile(lock, "utf8")).toContain("mobile-integrity");
    expect(alert).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("邮件发送失败"));
    expect(JSON.stringify(log.mock.calls)).not.toContain("private SMTP diagnostic");
  });

  it.skipIf(process.platform === "win32")("rejects links even when target bytes match", async () => {
    const outside = join(root, "external.js");
    await writeFile(outside, `original ${entry}`);
    await rm(join(mobileRoot, entry));
    await symlink(outside, join(mobileRoot, entry));
    await expect(loadMobileBundle(mobileRoot, sha256)).rejects.toThrow();
  });

  it("rejects malformed pins, non-persistent guard configurations and unapproved manifest paths", async () => {
    expect(() => create({ integrity: { sha256: "" } })).toThrow(/64/u);
    expect(() => new LubanRelayServer({ accounts: new RelayAccountStore(), integrity: { sha256 } })).toThrow(/路径/u);
    await expect(writeMobileManifest(mobileRoot, [...chunks, "../outside.js"])).rejects.toThrow(/清单/u);
  });

  it("checks the configured browser origin including scheme while preserving native clients", async () => {
    relay = create({ publicUrl: "https://relay.test/m/" });
    const url = await relay.start();
    const logout = (headers: Record<string, string>) => fetch(`${url}/api/auth/logout`, { method: "POST", headers });
    for (const origin of [url, "http://relay.test", "null", "https://relay.test:8443"]) {
      expect((await logout({ origin })).status).toBe(403);
    }
    expect((await logout({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await logout({ origin: "https://relay.test" })).status).toBe(200);
    expect((await logout({})).status).toBe(200);
  });

  it("does not expose account storage or SMTP errors to callers or logs", async () => {
    const accounts = new RelayAccountStore();
    const log = vi.fn();
    const email = { sendVerificationCode: async () => { throw new Error("private SMTP diagnostic"); } };
    relay = create({ accounts, email, log });
    const url = await relay.start();
    const sent = await fetch(`${url}/api/auth/send-code`, { method: "POST", body: JSON.stringify({ email: "owner@example.test" }) });
    expect(sent.status).toBe(502);
    vi.spyOn(accounts, "session").mockRejectedValueOnce(new Error("private storage error"));
    const internal = await fetch(`${url}/api/auth/me`);
    expect(internal.status).toBe(500);
    expect([await sent.text(), await internal.text(), JSON.stringify(log.mock.calls)].join(" ")).not.toMatch(/private|owner@example/u);
  });
});
