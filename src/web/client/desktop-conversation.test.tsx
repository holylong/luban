import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { conversationEntries, historyBeforeRun, latestSessionJob, nextFollowableLocalJob } from "./desktop-conversation";
import { DesktopChanges, collectDesktopEdits } from "./desktop-changes";
import { AgentPanel, DesktopSessionHistory } from "./desktop";
import { Transcript } from "./transcript";
import { Composer } from "./app";
import type { WorkbenchStore } from "./store";
import type { MeshJob, SessionDetail, SessionSummary, TimelineItem } from "./types";

const job = { id: "round2", session_id: "s1", project_id: "p", instruction: "next", title: "next", status: "working", created_at: 100, updated_at: 101 } as MeshJob;
const session = { id: "s1", title: "conversation", updatedAt: new Date(101000).toISOString(), messages: [
  { role: "user", content: "original question" }, { role: "assistant", content: "original answer" },
  { role: "user", content: "next" }, { role: "assistant", content: "new answer" },
], edits: [{ id: "edit1", name: "edit_file", preview: "+++ b/a.ts\n+newCode" }] } as SessionDetail;
const edit: TimelineItem = { kind: "tool", id: "edit1", at: 101, run: { callId: "edit1", name: "edit_file", summary: "a.ts", args: {}, status: "done", seq: 1, editPreview: "+++ b/a.ts\n+newCode" } };

