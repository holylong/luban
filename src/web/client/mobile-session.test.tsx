import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { mobileJobTimeline, MobileSessionHistory, sessionTimeline } from "./mobile-session";
import type { MeshJob, SessionDetail } from "./types";

it("shows accepted steers immediately and reconciles replay by input id, not by text", () => {
  const job: MeshJob = {
    id: "job", source: "phone", target: "pc", kind: "task", project_id: "p", workspace: "/w",
    instruction: "开始", title: "开始", status: "working", progress: 1, logs: [], result: "", error: "",
    created_at: 1, updated_at: 1, done_at: null,
  };
  const sent = [{ id: "a", text: "还有测试", at: 2 }, { id: "b", text: "还有测试", at: 3 }];
  expect(mobileJobTimeline(job, [], sent)).toMatchObject([
    { text: "开始" }, { text: "还有测试", steer: true }, { text: "还有测试", steer: true },
  ]);
  const events = [
    { seq: 1, at: 4, event: { kind: "input" as const, id: "a", text: "还有测试" } },
    { seq: 2, at: 5, event: { kind: "delta" as const, text: "正在检查" } },
  ];
  expect(mobileJobTimeline(job, events, sent)).toMatchObject([
    { text: "开始" }, { text: "还有测试", at: 4, steer: true }, { text: "正在检查" }, { text: "还有测试", at: 3 },
  ]);
  expect(mobileJobTimeline(job, events, [])).toEqual(mobileJobTimeline(job, events, sent.slice(0, 1)));
});

function fixture(): SessionDetail {
  return {
    id: "session-a", title: "修复构建", project: "project", workspace: "/workspace", model: "test", mode: "agent",
    createdAt: "2026-11-08T00:00:00Z", updatedAt: "2026-11-08T00:00:00Z",
    messages: [
      { role: "system", content: "private harness" },
      { role: "user", content: "修复项目" },
      { role: "assistant", content: "检查配置", tool_calls: [{ id: "edit", type: "function", function: { name: "edit_file", arguments: '{"path":"a.ts"}' } }] },
      { role: "tool", tool_call_id: "edit", content: "已修改" },
      { role: "assistant", content: "历史答案" },
    ],
    edits: [{ id: "edit", name: "edit_file", preview: "Edited a.ts (+1 -1)\n1 -old\n1 +new" }],
  };
}

describe("mobile session transcript", () => {
  it("explains an empty legacy draft rather than showing a blank transcript", () => {
    const session = fixture();
    session.messages = [{ role: "system", content: "private harness" }];
    const html = renderToStaticMarkup(<MobileSessionHistory session={session} renderTool={() => null} />);
    expect(html).toContain("此会话还没有可显示的交互记录");
    expect(html).not.toContain("private harness");
  });
  it("shows durable conversation, tool results and inline edits, never the system prompt", () => {
    const session = fixture();
    const items = sessionTimeline(session);
    const tool = items.find(item => item.kind === "tool");
    expect(tool).toMatchObject({ run: { callId: "edit", args: { path: "a.ts" }, status: "done", preview: "已修改", editPreview: session.edits![0]!.preview } });
    const html = renderToStaticMarkup(<MobileSessionHistory session={session} renderTool={run => <pre>{run.editPreview}</pre>} />);
    expect(html).toContain("修复项目");
    expect(html).toContain("历史答案");
    expect(html).toContain("Edited a.ts");
    expect(html).not.toContain("private harness");
  });

  it("adds a running TUI replay without duplicating the opening user message", () => {
    const session = fixture();
    session.live = { running: true, events: [
      { seq: 1, at: Date.now() / 1000, event: { kind: "delta", text: "正在测试" } },
      { seq: 2, at: Date.now() / 1000, event: { kind: "tool-start", callId: "test", name: "bash", args: { command: "npm test" }, summary: "npm test" } },
    ] };
    expect(sessionTimeline(session).filter(item => item.kind === "user")).toHaveLength(1);
    expect(sessionTimeline(session)).toContainEqual(expect.objectContaining({ kind: "assistant", text: "正在测试" }));
    expect(sessionTimeline(session)).toContainEqual(expect.objectContaining({ kind: "tool", run: expect.objectContaining({ callId: "test", status: "running" }) }));
    const html = renderToStaticMarkup(<MobileSessionHistory session={session} renderTool={run => <pre>{run.summary}</pre>} />);
    expect(html).toContain("电脑正在执行");
    expect(html).toContain("npm test");
    session.live = { running: false, events: [] };
    session.messages.push({ role: "assistant", content: "测试完成" });
    const finished = renderToStaticMarkup(<MobileSessionHistory session={session} renderTool={() => null} />);
    expect(finished).toContain("测试完成");
    expect(finished).not.toContain("电脑正在执行");
  });
});
