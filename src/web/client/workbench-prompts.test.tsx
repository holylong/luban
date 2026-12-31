import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationList, DesktopQuestions, DesktopStatusBar } from "./desktop";
import { conversationRows, filterConversations } from "./desktop-conversation";
import type { WorkbenchStore } from "./store";
import type { ApprovalView, MeshJob, QuestionView, SessionSummary } from "./types";
import { pollPrompts, workbenchPrompts } from "./workbench-prompts";

const jobs = [
  { id: "a", session_id: "sa", project_id: "p", title: "第一轮", created_at: 1 },
  { id: "newer", session_id: "sa", project_id: "p", title: "下一轮", created_at: 2 },
  { id: "b", project_id: "p", title: "还没有会话 ID" },
  { id: "other", project_id: "other", title: "另一个项目" },
] as MeshJob[];
const sessions = [{ id: "sa", title: "安装包", project: "p" }] as SessionSummary[];
const question: QuestionView = { id: "q1", job_id: "a", question: "选哪个格式？", options: [{ label: "ZIP" }], created_at: 2 };
const approval: ApprovalView = { id: "p1", job_id: "b", tool: "bash", description: "shell", risk: "shell", args: { command: "private" }, created_at: 1 };

describe("workbench pending interactions", () => {
  it("opens an isolated phone job by session without fetching a missing run or cancelling a different round", () => {
    const phone = { ...question, job_id: "phone", session_id: "sa", project_id: "p" };
    const other = { ...phone, id: "q2", job_id: "foreign", project_id: "other" };
    const terminal = { ...phone, id: "q3", job_id: "sa" };
    const background = workbenchPrompts([], [], "p", undefined, [phone, other, terminal], [{ ...approval, job_id: "phone" }]);
    expect(background.questions).toEqual([]);
    expect(background.pending).toMatchObject([{ jobId: "phone", sessionOnly: true, conversationId: "sa", approvals: 0 }]);
    expect(conversationRows([], [], "p", background.pending)).toMatchObject([{ id: "sa", active: true, waiting: { jobId: "phone" } }]);
    const state = workbenchPrompts(jobs, sessions, "p", "newer", [phone, other], [], "sa");
    expect(state.questions).toEqual([phone]);
    const store = { ...state, selectedId: "newer", activeSessionId: "sa" } as WorkbenchStore;
    const html = renderToStaticMarkup(<><DesktopQuestions store={store} /><DesktopStatusBar store={store} /></>);
    expect(html).toContain(phone.question);
    expect(html).not.toMatch(/取消当前任务|desktop-pending/);
    expect(workbenchPrompts(jobs, sessions, "p", undefined, [phone], [], "sa").questions).toEqual([phone]);
    expect(workbenchPrompts(jobs, sessions, "p", undefined, [phone], [], "unrelated").questions).toEqual([]);
  });

  it("offers an in-place answer only for a server-verified alias, not a foreign session or its approvals", () => {
    const alias = { ...question, job_id: "other", project_id: "other", workspace_project: "p", session_id: "sa" };
    const state = workbenchPrompts(jobs, sessions, "p", "newer", [alias,
      { ...alias, id: "foreign", job_id: "unknown", workspace_project: undefined },
      { ...alias, id: "terminal", job_id: "sa" }], [{ ...approval, job_id: "other" }], "sa");
    expect(state.questions).toEqual([]);
    expect(state.approvals).toEqual([]);
    expect(state.pending).toMatchObject([{ jobId: "other", promptOnly: [alias], approvals: 0 }]);
    const waiting = state.pending[0]!;
    const rows = conversationRows(sessions, jobs, "p", state.pending);
    expect(filterConversations(rows, "待处理", "")).toMatchObject([{ sessionId: "", active: true, waiting }]);
    expect(rows.find(row => row.id === "sa")?.waiting).toBeUndefined();
    const store = { ...state, selectedId: "newer", activeSessionId: "sa", project: "p", jobs, sessions } as WorkbenchStore;
    const preview = renderToStaticMarkup(<><DesktopStatusBar store={store} /><ConversationList store={store} /></>);
    expect(preview).toContain(`回答提问：${waiting.title}`);
    expect(preview).not.toContain(alias.question);
    const promptDialog = { title: waiting.title, questions: waiting.promptOnly!, close: vi.fn() };
    const dialog = renderToStaticMarkup(<DesktopStatusBar store={{ ...store, promptDialog }} />);
    expect(dialog).toContain(alias.question);
    expect(dialog).toContain("ZIP");
    expect(dialog).toContain("自定义回答");
    expect(dialog).toContain("稍后回答");
    expect(dialog).not.toMatch(/取消当前任务|待审批|private/);
    expect(workbenchPrompts([], [], "p", undefined, [alias], []).pending).toEqual(state.pending);
  });

  it("filters within the project and opens the earliest waiting round even if a later round is shown", () => {
    const { pending } = workbenchPrompts(jobs, sessions, "p", undefined,
      [question, { ...question, job_id: "newer", id: "q2", created_at: 4 }], []);
    const rows = conversationRows(sessions, jobs.map(job => ({ ...job,
      status: job.id === "b" ? "queued" : "done", instruction: `build ${job.id}`,
      updated_at: job.id === "b" ? 10 : 1,
    })), "p", pending);
    expect(rows.map(item => item.id)).toEqual(["b", "sa"]);
    expect(filterConversations(rows, "进行中", "").map(item => item.id)).toEqual(["b"]);
    expect(filterConversations(rows, "全部会话", " 安装 ")).toEqual([rows[1]]);
    expect(filterConversations(rows, "待处理", "BUILD newer")[0]).toMatchObject({
      job: { id: "newer" }, waiting: { jobId: "a" },
    });
    expect(filterConversations(rows, "进行中", "安装")).toEqual([]);
  });

  it("shows only project notices on a saved-only conversation and counts multiple requests once per run", () => {
    const state = workbenchPrompts(jobs, sessions, "p", undefined, [question,
      { ...question, id: "q2", created_at: 3 }, { ...question, id: "q3", job_id: "unknown" },
      { ...question, id: "q4", job_id: "other" }], [approval, { ...approval, id: "p2", job_id: "a", created_at: 4 }]);
    expect(state.questions).toEqual([]);
    expect(state.approvals).toEqual([]);
    expect(state.pending).toEqual([
      { jobId: "b", conversationId: "b", title: "还没有会话 ID", questions: 0, approvals: 1, createdAt: 1 },
      { jobId: "a", conversationId: "sa", title: "安装包", questions: 2, approvals: 1, createdAt: 2 },
    ]);
    const store = { ...state, jobs, sessions, project: "p" } as WorkbenchStore;
    const html = renderToStaticMarkup(<><DesktopQuestions store={store} /><DesktopStatusBar store={store} /><ConversationList store={store} /></>);
    expect(html).toContain("前往待审批的会话：还没有会话 ID");
    expect(html).toContain('class="desktop-waiting">待选择 2 · 待审批');
    expect(html).not.toMatch(/<dialog|选哪个格式|private|另一个项目/);
  });

  it("switches controls by job rather than conversation and excludes the foreground from the shortcut", () => {
    const state = (id: string) => workbenchPrompts(jobs, sessions, "p", id, [question], [approval]);
    expect(state("newer").questions).toEqual([]);
    expect(state("b")).toMatchObject({ questions: [], approvals: [approval] });
    const active = state("a");
    expect(active).toMatchObject({ questions: [question], approvals: [] });
    const store = { ...active, selectedId: "a" } as WorkbenchStore;
    expect(renderToStaticMarkup(<DesktopStatusBar store={store} />)).not.toContain("安装包");
    expect(renderToStaticMarkup(<DesktopQuestions store={store} />)).toContain(question.question);
    const resolved = workbenchPrompts(jobs, sessions, "p", "a", [question], []);
    expect(renderToStaticMarkup(<DesktopStatusBar store={{ ...store, ...resolved }} />)).not.toContain("desktop-pending");
  });
});

