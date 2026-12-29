import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_KEY, mobileKeys, readMobileAccess, syncMobileAccount } from "./mobile-auth.js";

afterEach(() => vi.unstubAllGlobals());

describe("phone account boundary", () => {
  const check = () => readMobileAccess(new AbortController().signal);
  it("stops at a login challenge, even if an old token link could list nodes", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ email_verification: false }, { status: 401 }));
    vi.stubGlobal("fetch", fetcher);
    expect(await check()).toEqual({ state: "anonymous", emailVerification: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("only permits direct access when both relay endpoints are absent", async () => {
    const missing = () => new Response(null, { status: 404 });
    const fetcher = vi.fn().mockResolvedValueOnce(missing()).mockResolvedValueOnce(missing())
      .mockResolvedValueOnce(missing()).mockResolvedValueOnce(Response.json({ nodes: [] }))
      .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.json({}))
      .mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", fetcher);
    vi.stubGlobal("document", { documentElement: { hasAttribute: (name: string) => name === "data-luban-direct" } });
    expect(await check()).toEqual({ state: "direct" });
    vi.unstubAllGlobals();
    vi.stubGlobal("fetch", fetcher);
    for (const reason of ["升级", "503", "账号信息", "offline"]) await expect(check()).rejects.toThrow(reason);
  });
  it("two missing endpoints cannot downgrade a relay page to direct mode", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
    await expect(check()).rejects.toThrow("升级");
  });
  it("isolates drafts, submission guards and selection without clearing another account or appearance", () => {
    const keys = [mobileKeys(), mobileKeys("alice"), mobileKeys("bob")].flatMap(Object.values);
    const saved = new Map([...keys, "luban.mobile.theme"].map(key => [key, "saved"]));
    vi.stubGlobal("localStorage", {
      removeItem: (key: string) => saved.delete(key), getItem: (key: string) => saved.get(key),
      setItem: (key: string, value: string) => saved.set(key, value),
    });
    expect(saved.size).toBe(13);
    syncMobileAccount("alice");
    syncMobileAccount("alice");
    expect(saved.get(mobileKeys("alice").PENDING_KEY)).toBe("saved");
    syncMobileAccount("bob");
    expect(saved.get(ACCOUNT_KEY)).toBe("bob");
    expect(new Set(saved.keys())).toEqual(new Set([...Object.values(mobileKeys("bob")), ACCOUNT_KEY, "luban.mobile.theme"]));
    syncMobileAccount();
    expect([...saved.keys()]).toEqual(["luban.mobile.theme"]);
  });
});
