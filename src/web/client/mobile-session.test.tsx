import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { mobileJobTimeline, MobileConversation, MobileOperations, phoneActivity, phoneConversation, sessionTimeline } from "./mobile-session";
import { joinHistory, phonePage } from "./mobile-history";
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
  it("separates authors from selectable prompts, streamed replies, results and task notices", () => {
    const html = renderToStaticMarkup(<MobileConversation messages={[
      { kind: "user", id: "u", at: 1, text: "**原文**\n第二行" },
      { kind: "user", id: "s", at: 2, text: "保留空行", steer: true },
      { kind: "assistant", id: "a", at: 3, text: "流式回答", streaming: true },
      { kind: "result", id: "r", at: 4, text: "最终结果", status: "done" },
      { kind: "result", id: "e", at: 5, text: "已停止", status: "cancelled" },
    ]} />);
    expect(html).toContain('class="m-author">我</div><div class="m-question" dir="auto">**原文**\n第二行</div>');
    expect(html).toContain('class="m-author">我 · 补充</div><div class="m-question" dir="auto">保留空行</div>');
    expect(html.match(/鲁班/g)).toHaveLength(2);
    expect(html).toMatch(/鲁班<\/div><div class="m-body">.*流式回答.*鲁班<\/div><div class="m-body">.*最终结果/);
    expect(html).toContain('role="status">已停止</div>');
  });

  it("explains an empty legacy draft rather than showing a blank transcript", () => {
    const session = fixture();
    session.messages = [{ role: "system", content: "private harness" }];
    const { messages } = phoneConversation(sessionTimeline(session));
    const html = renderToStaticMarkup(<MobileConversation messages={messages} empty />);
    expect(html).toContain("还没有对话消息");
    expect(html).not.toContain("private harness");
  });
  it("keeps the dialogue apart from tool results and inline edits, never rendering the system prompt", () => {
    const session = fixture();
    const items = sessionTimeline(session);
    const tool = items.find(item => item.kind === "tool");
    expect(tool).toMatchObject({ run: { callId: "edit", args: { path: "a.ts" }, status: "done", preview: "已修改", editPreview: session.edits![0]!.preview } });
    const { messages, operations } = phoneConversation(items);
    const html = renderToStaticMarkup(<MobileConversation messages={messages} />);
    expect(html).toMatch(/我<\/div>.*修复项目.*鲁班<\/div>.*历史答案/);
    expect(html).not.toMatch(/检查配置|Edited a.ts|已修改|private harness/);
    const log = renderToStaticMarkup(<MobileOperations operations={operations} onClose={() => {}} renderTool={run => <pre>{run.editPreview}</pre>} />);
    expect(log).toContain("检查配置");
    expect(log).toContain("Edited a.ts (+1 -1)\n1 -old\n1 +new");
    expect(log).not.toMatch(/历史答案|private harness/);
  });

  it("adds a running TUI replay without duplicating the opening user message", () => {
    const session = fixture();
    session.live = { running: true, events: [
      { seq: 1, at: Date.now() / 1000, event: { kind: "delta", text: "正在测试" } },
      { seq: 2, at: Date.now() / 1000, event: { kind: "tool-start", callId: "test", name: "bash", args: { command: "npm test" }, summary: "npm test" } },
    ] };
    expect(sessionTimeline(session).filter(item => item.kind === "user")).toHaveLength(1);
    const { messages, operations } = phoneConversation(sessionTimeline(session));
    const html = renderToStaticMarkup(<MobileConversation messages={messages} />);
    expect(html).toContain("历史答案");
    expect(html).not.toMatch(/正在测试|npm test/);
    expect(operations.slice(-2)).toMatchObject([{ kind: "status", text: "正在测试" },
      { kind: "tool", run: { callId: "test", summary: "npm test", status: "running" } }]);
    expect(phoneActivity(undefined, session, [], []).label).toBe("正在工作");
    session.live = { running: false, events: [] };
    session.messages.push({ role: "assistant", content: "测试完成" });
    const finished = renderToStaticMarkup(<MobileConversation messages={phoneConversation(sessionTimeline(session)).messages} />);
    expect(finished).toContain("测试完成");
    expect(phoneActivity(undefined, session, [], []).label).toBe("");
  });

  it("keeps the question once across multiple tool-only pages and a tail refresh", () => {
    const session = fixture();
    const [system, prompt, call, result, answer] = session.messages;
    session.messages = [system, prompt];
    for (let i = 0; i < 34; i++) {
      session.messages.push({ ...call, tool_calls: [{ ...call.tool_calls![0], id: `edit${i}` }] },
        { ...result, tool_call_id: `edit${i}` });
    }
    session.messages.push(answer);
    const tail = phonePage(session);
    expect(tail.page.prompt).toEqual({ index: 0, text: "修复项目" });
    const middle = joinHistory(phonePage(session, tail.page.start), tail);
    const all = joinHistory(phonePage(session, middle.page.start), middle);
    expect(all.page.start).toBe(0);
    for (const page of [tail, middle, all, joinHistory(all, tail)]) {
      expect(phoneConversation(sessionTimeline(page)).messages).toMatchObject([
        { kind: "user", id: "session-a-0", text: "修复项目" }, { kind: "assistant", text: "历史答案" },
      ]);
    }
  });

  it("only raises prompts owned by the open task or terminal even before the first event", () => {
    const session = { ...fixture(), live: { running: true, events: [] } };
    const prompts = [{ job_id: session.id }];
    expect(phoneActivity(undefined, session, [], prompts).label).toBe("等待回答");
    const job = { id: "j", status: "working" } as const;
    expect(phoneActivity(job, undefined, prompts, []).label).toBe("正在工作");
    expect(phoneActivity(job, undefined, [{ job_id: "j" }], []).label).toBe("等待授权");
    expect(phoneActivity(undefined, { ...session, live: { ...session.live, jobId: "j" } }, [], [{ job_id: "j" }]).label).toBe("等待回答");
  });

  it("keeps streamed text and genuine errors, but not repeated progress or a duplicate failure", () => {
    const session = fixture();
    session.live = { running: true, events: [
      { seq: 1, at: 1, event: { kind: "thinking", text: "思考片段" } },
      { seq: 2, at: 2, event: { kind: "status", text: "进度片段", progress: true } },
      { seq: 3, at: 3, event: { kind: "delta", text: "**结果** `src/test.ts` ![封面](https://example.test/x.png) [文档](https://example.test/docs)" } },
      { seq: 4, at: 4, event: { kind: "error", text: "操作失败" } },
    ] };
    const { messages, operations } = phoneConversation([...sessionTimeline(session),
      { kind: "result", id: "r", text: "操作失败", at: 5, status: "failed" }]);
    const html = renderToStaticMarkup(<MobileConversation messages={messages} />);
    expect(operations.at(-1)).toMatchObject({ kind: "thinking", text: "思考片段" });
    expect(html).not.toMatch(/思考片段|进度片段|data-file-path|<img/);
    expect(html).toContain('<h3 class="md-lead">结果</h3>');
    expect(html).toContain('href="https://example.test/docs"');
    expect(html.match(/操作失败/g)).toHaveLength(1);
  });
});
