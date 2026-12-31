import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { editPreview } from "../../core/edit-preview";
import { ChatMessage } from "./chat";
import { ChatComposer } from "./chat-composer";
import { chatBrand } from "./chat-ui";
import { chatText, chatTurns } from "./chat-turns";
import type { WorkbenchStore } from "./store";
import type { JobStreamRecord, MeshJob, SessionDetail } from "./types";

const job = { id: "j2", session_id: "s", project_id: "p", instruction: "修改标题", created_at: 50,
  done_at: 55, status: "done", result: "已修改" } as MeshJob;
const preview = editPreview("readme.md", "old-title\n", "new-title\n");
const session = { id: "s", project: "p", updatedAt: new Date(55000).toISOString(), messages: [
  { role: "system", content: "hidden" }, { role: "user", content: "你好" }, { role: "assistant", content: "你好！" },
  { role: "user", content: job.instruction }, { role: "tool", tool_call_id: "edit1", name: "edit_file", content: "edited" },
  { role: "assistant", content: job.result },
], edits: [{ id: "edit1", name: "edit_file", preview }] } as SessionDetail;
const events: JobStreamRecord[] = [
  { seq: 1, at: 51, event: { kind: "thinking", text: "hidden" } },
  { seq: 2, at: 52, event: { kind: "tool-end", callId: "edit1", name: "edit_file", ok: true, preview: "edited", elapsedMs: 10, editPreview: preview } },
  { seq: 3, at: 53, event: { kind: "delta", text: "已" } },
  { seq: 4, at: 54, event: { kind: "delta", text: "修改" } },
];

describe("chat surface", () => {
  it("distinguishes Desktop DSH from a browser or checkout", () => {
    expect(chatBrand().icon).toBe("./icon-192.png");
    expect(chatBrand(true).name).toBe("luban Desktop DSH");
    expect(chatBrand(true).icon).not.toBe(chatBrand(false).icon);
  });

  it.each(["live", "restarted", "trimmed", "saved"])("keeps inline edits and one copy of each answer (%s)", state => {
    const replay = state === "live" ? events : state === "trimmed" ? events.slice(2) : [];
    const turns = chatTurns(session, [job], state === "saved" ? undefined : job, replay);
    expect(turns.map(turn => turn.answer?.text)).toEqual(["你好！", "已修改"]);
    const html = renderToStaticMarkup(<ChatMessage turn={turns[1]} trace={false} notify={() => {}} />);
    expect(html.match(/class="edit-record"/gu)).toHaveLength(1);
    expect(html).toContain('class="ln">1');
    // Syntax highlighting can wrap parts of a line (e.g. `new`) in their own span.
    const visible = html.replace(/<[^>]+>/gu, "");
    for (const text of ["readme.md", "+1", "−1", "old-title", "new-title"]) expect(visible).toContain(text);
    if (state !== "saved") expect(html).toContain("用时 5 秒");
    expect(chatText(turns)).toBe("**我**\n\n你好\n\n**luban**\n\n你好！\n\n---\n\n**我**\n\n修改标题\n\n**luban**\n\n已修改");
  });

  it.each(["CLI 继续", job.instruction])("prefers a newer saved CLI turn, even with full job replay: %s", question => {
    const latest = { ...session, updatedAt: new Date(55001).toISOString(), messages: [...session.messages,
      { role: "user", content: question }] };
    const pending = chatTurns(latest, [job], job, events);
    expect(pending.map(turn => turn.question.text)).toEqual(["你好", job.instruction, question]);
    expect(pending.at(-1)?.answer).toBeUndefined();
    expect(pending.at(-1)?.status).toBeUndefined();
    latest.messages.push({ role: "assistant", content: "CLI 回复" });
    for (const replay of [events, [], events.slice(1)]) {
      const turns = chatTurns(latest, [job], job, replay);
      expect(turns.map(turn => turn.answer?.text)).toEqual(["你好！", job.result, "CLI 回复"]);
      expect(turns[1]?.trace).toContainEqual(expect.objectContaining({ kind: "tool", run: expect.objectContaining({ editPreview: preview }) }));
      expect(turns.at(-1)?.duration).toBeUndefined();
    }
  });

  it("keeps a replayed supplement in its round but never drops a later saved question on a timestamp tie", () => {
    const saved = { ...session, messages: [...session.messages, { role: "user", content: "补充" }] };
    const replay = [...events, { seq: 5, at: 54, event: { kind: "input" as const, text: "补充", id: "extra" } }];
    expect(chatTurns(saved, [job], job, replay).at(-1)).toMatchObject({ status: "done", duration: 5 });
    saved.messages.push({ role: "user", content: "CLI 追问" });
    expect(chatTurns(saved, [job], job, replay).map(turn => turn.question.text))
      .toEqual(["你好", job.instruction, "补充", "CLI 追问"]);
  });

  it("keeps follow-up inputs in order and private reasoning out of both views", () => {
    const turns = chatTurns(undefined, [], { ...job, status: "working", done_at: null }, [events[0],
      { seq: 2, at: 52, event: { kind: "input", text: "换成中文", id: "extra" } }, events[2]]);
    expect(turns.map(turn => turn.question.text)).toEqual([job.instruction, "换成中文"]);
    expect(turns[1]).toMatchObject({ status: "working", answer: { text: "已" } });
    expect(JSON.stringify(turns)).not.toContain("hidden");
    const restored = chatTurns({ ...session, messages: [...session.messages,
      { role: "user", name: "resume-1", content: "internal" }, { role: "user", name: "output-limit", content: "continue" },
      { role: "user", content: "换成中文" }, { role: "assistant", content: "好了" }] }, [job], { ...job, result: "好了" }, []);
    expect(restored.map(turn => turn.question.text)).toEqual(["你好", job.instruction, "换成中文"]);
  });

  it("shows the actual reviewed desktop permission instead of promising a write prompt", () => {
    const store = { connected: true, project: "p", mode: "personal", busy: false, approvals: [], questions: [], queued: [], steers: [],
      node: { models: [], projects: {}, personal_permission: "allow" }, events: [] } as unknown as WorkbenchStore;
    const html = renderToStaticMarkup(<ChatComposer store={store} rounds={0} steps={0} />);
    expect(html).toContain("默认设置 · 普通工具自动放行");
    expect(html).not.toContain("修改前确认");
    const unrestricted = { ...store, node: { ...store.node, desktop_permissions: { allow_all_commands: true } } } as WorkbenchStore;
    expect(renderToStaticMarkup(<ChatComposer store={unrestricted} rounds={0} steps={0} />)).toContain("默认设置 · 允许所有命令");
  });

  it("labels the actual permission boundary, and allows stopping during a run", () => {
    const store = { connected: true, project: "p", mode: "chat", busy: false, approvals: [], questions: [], queued: [], steers: [],
      node: { models: [], projects: {} }, events: [], job: { ...job, status: "working" } } as unknown as WorkbenchStore;
    const html = renderToStaticMarkup(<ChatComposer store={store} rounds={1} steps={1} />);
    expect(html).toContain("聊天模式");
    expect(html).toContain("不访问工作区");
    expect(html).toContain('aria-label="停止生成"');
    expect(html).not.toContain("工作区内修改");
  });
});
