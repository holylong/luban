import { afterEach, expect, it, vi } from "vitest";
import { api, setNodeScope } from "./api";
import { MobileJobReader, mobileRead, pollMobileList } from "./mobile-read";

it("sends one cancellable follow-up to the original relay node, never a replacement task", async () => {
  setNodeScope("pc/1");
  const fetcher = vi.fn().mockResolvedValue(Response.json({ error: "job is already done" }, { status: 409 }));
  vi.stubGlobal("fetch", fetcher);
  const { signal } = new AbortController();
  await expect(api.steer("job", "别忘了测试", "steer", undefined, signal)).rejects.toMatchObject({ status: 409 });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledWith("/api/input?node=pc%2F1", expect.objectContaining({
    method: "POST", signal, body: JSON.stringify({ job_id: "job", text: "别忘了测试", delivery: "steer" }),
  }));
});

afterEach(() => {
  setNodeScope(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("coalesces reconnect and focus gaps; only a matching HTTP replay advances the job cursor", async () => {
  const reader = new MobileJobReader();
  setNodeScope("pc");
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ id: "j", event_next: 3 }))
    .mockRejectedValueOnce(new TypeError("fetch failed"))
    .mockResolvedValueOnce(Response.json({ id: "other", event_next: 99 }))
    .mockResolvedValueOnce(Response.json({ id: "j", event_next: 4 }));
  vi.stubGlobal("fetch", fetcher);
  const first = reader.read("pc", "j");
  expect(reader.read("pc", "j")).toBe(first);
  await first;
  await expect(reader.read("pc", "j")).rejects.toThrow("fetch failed");
  await expect(reader.read("pc", "j")).rejects.toThrow(/任务不匹配/);
  await expect(reader.read("pc", "j")).resolves.toMatchObject({ event_next: 4 });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([0, 3, 3, 3].map(since => `/api/jobs/j?since=${since}&mobile=1&node=pc`));
});

it("abandons a stale job on navigation, including a late reply from the same device", async () => {
  const reader = new MobileJobReader();
  let finish!: (response: Response) => void;
  const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json({ id: "new", event_next: 1 }));
  vi.stubGlobal("fetch", fetcher);
  const stale = reader.read(null, "old");
  await expect(reader.read(null, "new")).resolves.toMatchObject({ id: "new" });
  expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
  finish(Response.json({ id: "old", event_next: 5 }));
  await expect(stale).resolves.toBeUndefined();
});

it("bounds a silent read and distinguishes timeout from navigation", async () => {
  vi.useFakeTimers();
  const silent = (signal: AbortSignal) => new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  const timeout = expect(mobileRead(silent)).rejects.toThrow(/读取超时/);
  await vi.advanceTimersByTimeAsync(30_000);
  await timeout;
  const page = new AbortController();
  const cancelled = expect(mobileRead(silent, page.signal)).rejects.toMatchObject({ name: "AbortError" });
  page.abort();
  await cancelled;
  expect(vi.getTimerCount()).toBe(0);
});

it("retains the last list on failure, resumes on foreground, and stops on navigation", async () => {
  vi.useFakeTimers();
  const page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", new EventTarget());
  const publish = vi.fn(), report = vi.fn();
  const read = vi.fn().mockResolvedValueOnce([1]).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([2]);
  const stop = pollMobileList(4000, read, publish, report);
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(4000);
  expect(publish.mock.calls).toEqual([[[1]]]);
  expect(report).toHaveBeenLastCalledWith("offline");
  page.hidden = true;
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(2);
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).toHaveBeenLastCalledWith([2]);
  stop();
  window.dispatchEvent(new Event("online"));
  expect(read).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});
