import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountError, RelayAccountStore } from "./accounts.js";

let root: string;
let path: string;
let store: RelayAccountStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "luban-accounts-"));
  path = join(root, "relay-accounts.json");
  store = new RelayAccountStore(path);
  await store.initialize();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("relay accounts", () => {
  it("registers, logs in and restores a session from disk", async () => {
    const account = await store.register("Owner@Example.com", "correct horse");
    expect(account.email).toBe("owner@example.com");
    const session = await store.login("owner@example.com", "correct horse");
    expect(session.account.id).toBe(account.id);
    expect(session.token.length).toBeGreaterThan(30);

    const reopened = new RelayAccountStore(path);
    await reopened.initialize();
    expect((await reopened.session(session.token))?.id).toBe(account.id);
    await reopened.logout(session.token);
    expect(await reopened.session(session.token)).toBeUndefined();
  });

  it("rejects duplicate emails, short passwords and wrong credentials", async () => {
    await store.register("a@example.com", "password-1");
    await expect(store.register("A@example.com", "password-2")).rejects.toMatchObject({ status: 409 });
    await expect(store.register("b@example.com", "short")).rejects.toMatchObject({ status: 400 });
    await expect(store.register("not-an-email", "password-1")).rejects.toMatchObject({ status: 400 });
    await expect(store.login("a@example.com", "wrong-password")).rejects.toMatchObject({ status: 401 });
    await expect(store.login("missing@example.com", "password-1")).rejects.toMatchObject({ status: 401 });
  });

  it("stores only hashes and keeps the file private", async () => {
    const account = await store.register("secret@example.com", "password-1");
    const session = await store.login("secret@example.com", "password-1");
    const deviceToken = await store.createDeviceToken(account.id);
    const raw = await readFile(path, "utf8");
    expect(raw).not.toContain("password-1");
    expect(raw).not.toContain(session.token);
    expect(raw).not.toContain(deviceToken);
    expect(raw).toContain("password_hash");
    expect(raw).toContain("token_hash");
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await store.accountForDeviceToken(deviceToken)).toMatchObject({ id: account.id });
    expect(await store.accountForDeviceToken("nope")).toBeUndefined();
  });

  it("keeps an enrollment token per computer instead of rotating the previous one", async () => {
    const account = await store.register("devices@example.com", "password-1");
    const first = await store.createDeviceToken(account.id);
    const second = await store.createDeviceToken(account.id);
    expect((await store.accountForDeviceToken(first))?.id).toBe(account.id);
    expect((await store.accountForDeviceToken(second))?.id).toBe(account.id);

    const reopened = new RelayAccountStore(path);
    await reopened.initialize();
    expect((await reopened.accountForDeviceToken(first))?.id).toBe(account.id);
    expect((await reopened.accountForDeviceToken(second))?.id).toBe(account.id);
  });

  it("keeps an existing single-token account working after the upgrade", async () => {
    const account = await store.register("legacy@example.com", "password-1");
    const token = await store.createDeviceToken(account.id);
    const data = JSON.parse(await readFile(path, "utf8")) as {
      accounts: Array<{ id: string; device_token_hashes?: string[]; device_token_hash?: string }>;
    };
    const stored = data.accounts.find(item => item.id === account.id)!;
    stored.device_token_hash = stored.device_token_hashes!.at(-1);
    delete stored.device_token_hashes;
    await import("node:fs/promises").then(fs => fs.writeFile(path, `${JSON.stringify(data, null, 2)}\n`));

    const reopened = new RelayAccountStore(path);
    await reopened.initialize();
    expect((await reopened.accountForDeviceToken(token))?.id).toBe(account.id);
  });

  it("persists devices for offline visibility and removes them on request", async () => {
    const account = await store.register("devices@example.com", "password-1");
    const token = await store.createDeviceToken(account.id);
    const auth = await store.accountForDeviceToken(token);
    await store.upsertDevice(account.id, { id: "dev-aaaaaaaaaaaaaaaa", credentialId: auth!.credentialId });
    // Simulate an older on-disk record, including an offline computer.
    const legacy = JSON.parse(await readFile(path, "utf8"));
    Object.assign(legacy.devices[0], { name: "laptop", workspace: "/tmp/work", projects: { demo: "/tmp/work/demo" } });
    await writeFile(path, JSON.stringify(legacy));
    const reopened = new RelayAccountStore(path);
    await reopened.initialize();
    expect(await reopened.devices(account.id)).toMatchObject([
      { id: "dev-aaaaaaaaaaaaaaaa" },
    ]);
    expect(await readFile(path, "utf8")).not.toMatch(/laptop|\/tmp\/work|projects/u);
    expect(await reopened.removeDevice(account.id, "dev-aaaaaaaaaaaaaaaa")).toBe(true);
    expect(await reopened.removeDevice(account.id, "dev-aaaaaaaaaaaaaaaa")).toBe(false);
    expect(await reopened.devices(account.id)).toEqual([]);
  });

  it("does not claim to revoke an unlinked old record or guess another computer's token", async () => {
    const { id } = await store.register("old@example.com", "password-1");
    const token = await store.createDeviceToken(id);
    const other = await store.createDeviceToken(id);
    const device = { id: "dev-legacy", name: "offline", workspace: "/tmp/work", projects: {} };
    await store.upsertDevice(id, device);
    await expect(store.removeDevice(id, device.id)).rejects.toMatchObject({ status: 409 });
    expect(await store.devices(id)).toHaveLength(1);
    const auth = await store.accountForDeviceToken(token);
    await store.upsertDevice(id, { ...device, credentialId: auth!.credentialId });
    expect(await store.removeDevice(id, device.id)).toBe(true);
    const reopened = new RelayAccountStore(path);
    await reopened.initialize();
    expect(await reopened.accountForDeviceToken(token)).toBeUndefined();
    expect(await reopened.accountForDeviceToken(other)).toMatchObject({ id });
  });

  it("rejects malformed account files instead of silently starting empty", async () => {
    const badPath = join(root, "bad.json");
    await import("node:fs/promises").then(fs => fs.writeFile(badPath, "{\"version\":9}"));
    const bad = new RelayAccountStore(badPath);
    await expect(bad.initialize()).rejects.toThrow(/unsupported account file format/u);
  });

  it("exposes account errors with HTTP statuses", () => {
    expect(new AccountError(409, "x").status).toBe(409);
  });
});
