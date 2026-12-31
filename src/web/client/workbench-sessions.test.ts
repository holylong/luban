import { describe, expect, it, vi } from "vitest";
import { restoredTaskMode, sameSessions, sessionReader, taskMode } from "./workbench-sessions";
import type { SessionDetail, SessionSummary } from "./types";

const row: SessionSummary = { id: "s", project: "p", title: "first", workspace: "/p", mode: "agent", model: "local/test",
  createdAt: new Date(1000).toISOString(), updatedAt: new Date(2000).toISOString(), messages: 2, edits: 0, running: false };
const detail: SessionDetail = { ...row, edits: [], messages: [
  { role: "system", content: "" }, { role: "user", content: "first" }, { role: "assistant", content: "one" },
] };
const next = { ...row, updatedAt: new Date(3000).toISOString(), messages: 3 };
const question = { ...detail, updatedAt: next.updatedAt, messages: [...detail.messages, { role: "user", content: "CLI continuation" }] };

describe("workbench session refresh", () => {
  it("follows reviewed personal permissions after opening an older job or session", () => {
    for (const saved of ["agent", "personal", "edits", undefined] as const) {
      const restored = restoredTaskMode(saved, "agent");
      expect(taskMode(restored, true)).toBe("personal");
      expect(taskMode(restored, false)).toBe("agent");
    }
    expect(taskMode(restoredTaskMode("agent", "ask"), true)).toBe("read");
    expect(taskMode(restoredTaskMode("read"), true)).toBe("read");
    expect(taskMode(restoredTaskMode("chat"), true)).toBe("chat");
    expect(taskMode("agent", true)).toBe("agent");
    expect(taskMode("edits", true)).toBe("edits");
    expect(taskMode("personal", false)).toBe("agent");
  });

  it("only reads changes to the opened conversation and only initializes its settings once", async () => {
    const read = vi.fn().mockResolvedValueOnce(detail).mockResolvedValueOnce(question);
    const publish = vi.fn();
    const reader = sessionReader("p", "s", read, publish, vi.fn());
    await reader.refresh();
    await reader.refresh([{ ...next, project: "other" }, { ...next, id: "other" }, row]);
    await reader.refresh([]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(detail, true);
    await reader.refresh([next]);
    expect(publish).toHaveBeenLastCalledWith(question, false);
    const answer = { ...question, updatedAt: new Date(4000).toISOString(), messages: [...question.messages, { role: "assistant", content: "two" }] };
    read.mockResolvedValueOnce(answer);
    const final = { ...next, updatedAt: answer.updatedAt, messages: 4 };
    await reader.refresh([final]);
    await reader.refresh([final]);
    await reader.refresh([row]);
    expect(publish).toHaveBeenLastCalledWith(answer, false);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("retries a failed read even if the list is unchanged and never publishes stale or foreign results", async () => {
    const fail = vi.fn(), publish = vi.fn();
    const read = vi.fn().mockRejectedValueOnce(new Error("initial")).mockResolvedValueOnce(detail)
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ...question, project: "elsewhere" })
      .mockResolvedValueOnce({ ...detail, updatedAt: row.createdAt }).mockResolvedValueOnce(question);
    const reader = sessionReader("p", "s", read, publish, fail);
    await reader.refresh();
    expect(fail).toHaveBeenCalledTimes(1);
    await reader.refresh([row]);
    for (let i = 0; i < 3; i++) await reader.refresh([next]);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls).toEqual([[detail, true]]);
    await reader.refresh([next]);
    expect(publish).toHaveBeenLastCalledWith(question, false);
  });

  it("does not duplicate pending requests or publish after switching away and back", async () => {
    let finish!: (value: SessionDetail) => void;
    const read = vi.fn((_id: string, _project: string, _signal: AbortSignal) => new Promise<SessionDetail>(resolve => { finish = resolve; }));
    const publish = vi.fn(), fail = vi.fn();
    const reader = sessionReader("p", "s", read, publish, fail);
    const pending = reader.refresh();
    await reader.refresh([next]);
    expect(read).toHaveBeenCalledTimes(1);
    reader.stop();
    expect(read.mock.calls[0]![2].aborted).toBe(true);
    finish(detail);
    await pending;
    await reader.refresh([row]);
    expect(publish).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("detects picker order, title, progress and live status, including changes at equal timestamps", async () => {
    expect(sameSessions([row], [{ ...row }])).toBe(true);
    expect(sameSessions([row, next], [next, row])).toBe(false);
    for (const change of [{ title: "named" }, { running: true }, { messages: 3 }, { edits: 1 }, { updatedAt: next.updatedAt }]) {
      expect(sameSessions([row], [{ ...row, ...change }])).toBe(false);
    }
    const read = vi.fn().mockResolvedValueOnce(detail).mockResolvedValueOnce({ ...detail, title: "named" })
      .mockResolvedValueOnce({ ...detail, title: "named", live: { running: true, events: [] } });
    const reader = sessionReader("p", "s", read, vi.fn(), vi.fn());
    await reader.refresh();
    await reader.refresh([{ ...row, title: "named" }]);
    await reader.refresh([{ ...row, title: "named", running: true }]);
    await reader.refresh([{ ...row, title: "named", running: true }]);
    expect(read).toHaveBeenCalledTimes(3);
  });
});
