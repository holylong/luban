import { describe, expect, it } from "vitest";
import { effectiveTurn, restartGate, turnEntries } from "./desktop-turn-nav";
import type { MeshJob, SessionDetail, TimelineItem } from "./types";

const session = (messages: Array<{ role: string; content: string; name?: string }>): SessionDetail => ({
  id: "20261210120000-abcdef",
  title: "桌面重问",
  project: "luban",
  workspace: "/tmp/luban",
  model: "test/model",
  mode: "edits",
  updatedAt: "2026-12-10T04:00:00.000Z",
  createdAt: "2026-12-10T03:00:00.000Z",
  messages,
});

const job = (status: string, instruction: string): MeshJob => ({
  id: "job-1",
  status,
  instruction,
  source: "luban",
  target: "luban",
  project_id: "luban",
  session_id: "20261210120000-abcdef",
  title: "重问",
  created_at: 1,
}) as MeshJob;

const userTurn = (id: string, text: string): TimelineItem => ({ id, kind: "user", text, at: 1, mode: "edits" }) as TimelineItem;

/** Sixteen rounds is the shape that made the bug obvious: pick #13, no restart. */
const sixteen = session(Array.from({ length: 32 }, (_, index) => (index % 2 === 0
  ? { role: "user", content: `问题 ${index / 2 + 1}` }
  : { role: "assistant", content: `回答 ${(index + 1) / 2}` })));

describe("desktop conversation turn navigation", () => {
  it("lists exactly the questions of a saved conversation", () => {
    const turns = turnEntries(session([
      { role: "system", content: "harness" },
      { role: "user", content: "第一问" },
      { role: "assistant", content: "答" },
      { role: "user", content: "收尾", name: "output-limit" },
      { role: "user", content: "第二问" },
    ]), undefined, []);
    expect(turns.map(turn => turn.text)).toEqual(["第一问", "第二问"]);
    expect(turns.map(turn => turn.index)).toEqual([1, 4]);
  });

  it("gives the running round the position it will occupy once it is saved", () => {
    const sliced = turnEntries(session([{ role: "user", content: "第一问" }, { role: "assistant", content: "答" }]),
      job("working", "第一问"), [userTurn("e1", "第一问")], true);
    // Sliced history ends where the running round starts, so the live question
    // restarts at that length (two saved messages here: question + answer).
    expect(sliced.at(-1)).toMatchObject({ index: 2, live: true });
    // Not sliced: the round is already in the file, so a live row has no position
    // of its own and must not claim one.
    const whole = turnEntries(session([{ role: "user", content: "第一问" }]),
      job("working", "别的指令"), [userTurn("e2", "第一问")], false);
    expect(whole.at(-1)).toMatchObject({ index: -1, live: true });
  });

  it("targets the newest restartable question when nothing is picked", () => {
    const turns = turnEntries(sixteen, undefined, []);
    expect(effectiveTurn(turns, undefined)).toMatchObject({ position: 15, turn: { text: "问题 16" } });
    expect(effectiveTurn(turns, "2")).toMatchObject({ position: 1, turn: { text: "问题 2" } });
    expect(effectiveTurn(turns, "gone").position).toBe(15);
    expect(effectiveTurn([], undefined)).toEqual({ position: -1 });
  });

  it("skips a live round that has no restart point yet", () => {
    const turns = turnEntries(session([{ role: "user", content: "第一问" }]),
      job("working", "旧指令"), [userTurn("e9", "旧指令")], false);
    expect(effectiveTurn(turns, undefined)).toMatchObject({ position: 0, turn: { text: "第一问" } });
  });

  it("names every reason a restart is blocked instead of going silent", () => {
    const turn = { key: "0", index: 0, text: "第一问" };
    const ready = { connected: true, busy: false, queued: 0, session: session([]), turn };
    expect(restartGate(ready)).toEqual({ ok: true });
    expect(restartGate({ ...ready, connected: false })).toMatchObject({ ok: false, reason: expect.stringContaining("未连接") });
    expect(restartGate({ ...ready, session: undefined })).toMatchObject({ ok: false, reason: expect.stringContaining("先打开") });
    expect(restartGate({ ...ready, session: { live: { running: true } } }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("终端") });
    expect(restartGate({ ...ready, job: { status: "working" } })).toMatchObject({ ok: false, reason: expect.stringContaining("执行") });
    expect(restartGate({ ...ready, queued: 2 })).toMatchObject({ ok: false, reason: expect.stringContaining("2 条排队") });
    expect(restartGate({ ...ready, busy: true })).toMatchObject({ ok: false, reason: expect.stringContaining("提交") });
    expect(restartGate({ ...ready, turn: undefined })).toMatchObject({ ok: false });
    expect(restartGate({ ...ready, turn: { ...turn, index: -1 } })).toMatchObject({ ok: false, reason: expect.stringContaining("还没写进会话") });
  });

  it("keeps the queue ahead of the in-flight submit so the reason is actionable", () => {
    const gate = restartGate({ connected: true, busy: true, queued: 1, session: session([]), turn: { key: "0", index: 0, text: "问" } });
    expect(gate).toMatchObject({ ok: false, reason: expect.stringContaining("排队") });
  });
});