describe("desktop continuous conversations", () => {
  it("groups multiple rounds into one session and excludes other projects", () => {
    const entries = conversationEntries([{ id: "s1", title: "conversation" } as SessionSummary], [job, { ...job, id: "round1", created_at: 99 }, { ...job, id: "other", session_id: "other", project_id: "other" }], "p");
    expect(entries).toHaveLength(1);
    expect(entries[0].job?.id).toBe("round2");
  });
  it("resolves the newest project round before the saved list arrives, without duplicating rows", () => {
    const jobs = [{ ...job, project_id: "other", id: "unrelated", created_at: 500 },
      { ...job, id: "first", created_at: 2 }, job];
    expect(latestSessionJob(jobs, "p", "s1")).toBe(job);
    expect(latestSessionJob(jobs, "p", "saved-only")).toBeUndefined();
    const entries = conversationEntries([{ id: "foreign", project: "other" } as SessionSummary], jobs, "p");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: "s1", job });
  });
  it("follows the newest local phone run only while this window is idle", () => {
    const local = (id: string, status: MeshJob["status"], created: number): MeshJob =>
      ({ ...job, id, source: "pc", target: "pc", status, created_at: created });
    const newer = local("phone-new", "working", 200);
    const older = local("phone-old", "queued", 150);
    const remote = { ...local("remote", "working", 300), source: "other" };
    const otherProject = { ...local("other-project", "working", 400), project_id: "other" };
    expect(nextFollowableLocalJob([remote, otherProject, older, newer], "pc", { ...job, status: "done" }, new Set(), "p")?.id).toBe("phone-new");
    expect(nextFollowableLocalJob([newer], "pc", { ...job, status: "working" }, new Set(), "p")).toBeUndefined();
    expect(nextFollowableLocalJob([newer], "pc", { ...job, status: "done" }, new Set(["phone-new"]), "p")).toBeUndefined();
  });
  it("keeps earlier messages and current execution in one scrollable thread without duplicating current turn", () => {
    const history = historyBeforeRun(session, job);
    expect(history.messages).toHaveLength(2);
    const html = renderToStaticMarkup(<Transcript job={job} events={[{ kind: "user", id: "next", text: "next", at: 100 }, edit]} history={<DesktopSessionHistory session={history} />} onCancel={() => {}} onResume={() => {}} />);
    expect(html).toContain("original answer");
    expect(html).toContain("Agent 正在执行");
    expect(html).not.toContain("修改详情见中间代码区");
    expect(html).toContain("newCode");
  });
  it("does not cut a repeated instruction out of an older transcript snapshot", () => {
    const older = { ...session, updatedAt: new Date(99000).toISOString() };
    expect(historyBeforeRun(older, job)).toBe(older);
  });
  it("shows CLI saves once and navigates to the latest saved question instead of the old replay", () => {
    const finished = { ...job, status: "done" as const, done_at: 101 };
    const latest = { ...session, project: "p", updatedAt: new Date(102000).toISOString(), messages: [...session.messages,
      { role: "user", content: "CLI 续问" }, { role: "assistant", content: "CLI 新回复" }] };
    expect(historyBeforeRun(latest, finished)).toBe(latest);
    const store = { project: "p", mode: "agent", connected: true, busy: false, approvals: [], questions: [], events: [],
      queued: [], activeSessionId: session.id, selectedId: job.id, job: finished, session: latest } as unknown as WorkbenchStore;
    const html = renderToStaticMarkup(<AgentPanel store={store} timeline={[
      { kind: "user", id: "next", text: "next", at: 100 }, { kind: "assistant", id: "answer", text: "old replay", at: 101 },
    ]} />);
    expect(html).not.toContain("old replay");
    expect(html).toContain("第 3 / 3 条");
    expect(html).toContain('data-user-turn="4"');
    for (const text of ["original answer", "new answer", "CLI 续问", "CLI 新回复"]) expect(html.split(text)).toHaveLength(2);
  });
  it("does not replace a running job or slice another project's snapshot", () => {
    const newer = { ...session, messages: [...session.messages, { role: "user", content: "steer" }] };
    expect(historyBeforeRun(newer, job).messages).toEqual(session.messages.slice(0, 2));
    const other = { ...newer, project: "other" };
    expect(historyBeforeRun(other, job)).toBe(other);
  });
  it("shows deduplicated edit details in the code area without touching editor buffers", () => {
    expect(collectDesktopEdits(session, [edit])).toHaveLength(1);
    const html = renderToStaticMarkup(<DesktopChanges timeline={[edit]} />);
    expect(html).toContain("newCode");
    expect(html).toContain("不覆盖编辑器未保存内容");
  });
  it("replaces the previous file in the center while keeping both in Agent", () => {
    const next: TimelineItem = { ...edit, id: "edit2", run: { ...edit.run, callId: "edit2", editPreview: "+++ b/b.ts\n+secondCode" } };
    const center = renderToStaticMarkup(<DesktopChanges timeline={[edit, next]} />);
    expect(center).toContain("secondCode");
    expect(center).not.toContain("newCode");
    const agent = renderToStaticMarkup(<Transcript job={job} events={[edit, next]} onCancel={() => {}} onResume={() => {}} />);
    expect(agent).toContain("newCode");
    expect(agent).toContain("secondCode");
    expect(renderToStaticMarkup(<DesktopChanges timeline={[]} />)).toBe("");
  });
  it("offers a goal button and image picker even in an existing session", () => {
    const store = { connected: true, busy: false, queued: [], mode: "edits", project: "p", events: [],
      activeSessionId: "first", node: { models: [], projects: {} } } as unknown as WorkbenchStore;
    const html = renderToStaticMarkup(<Composer store={store} />);
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain(">目标</button>");
    expect(html).toContain('accept="image/png,image/jpeg,image/webp,image/gif"');
    expect(html).toContain("粘贴图片");
  });
  it("shows model-specific effort choices only once in the shared composer", () => {
    const store = { connected: true, busy: false, queued: [], mode: "edits", project: "p", events: [], node: { model_id: "codex/gpt", models: [{ id: "codex/gpt", name: "GPT", provider: "codex", reasoning_efforts: ["low", "high", "xhigh", "max"], reasoning_effort: "xhigh" }], projects: {} } } as unknown as WorkbenchStore;
    const html = renderToStaticMarkup(<Composer store={store} />);
    expect(html.match(/aria-label="模型"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="推理强度"');
    // The effort picker is the themed dropdown: the trigger names the current
    // effort, the rows only appear once it is pressed.
    expect(html).toContain('ui-select-value">xhigh<');
    expect(html).not.toContain('role="listbox"');
    store.node!.models[0].reasoning_efforts = [];
    expect(renderToStaticMarkup(<Composer store={store} />)).not.toContain('aria-label="推理强度"');
  });
  it("keeps the status under the composer to one clipped line", () => {
    // A freshly streamed thinking event: the live line must not be the stalled
    // variant, or the elapsed time is replaced by the silence hint.
    const now = Math.floor(Date.now() / 1000);
    const store = {
      connected: true, busy: false, queued: [], mode: "edits", project: "p",
      job: { ...job },
      events: [
        { seq: 1, at: now - 5, event: { kind: "model-call", index: 1 } },
        { seq: 2, at: now - 4, event: { kind: "thinking", text: "先读 package.json 的默认值，再看构建脚本在哪里，最后确认测试命令" } },
      ],
      node: { model_id: "codex/gpt", models: [{ id: "codex/gpt", name: "GPT", provider: "codex" }], projects: {} },
    } as unknown as WorkbenchStore;
    const html = renderToStaticMarkup(<Composer store={store} />);
    // Phase, streamed tail and elapsed time are separate slots: wrapping the tail
    // into the same string is what made the input box jump while it streamed.
    expect(html).toContain('class="queue-note live-note"');
    expect(html).toContain('<span class="live-label">推理中</span>');
    expect(html).toMatch(/<span class="live-detail">先读 package\.json 的默认值[\s\S]*<\/span><span class="live-meta">本步 \d+s<\/span>/u);
    expect(html).not.toContain("本轮结束或停止后可继续对话");
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    const rule = /\.queue-note \{[^}]*\}/u.exec(css)?.[0] ?? "";
    expect(rule).toContain("white-space: nowrap");
    expect(rule).toMatch(/height: 16px/u);
    expect(css).toMatch(/\.queue-note \.live-detail \{[^}]*text-overflow: ellipsis/u);
    expect(readFileSync(new URL("./desktop.css", import.meta.url), "utf8"))
      .toContain(".desktop-agent .composer-wrap .queue-note { height: 15px;");
  });
  it("invites a mid-run follow-up into the running round instead of holding it until the end", () => {
    const store = {
      connected: true, busy: false, queued: [], steers: [{ id: "in-1", text: "顺便补上缓存测试" }], mode: "edits", project: "p", events: [],
      job: { ...job }, notify: () => {}, clearQueue: () => {}, leaveSession: () => {},
      node: { model_id: "codex/gpt", models: [{ id: "codex/gpt", name: "GPT", provider: "codex" }], projects: {} },
    } as unknown as WorkbenchStore;
    const html = renderToStaticMarkup(<Composer store={store} />);
    // The composer promises the supplement reaches the run it is typing into.
    expect(html).toContain("发送后作为补充指令交给正在执行的任务");
    expect(html).not.toContain("发送后自动排队");
    expect(html).toContain("补充 1 条");
    expect(html).toContain("顺便补上缓存测试");
    expect(html).toContain("停止任务");
    // A line the run refused to take is still shown as waiting for the next round.
    const held = renderToStaticMarkup(<Composer store={{ ...store, steers: [], queued: ["跑一遍完整测试"] }} />);
    expect(held).toContain("队列 1 条");
    expect(held).toContain("1 条已排队等待本轮结束");
    expect(held).not.toContain("补充 1 条");
  });
});
