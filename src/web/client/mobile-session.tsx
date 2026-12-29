import React from "react";
import type { JobStreamRecord, MeshJob, SessionDetail, TimelineItem, ToolRun } from "./types";
import { deriveTimeline, withOutcome } from "./timeline";
import { Markdown } from "./markdown";

export interface SentSteer { id: string; text: string; at: number }

/** A streamed preamble becomes step narration only when its tool starts.
 * Don't apply this to saved answers from earlier turns. */
function replay(job: Parameters<typeof deriveTimeline>[0], events: JobStreamRecord[]): TimelineItem[] {
  const items = deriveTimeline(job, events);
  return items.map((item, index) => item.kind === "assistant" && items[index + 1]?.kind === "tool"
    ? { ...item, kind: "status" } : item);
}

/** Show accepted lines immediately, then let the replay put them at the step
 * that consumed them. Either SSE or the POST response can arrive first. */
export function mobileJobTimeline(job: MeshJob, events: JobStreamRecord[], sent: SentSteer[]): TimelineItem[] {
  const items = replay(job, events);
  if (sent.length) {
    const seen = new Set(items.filter(item => item.kind === "user").map(item => item.id));
    for (const input of sent) {
      const id = `input-${input.id}`;
      if (!seen.has(id)) items.push({ kind: "user", id, text: input.text, at: input.at, steer: true });
    }
  }
  return withOutcome(items, job);
}

/** Durable transcript first, followed by the current TUI turn's event replay. */
export function sessionTimeline(session: SessionDetail): TimelineItem[] {
  const at = Date.parse(session.updatedAt) / 1000;
  const items: TimelineItem[] = [];
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const { start = 0, prompt } = session.page ?? {};
  // A long tool run can put the current user turn outside the loaded page.
  if (prompt && prompt.index >= 0 && prompt.index < start && prompt.text) {
    items.push({ kind: "user", id: `${session.id}-${prompt.index}`, text: prompt.text, at });
  }
  const results = new Map(messages.filter(message => message.role === "tool").map(message => [message.tool_call_id, message]));
  const edits = new Map(session.edits?.map(edit => [edit.id, edit.preview]));
  messages.forEach((message, index) => {
    const id = `${session.id}-${start + index}`;
    if (message.role === "user" && message.content) items.push({ kind: "user", id, text: message.content, at });
    if (message.role === "assistant") {
      if (message.content) items.push({ kind: message.tool_calls?.length ? "status" : "assistant", id, text: message.content, at });
      for (const call of message.tool_calls ?? []) {
        const result = results.get(call.id);
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(call.function.arguments) ?? {}; } catch { /* Legacy malformed arguments still have a readable tool name. */ }
        items.push({ kind: "tool", id: `tool-${call.id}`, at, run: {
          callId: call.id, name: call.function.name, args, summary: String(args.path || args.command || call.function.name),
          status: result ? "done" : session.live?.running ? "running" : "failed",
          preview: result?.content,
          editPreview: result?.editPreview ?? edits.get(call.id),
          seq: index,
        } });
      }
    }
  });
  if (session.live?.running) {
    const live = replay({ id: session.id, instruction: "", created_at: at }, session.live.events ?? []).slice(1);
    items.push(...live.map(item => ({ ...item, id: `live-${item.id}` })));
  }
  return items;
}

type Operation = Extract<TimelineItem, { kind: "tool" | "thinking" | "status" }>;
type Message = Exclude<TimelineItem, Operation>;

/** Two surfaces for one transcript. No process rows or tool cards in the chat. */
export function phoneConversation(items: TimelineItem[]) {
  const messages: Message[] = [];
  const operations: Operation[] = [];
  for (const item of items) {
    if (item.kind === "tool" || item.kind === "thinking" || item.kind === "status") operations.push(item);
    else {
      const last = messages.at(-1);
      if (item.kind === "result" && last?.kind === "error" && last.text === item.text) messages.pop();
      messages.push(item);
    }
  }
  return { messages, operations };
}

/** A terminal publishes prompts under its session id, a job under its job id.
 * A live run need not have produced any events yet. */
export function phoneActivity(job: Pick<MeshJob, "id" | "status"> | undefined, session: SessionDetail | undefined,
  approvals: { job_id: string }[], questions: { job_id: string }[]) {
  const live = session?.live?.running ? session.live : undefined;
  const owner = job?.id ?? live?.jobId ?? session?.id;
  const attention = approvals.some(item => item.job_id === owner) ? "等待授权"
    : questions.some(item => item.job_id === owner) ? "等待回答" : "";
  const label = attention || (job?.status === "queued" ? "排队中" : job?.status === "pending" ? "等待中"
    : job?.status === "working" || live ? "正在工作" : "");
  return { label, attention };
}

export function MobileConversation({ messages, empty }: { messages: Message[]; empty?: boolean }): React.ReactElement {
  return <section aria-label="会话消息">
    {empty && !messages.length && <p className="m-note">还没有对话消息</p>}
    {messages.map(item => {
      if (item.kind === "user") return <article className="m-turn m-turn-user" key={item.id}>
        <div className="m-author">{item.steer ? "我 · 补充" : "我"}</div>
        <div className="m-question" dir="auto">{item.text}</div>
      </article>;
      const failed = item.kind === "error" || (item.kind === "result" && (item.status === "failed" || item.status === "cancelled"));
      if (failed) return <div className="m-turn m-notice" key={item.id} role="status">{item.text}</div>;
      return <article className="m-turn m-turn-assistant" key={item.id}>
        <div className="m-author">
          {/* Same mark as the native app, without a network request per reply. */}
          <svg width="22" height="22" viewBox="0 0 108 108" aria-hidden="true">
            <rect width="108" height="108" rx="31" fill="#0b1220" />
            <path fill="#7aa2ff" d="M24 24h14v46h46v14H24z" />
            <path fill="#eaf0ff" d="M46 24h38v13H46zM46 44h30v13H46z" />
            <circle cx="78" cy="73" r="7" fill="#4fd1a5" />
          </svg>
          鲁班
        </div>
        <div className="m-body"><Markdown text={item.text} plainFiles /></div>
      </article>;
    })}
  </section>;
}

/** Mounted only on request. Long records never resize the chat underneath. */
export function MobileOperations({ operations, renderTool, onClose }: {
  operations: Operation[];
  renderTool: (run: ToolRun) => React.ReactNode;
  onClose: () => void;
}): React.ReactElement {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const log = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    dialog.current?.showModal();
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, []);
  return <dialog className="m-operations" ref={dialog} aria-label="操作记录" onClose={onClose}
    onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
    <div className="m-operations-head"><strong>操作记录</strong>
      <button type="button" onClick={() => dialog.current?.close()}>关闭</button>
    </div>
    <div className="m-operations-log" ref={log}>
      {operations.map(item => {
        if (item.kind === "tool") return <React.Fragment key={item.id}>{renderTool(item.run)}</React.Fragment>;
        if (item.kind === "thinking") return <details key={item.id}><summary>思考过程</summary>{item.text}</details>;
        return <p key={item.id}>{item.text}</p>;
      })}
    </div>
  </dialog>;
}