describe("prompt polling", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("publishes routing information that arrives after the prompt id", async () => {
    vi.useFakeTimers();
    const publish = vi.fn();
    const routed = { ...question, session_id: "sa", project_id: "other", workspace_project: "p" };
    const read = vi.fn().mockResolvedValueOnce([question]).mockResolvedValue([routed]);
    const reader = pollPrompts(read, publish);
    await vi.advanceTimersByTimeAsync(3000);
    expect(publish.mock.calls).toEqual([[[question]], [[routed]]]);
    reader.stop();
  });

  it("keeps the last good snapshot, skips idle renders, then clears requests answered elsewhere", async () => {
    vi.useFakeTimers();
    const publish = vi.fn();
    const read = vi.fn().mockResolvedValueOnce([question]).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([{ ...question }]).mockResolvedValueOnce([]);
    const reader = pollPrompts(read, publish);
    await vi.advanceTimersByTimeAsync(3000);
    expect(read).toHaveBeenCalledWith(undefined, expect.any(AbortSignal));
    expect(publish.mock.calls).toEqual([[[question]]]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(publish).toHaveBeenLastCalledWith([]);
    reader.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never overlaps reads or brings back an answered prompt from a late response", async () => {
    vi.useFakeTimers();
    const publish = vi.fn();
    let finish!: (rows: QuestionView[]) => void;
    const read = vi.fn().mockResolvedValueOnce([question]).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const reader = pollPrompts(read, publish);
    await vi.advanceTimersByTimeAsync(4500);
    expect(read).toHaveBeenCalledTimes(2);
    reader.remove(question.id);
    expect(read.mock.calls[1]![1].aborted).toBe(true);
    finish([question]);
    await vi.advanceTimersByTimeAsync(0);
    expect(publish.mock.calls).toEqual([[[question]], [[]]]);
    reader.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
