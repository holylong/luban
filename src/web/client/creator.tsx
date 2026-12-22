import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { DriveEvent, DriveInput } from "../../core/drive-events";
import type { LiveProgress } from "../../core/drive-progress";
import { ProgressPanel, ProgressView } from "./creator-progress";
import type { VoiceBridge } from "./creator-soul";
import { VoiceBar } from "./creator-voice-bar";
import { clock, dayClock, draftPatch, nextRunLabel, REPEAT_OPTIONS, scheduleLabel, taskDraft } from "./creator-schedule";
import type { ReasoningEffort } from "./types";
import { Markdown } from "./markdown";
import "./creator.css";

/* 造物主 — 说一句话，AI 就替你操作电脑。
 *
 * This window is two things on one rail, in that order of importance:
 *
 *  操控 (default)  a conversation with a model that can see the screen and click.
 *                 Every action it takes is announced as a line ("点击 720,430"),
 *                 anything that changes the screen waits for 允许/拒绝, and 停止
 *                 kills the child process mid-turn.
 *  任务记录       the durable queue in ~/.luban/bot: scheduled scans, reminders,
 *                 nightly reports, and what each run concluded. Unattended,
 *                 deny-by-default, survives restarts. It is called 任务记录 and
 *                 not 后台 because 「后台」 read as a hidden process rather than a
 *                 list a person can open, read and re-run.
 *
 * They are deliberately separate processes: a job that scans GitLab every hour
 * must not be able to click, and a click must not need a queue task to exist. */

interface CreatorModel {
  id: string;
  vision?: boolean;
  name: string;
  efforts: ReasoningEffort[];
  effort: ReasoningEffort | null;
  defaultEffort: ReasoningEffort | null;
}

export interface CreatorTask {
  id: string;
  prompt: string;
  workspace: string;
  model?: string;
  at: number;
  every?: number;
  /** `notify` tasks only show a desktop notification; they never call a model. */
  kind?: "agent" | "notify";
  timeout: number;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "paused";
  nextAt?: number;
  startedAt?: number;
  finishedAt?: number;
  result?: string;
  usage?: { input: number; output: number; calls: number };
  /** Finished executions recorded in runs.jsonl. */
  runs?: number;
}

/** One row of runs.jsonl, written by the worker in src/core/bot.ts. */
export interface CreatorRun {
  from: number;
  to: number;
  status: CreatorTask["status"];
  nextAt: number;
  usage?: { input: number; output: number; calls: number };
  result?: string;
}

/** A saved conversation, as the window replays it before continuing. */
export interface CreatorTranscript {
  session: string;
  transcript: { id: string; title?: string; updatedAt?: string; messages: ConversationMessage[] };
}

export interface CreatorSnapshot {
  home: string;
  name?: string;
  policy: string;
  data: string;
  now: number;
  worker: { running: boolean; pid?: number; task?: { prompt: string; startedAt: number }; heartbeat?: number; stalled?: boolean; launchAgent?: boolean };
  tasks: CreatorTask[];
  requests: Array<{ id: string; taskId: string; workspace: string; tool: string; args: Record<string, unknown>; reason: string; createdAt: string }>;
}

/** One project's memory, as `luban memory --json` reports it. */
export interface CreatorMemory {
  project: string;
  workspace: string;
  file: string;
  facts: Array<{ at: number; text: string }>;
  runs: Array<{ at: number; text: string }>;
}

export interface DriveComputer {
  supported?: boolean;
  enabled?: boolean;
  accessibility?: boolean;
  postEvent?: boolean;
  screenRecording?: boolean;
  note?: string;
}

/**
 * The switch to show on open. The child reports `enabled:false` until it is
 * started, so while it is not ready the human's persisted choice wins — a merge
 * that put `enabled` first read as "操控 lost" after every relaunch.
 */
export function restoredComputer(state: { ready?: boolean; computer?: DriveComputer; settings?: CreatorSettings }): DriveComputer {
  const child = state.computer ?? {};
  if (child.supported === false) return { ...child, enabled: false };
  if (state.ready) return child;
  return { ...child, enabled: state.settings?.computer === true };
}

/** creator.json in the app's home: the 操控 switch and the standing 允许 list. */
export interface CreatorSettings {
  computer: boolean;
  autoApprove?: boolean;
  allowed: string[];
}

/** A finished action, plus the inlined thumbnail the main process adds. */
export interface ToolResultFrame {
  type: "tool-result";
  id: string;
  name: string;
  ok: boolean;
  elapsedMs: number;
  preview: string;
  editPreview?: string;
  screenshot?: string;
  image?: string;
}

/** The control stream plus local thumbnail, progress and exit events. */
export type DriveFrame =
  | Exclude<DriveEvent, { type: "tool-result" }>
  | LiveProgress
  | ToolResultFrame
  | { type: "exit"; code?: number | null; signal?: string };

interface CreatorConversation { id: string; workspace: string; title: string }
type ConversationMessage = { role: "user" | "assistant" | "edit"; text: string; at?: number };

interface CreatorBridge extends VoiceBridge {
  snapshot(): Promise<CreatorSnapshot>;
  add(input: { prompt: string; workspace?: string; at?: number; every?: number; remind?: boolean }): Promise<{ id?: string; snapshot: CreatorSnapshot }>;
  cancel(id: string): Promise<CreatorSnapshot>;
  runs(id: string, limit?: number): Promise<CreatorRun[]>;
  /** 改任务内容：走 CLI 重写 request.json，并把它重新排队。 */
  edit(id: string, patch: { prompt?: string; workspace?: string; every?: number | null; at?: number; runNow?: boolean }): Promise<{ id: string; output: string; snapshot: CreatorSnapshot }>;
  /** 这次任务上一次跑在哪个会话里，以及那段对话说过什么。 */
  session(id: string): Promise<CreatorTranscript>;
  startWorker(): Promise<{ started: boolean; reason: string; snapshot: CreatorSnapshot }>;
  pickWorkspace(): Promise<string | undefined>;
  openPolicy(): Promise<{ path: string; text: string }>;
  savePolicy(original: string, text: string): Promise<void>;
  onShowPolicy?(handler: () => void): () => void;
  openData(): Promise<{ ok: boolean }>;
  hide(): Promise<{ ok: boolean }>;
  models(workspace: string): Promise<{ models: CreatorModel[]; active: string }>;
  setModel(input: { model: string; workspace: string; effort?: ReasoningEffort | null }): Promise<{ models: CreatorModel[]; active: string }>;
  conversations?(): Promise<CreatorConversation[]>;
  conversation?(id: string): Promise<{ workspace: string; messages: ConversationMessage[] }>;
  settings(): Promise<CreatorSettings>;
  drive(): Promise<{ running: boolean; ready: boolean; computer: DriveComputer; events: DriveFrame[]; error: string; settings: CreatorSettings; log: string }>;
  driveStart(input: { workspace?: string; model?: string; resume?: string; task?: boolean }): Promise<{ running: boolean; ready: boolean; computer: DriveComputer; events: DriveFrame[]; error: string }>;
  driveStop(): Promise<unknown>;
  driveSay(text: string, input?: DriveInput): Promise<{ sent: boolean }>;
  setComputer(on: boolean): Promise<CreatorSettings>;
  setAutoApprove(enabled: boolean): Promise<CreatorSettings>;
  forgetApprovals(): Promise<CreatorSettings>;
  memory(): Promise<CreatorMemory[]>;
  clearMemory(workspace: string): Promise<CreatorMemory[]>;
  onSettings(handler: (settings: CreatorSettings) => void): () => void;
  onDriveLog(handler: (line: string) => void): () => void;
}

declare global {
  interface Window { creator?: CreatorBridge }
}

const STATUS_LABEL: Record<CreatorTask["status"], string> = {
  queued: "排队中", running: "执行中", completed: "已完成", failed: "失败",
  cancelled: "已取消", interrupted: "被中断", paused: "已暂停",
};

/** Quick prompts for the chat: ordinary jobs first, then the one phrase shape
 *  that actually books a task. Nothing here creates a task by itself — the
 *  agent only schedules when the sentence asks for it. */
const QUICK = [
  "打开计算器并截图",
  "整理桌面上的截图到一个文件夹",
  "每天 9:00 提醒我看看邮件",
  "把下载目录里超过 30 天的文件列出来",
];

/** How many journal lines the drawer shows per project; the file keeps 40. */
const MEMORY_RUNS_SHOWN = 5;

function ago(at?: number, now = Date.now()): string {
  if (!at) return "";
  const delta = Math.max(0, Math.round((now - at) / 1000));
  if (delta < 60) return `${delta} 秒前`;
  if (delta < 3600) return `${Math.floor(delta / 60)} 分钟前`;
  if (delta < 86_400) return `${Math.floor(delta / 3600)} 小时前`;
  return `${Math.floor(delta / 86_400)} 天前`;
}

/** Third column of a row. The schedule itself is scheduleLabel's job, so this never
 * repeats the interval — "每天 23:00" beside "每 24 小时" read as two bookings. */
function meta(task: CreatorTask, now: number): string {
  if (task.status === "running") return `开始于 ${clock(task.startedAt)}`;
  if (task.status === "completed" || task.status === "failed") return `${ago(task.finishedAt, now)}完成`;
  if (task.status === "queued") return task.at > now ? `${dayClock(task.at)} 执行` : "马上执行";
  if (task.status === "interrupted") return "worker 中断了这次执行，副作用需要人工确认";
  return STATUS_LABEL[task.status];
}

/* The transcript -------------------------------------------------------- */

export type Item =
  | { kind: "you"; text: string; at: number }
  | { kind: "edit"; text: string; at: number }
  | { kind: "reply"; text: string; at: number; open?: boolean }
  | { kind: "action"; id: string; label: string; name: string; ok?: boolean; elapsedMs?: number; preview?: string; image?: string; at: number }
  | { kind: "ask"; id: string; label: string; reason: string; settled?: boolean; allow?: boolean; at: number }
  | { kind: "note"; text: string; tone: "status" | "error"; at: number };

/**
 * Fold the event stream into the timeline a person reads: what they said, what
 * the model answered, and — between those — every action it took, in order.
 * Pure and cheap enough to recompute per frame; no incremental bookkeeping to
 * get out of step with the stream.
 */
export function timeline(frames: DriveFrame[], fallback = Date.now()): Item[] {
  const items: Item[] = [];
  const actions = new Map<string, Extract<Item, { kind: "action" }>>();
  const asks = new Map<string, Extract<Item, { kind: "ask" }>>();
  let reply: Extract<Item, { kind: "reply" }> | undefined;
  let inTurn = false;
  for (const frame of frames) {
    if (frame.type === "turn-start") {
      inTurn = true;
      items.push({ kind: "you", text: frame.text + (frame.camera ? "  ·  摄像头单帧" : ""), at: fallback });
      reply = undefined;
      continue;
    }
    if (frame.type === "text") {
      if (!reply) { reply = { kind: "reply", text: "", at: fallback, open: true }; items.push(reply); }
      reply.text += frame.text;
      continue;
    }
    if (frame.type === "turn-end") {
      inTurn = false;
      if (reply) {
        reply.open = false;
        if (!reply.text.trim() && frame.text.trim()) reply.text = frame.text;
      } else if (frame.text.trim()) {
        items.push({ kind: "reply", text: frame.text, at: fallback });
      }
      // The authoritative conclusion stays below the actions.
      if (reply) {
        const index = items.indexOf(reply);
        if (index >= 0) items.splice(index, 1);
        reply.text = frame.text.trim() || reply.text;
        if (reply.text.trim()) items.push(reply);
      }
      items.push({ kind: "note", text: !frame.ok
        ? frame.stopReason === "max_steps" ? "本轮未完成：达到步数上限，已停止" : "本轮未正常完成，请查看上方错误或结果"
        : "本轮执行已结束" + (frame.text.trim() || reply?.text.trim() ? "" : "，但没有返回结果说明，任务是否达成尚未确认"),
      tone: frame.ok ? "status" : "error", at: fallback });
      reply = undefined;
      continue;
    }
    if (frame.type === "tool") {
      // Keep the short message introducing this phase next to its operation.
      // Later deltas belong to a new message, not the first paragraph.
      if (reply) { reply.open = false; reply = undefined; }
      const item: Extract<Item, { kind: "action" }> = { kind: "action", id: frame.id, label: frame.label, name: frame.name, at: fallback };
      actions.set(frame.id, item);
      items.push(item);
      continue;
    }
    if (frame.type === "tool-result") {
      const item = actions.get(frame.id);
      if (item) {
        item.ok = frame.ok;
        item.elapsedMs = frame.elapsedMs;
        item.preview = frame.preview;
        item.image = frame.image;
      } else {
        items.push({ kind: "action", id: frame.id, name: frame.name, label: frame.name, ok: frame.ok, elapsedMs: frame.elapsedMs, preview: frame.preview, image: frame.image, at: fallback });
      }
      if (frame.editPreview) items.push({ kind: "edit", text: frame.editPreview, at: fallback });
      continue;
    }
    if (frame.type === "approval") {
      const item: Extract<Item, { kind: "ask" }> = { kind: "ask", id: frame.id, label: frame.label, reason: frame.reason, at: fallback };
      asks.set(frame.id, item);
      items.push(item);
      continue;
    }
    if (frame.type === "approval-settled") {
      const item = asks.get(frame.id);
      if (item) { item.settled = true; item.allow = frame.allow; }
      continue;
    }
    if (frame.type === "error") { items.push({ kind: "note", text: frame.text, tone: "error", at: fallback }); continue; }
    if (frame.type === "status") { items.push({ kind: "note", text: frame.text, tone: "status", at: fallback }); continue; }
    if (frame.type === "exit") {
      if (inTurn || reply?.open) {
        inTurn = false;
        if (reply) reply.open = false;
        items.push({ kind: "note", text: "本轮已中断，任务是否完成尚未确认", tone: "error", at: fallback });
        reply = undefined;
      }
      items.push({ kind: "note", text: "操控会话已结束", tone: "status", at: fallback });
    }
  }
  return items;
}

function ActionRow({ item, onOpenTasks }: { item: Extract<Item, { kind: "action" }>; onOpenTasks?: () => void }): React.ReactElement {
  const state = item.ok === undefined ? "running" : item.ok ? "ok" : "fail";
  const isScreen = item.name === "computer";
  return (
    <div className={`act ${state}`}>
      <span className="act-mark" aria-hidden="true">{isScreen ? "▣" : "◇"}</span>
      <div className="act-main">
        <p className="act-label">
          {item.label}
          {item.elapsedMs ? <em>{item.elapsedMs < 1000 ? `${item.elapsedMs}ms` : `${(item.elapsedMs / 1000).toFixed(1)}s`}</em> : null}
        </p>
        {!item.image && item.ok === false && item.preview ? <pre className="act-fail">{item.preview.slice(0, 300)}</pre> : null}
        {item.image ? <img className="act-shot" src={item.image} alt="这一步看到的屏幕" /> : null}
        {item.name === "schedule" && item.ok && onOpenTasks ? (
          <button className="act-link" onClick={onOpenTasks}>已加入任务记录 · 查看</button>
        ) : null}
      </div>
    </div>
  );
}

/** The 授权 tab's standing memory: what will not ask again, and how to forget it. */
export function RememberedApprovals({ allowed, onForget }: { allowed: string[]; onForget: () => void }): React.ReactElement | null {
  if (!allowed.length) return null;
  return (
    <article className="request" aria-label="已记住的授权">
      <p className="request-tool">已记住的授权</p>
      <p className="request-reason">{allowed.join("、")} 不再每次询问；想重新确认时清空即可。</p>
      <button className="wide" onClick={onForget}>清空已记住的授权</button>
    </article>
  );
}

function AskCard({ item, onAnswer }: { item: Extract<Item, { kind: "ask" }>; onAnswer: (allow: boolean) => void }): React.ReactElement {
  if (item.settled) {
    return (
      <div className={`ask settled ${item.allow ? "allowed" : "denied"}`}>
        <span className="ask-dot" />
        <p>{item.label} · {item.allow ? "已允许" : "已拒绝"}</p>
      </div>
    );
  }
  return (
    <div className="ask">
      <p className="ask-title">要执行：{item.label}</p>
      <p className="ask-reason">{item.reason}</p>
      <div className="ask-actions">
        <button className="allow" onClick={() => onAnswer(true)}>允许</button>
        <button className="deny" onClick={() => onAnswer(false)}>拒绝</button>
      </div>
    </div>
  );
}

/** The lines of a conversation: said, answered, done, asked. Shared by 操控 and 任务详情. */
export function Transcript({ items, onAnswer, onOpenTasks }: {
  items: Item[]; onAnswer: (id: string, allow: boolean) => void; onOpenTasks?: () => void;
}): React.ReactElement {
  return (
    <>
      {items.map((item, index) => {
        if (item.kind === "edit") return <pre className="creator-edit" key={index}>{item.text}</pre>;
        if (item.kind === "you") return <div className="you" key={`you-${index}`}><span>{item.text}</span></div>;
        if (item.kind === "reply") {
          return item.text
            ? (
              <div className={`reply${item.open ? " open" : ""}`} key={`reply-${index}`}>
                <span className="reply-avatar" aria-hidden="true">造</span>
                <div className="reply-body"><Markdown text={item.text} /></div>
              </div>
            )
            : null;
        }
        if (item.kind === "action") return <ActionRow item={item} onOpenTasks={onOpenTasks} key={`act-${item.id}-${index}`} />;
        if (item.kind === "ask") return <AskCard item={item} key={`ask-${item.id}`} onAnswer={allow => onAnswer(item.id, allow)} />;
        return <p className={`note ${item.tone}`} key={`note-${index}`}>{item.text}</p>;
      })}
    </>
  );
}

export function AutoExecuteSwitch({ enabled, busy, onChange }: {
  enabled: boolean; busy: boolean; onChange: (enabled: boolean) => void;
}): React.ReactElement {
  return (
    <button type="button" className="auto-execute" role="switch" aria-checked={enabled} aria-label="自动执行"
      disabled={busy} onClick={() => onChange(!enabled)}
      title={enabled ? "关闭后，下一个操作恢复原有审批规则" : "语音和文字指令可直接改文件、联网和运行命令，当前等待中的普通操作也会继续。重启、关机和修改全局身份仍需确认。"}>
      <span className="auto-track" aria-hidden="true" />自动执行
    </button>
  );
}

function DrivePane({
  voiceBar, name, executionSwitch, autoApprove, progress,
  items, computer, running, ready, model, workspace, onSay, onStop, onToggleComputer, onPickWorkspace, onOpenPolicy, onAnswer, onOpenTasks, error,
}: {
  voiceBar: React.ReactNode; name: string;
  progress?: LiveProgress;
  executionSwitch: React.ReactNode; autoApprove: boolean;
  items: Item[]; computer: DriveComputer; running: boolean; ready: boolean; model: string; workspace: string;
  onSay: (text: string) => void; onStop: () => void; onToggleComputer: (on: boolean) => void;
  onPickWorkspace: () => void; onOpenPolicy: () => void; onAnswer: (id: string, allow: boolean) => void;
  onOpenTasks?: () => void; error?: string;
}): React.ReactElement {
  const [text, setText] = useState("");
  const log = useRef<HTMLDivElement>(null);

  // Follow the newest line, the way a chat does: the point of this pane is
  // watching what happens next.
  useEffect(() => {
    const element = log.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [items.length]);

  const submit = (): void => {
    const value = text.trim();
    if (!value || running) return;
    setText("");
    onSay(value);
  };

  const empty = items.length === 0;
  const thinking = running && !progress && !items.some(item => item.kind === "reply" && item.open);
  const permissionNote = computer.note || (computer.enabled
    ? "已允许电脑操控，开始对话时会检查桌面权限。"
    : "打开电脑操控后，可以截屏、点击和输入。");

  return (
    <div className="drive">
      <header className="drive-head">
        <div className="drive-title">
          <h1>对话</h1>
          <span className={`pill ${computer.enabled ? "on" : "off"}`}><span className="dot" />{computer.enabled ? "电脑操控已开启" : "电脑操控已关闭"}</span>
          {model ? <span className="pill mute">{model}</span> : null}
        </div>
        <div className="drive-tools">
          {executionSwitch}
          <button className="workspace" title={workspace} onClick={onPickWorkspace}><FolderGlyph />{workspace ? workspace.split(/[\\/]/u).at(-1) : "选择工作空间"}<i>⌄</i></button>
          <button className={`switch ${computer.enabled ? "on" : ""}`} role="switch" aria-label="电脑操控" aria-checked={!!computer.enabled}
            disabled={computer.supported === false} onClick={() => onToggleComputer(!computer.enabled)} title={computer.note || "允许它动你的鼠标、键盘和屏幕"}>
            <span className="knob" />{computer.supported === false ? "操控不可用" : computer.enabled ? "开关已开" : "打开操控"}
          </button>
          {running ? <button className="stop" onClick={onStop}>停止 <em>⌘.</em></button> : null}
        </div>
      </header>

      <div className="drive-log" ref={log}>
        {empty ? (
          <>
          <div className="soul-hero">
            <div className="soul-emblem" aria-hidden="true"><img src="./creator-icon.png" alt="" /></div>
            <h2>我是{name}</h2>
            <p>说「你好鲁班」，听到提示音后告诉我你想做什么。</p>
            <ul>
              <li><span>看实物</span>用摄像头看看我手里的东西</li>
              <li><span>聊一会</span>开启连续对话</li>
              <li><span>记事情</span>明早九点提醒我带上文件</li>
            </ul>
            <small>本机检测唤醒词 · 豆包识别和朗读 · 按口令拍一帧</small>
          </div>
          <div className="drive-hero">
            <h2>有什么可以帮你？</h2>
            <p>直接聊天就行，聊天不会创建任务。需要定时或后台执行时，说清时间（例如「每天 9:00 提醒我」），我才会排进任务记录。</p>
            <div className="drive-quick">
              {QUICK.map(example => (
                <button key={example} onClick={() => setText(example)}>{example}</button>
              ))}
            </div>
            {(!computer.note || computer.enabled) && <p className="drive-note">{permissionNote}</p>}
          </div>
          </>
        ) : null}
        <Transcript items={items} onAnswer={onAnswer} onOpenTasks={onOpenTasks} />
        {thinking ? <div className="thinking"><span className="thinking-dot" aria-hidden="true" />正在思考…</div> : null}
      </div>

      <div className="drive-composer">
        {running && progress && <ProgressView progress={progress} />}
        {voiceBar}
        {!computer.enabled && computer.note && <p className="error" role="status">{computer.note}</p>}
        {error ? <p className="error">{error}</p> : null}
        <div className={`composer${running ? " busy" : ""}`}>
          <textarea
            value={text}
            rows={2}
            placeholder={running ? "它正在操作，先停止或等这一轮结束…" : "说一句话，例如「打开计算器，把结果截图给我」"}
            onChange={event => setText(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
              if (event.key === "." && (event.metaKey || event.ctrlKey)) { event.preventDefault(); onStop(); }
            }}
          />
          <div className="drive-row">
            <button className="ghost-chip" onClick={onOpenPolicy}><ShieldGlyph />权限策略</button>
            <button className="ghost-chip" onClick={onOpenTasks}><ClockGlyph />任务记录</button>
            <span className="composer-rule">聊天不建任务，说清时间才排期</span>
            <span className="spacer" />
            {running ? <button className="send stop-round" title="停止" onClick={onStop}>■</button> : <button className="send" disabled={!text.trim()} title="发送（Enter）" onClick={submit}><ArrowGlyph /></button>}
          </div>
        </div>
        {autoApprove
          ? <p className="composer-hint auto-hint">自动执行中 · 语音和文字可直接改文件、运行命令，请留意周围声音</p>
          : <p className="composer-hint">Enter 发送 · Shift＋Enter 换行{ready ? "" : " · 发送后启动会话"}</p>}
      </div>
    </div>
  );
}

export function TaskRow({ task, now, onCancel, onOpen }: {
  task: CreatorTask; now: number; onCancel: (id: string) => void; onOpen?: (task: CreatorTask) => void;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const active = task.status === "queued" || task.status === "running";
  const canOpen = Boolean(task.result);
  return (
    <article className={`task ${task.status}${open ? " open" : ""}`}>
      <header onClick={() => canOpen && setOpen(value => !value)}>
        <span className={`dot ${task.status}`} />
        <div className="task-main">
          <p className="task-prompt">{task.prompt}</p>
          <p className="task-meta">
            <span>{STATUS_LABEL[task.status]}</span>
            <span>{scheduleLabel(task)}</span>
            <span>{meta(task, now)}</span>
            {task.kind === "notify" ? <span className="kind">提醒</span> : null}
            {task.runs ? <span>{task.runs} 次执行</span> : null}
          </p>
        </div>
        {onOpen ? <button className="open" title="打开这个任务" onClick={event => { event.stopPropagation(); onOpen(task); }}>打开</button> : null}
        {active ? <button className="ghost" onClick={event => { event.stopPropagation(); onCancel(task.id); }}>取消</button> : null}
        {canOpen ? <span className="chev">{open ? "▴" : "▾"}</span> : null}
      </header>
      {!active && <div className="task-result" aria-label="执行结论">
        <strong>执行结论</strong>
        {task.result ? <Markdown text={open ? task.result : task.result.replace(/\s+/gu, " ").slice(0, 180)} />
          : <p>{STATUS_LABEL[task.status]}；没有返回结果说明，任务是否达成尚未确认。</p>}
      </div>}
    </article>
  );
}


/**
 * 任务详情：读这条任务说过的话，接着往下聊，或者改掉它的内容。
 *
 * Both halves belong on one page because they are the same question — "this job
 * is not what I meant" — and the queue row could only answer the second half by
 * asking the person to delete the task and describe it again from scratch.
 */
export function TaskDetail({
  task, now, items, running, computer, workspace, sessionNote, starting, error, notice, bridge, executionSwitch, progress,
  onBack, onSave, onRunNow, onCancel, onSay, onStop, onAnswer, onPickWorkspace, onOpenPolicy,
}: {
  task: CreatorTask; now: number; items: Item[]; running: boolean; computer: DriveComputer; workspace: string;
  sessionNote: string; starting: boolean; error?: string; notice?: string; bridge?: CreatorBridge;
  executionSwitch?: React.ReactNode;
  progress?: LiveProgress;
  onBack: () => void; onSave: (patch: { prompt: string; every: number | null; at: number }) => void;
  onRunNow: () => void; onCancel: () => void; onSay: (text: string) => void; onStop: () => void;
  onAnswer: (id: string, allow: boolean) => void; onPickWorkspace: () => void; onOpenPolicy: () => void;
}): React.ReactElement {
  const [draft, setDraft] = useState(() => taskDraft(task));
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  // Reopening the same page on another task must start from that task's wording,
  // not the previous draft; the id is the only thing that changes an identity here.
  useEffect(() => { setDraft(taskDraft(task)); }, [task.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const element = log.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [items.length]);

  const active = task.status === "queued" || task.status === "running";
  const needsClock = draft.repeat === 0 || draft.repeat >= 86_400_000;
  const changed = draft.prompt.trim() !== task.prompt || (task.every ?? 0) !== draft.repeat || clock(task.at) !== draft.time;

  let preview = "";
  try {
    const patch = draftPatch(draft, now);
    preview = `下次 ${dayClock(patch.at, now)}${patch.every ? ` · ${scheduleLabel({ at: patch.at, every: patch.every, status: "queued" })}` : " · 只跑一次"}`;
  } catch { preview = ""; }

  const submit = (): void => {
    const value = text.trim();
    if (!value || running || starting) return;
    setText("");
    onSay(value);
  };

  return (
    <div className="taskview">
      <header className="taskview-head">
        <button className="back" onClick={onBack}>← 任务记录</button>
        <div className="taskview-title">
          <h1>{task.prompt}</h1>
          <p>
            <span className={`pill ${task.status}`}>{STATUS_LABEL[task.status]}</span>
            <span>{scheduleLabel(task)}</span>
            <span>{nextRunLabel(task, now)}</span>
            {task.runs ? <span>{task.runs} 次执行</span> : null}
          </p>
        </div>
      </header>

      <div className="taskview-body">
        <section className="edit-card" aria-label="修改任务内容">
          <label className="edit-label" htmlFor="task-prompt">任务内容</label>
          <textarea
            id="task-prompt"
            value={draft.prompt}
            rows={3}
            placeholder="说清楚要它做什么；保存后按新内容重新排队"
            onChange={event => setDraft({ ...draft, prompt: event.target.value })}
          />
          <div className="edit-row">
            <label>重复
              <select value={draft.repeat} onChange={event => setDraft({ ...draft, repeat: Number(event.target.value) })}>
                {REPEAT_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            {needsClock ? (
              <label>时间
                <input type="time" value={draft.time} onChange={event => setDraft({ ...draft, time: event.target.value })} />
              </label>
            ) : null}
            <span className="edit-preview">{preview}</span>
          </div>
          <div className="edit-actions">
            <button
              className="primary"
              disabled={saving || !draft.prompt.trim() || !changed}
              onClick={() => {
                try {
                  const patch = draftPatch(draft, Date.now());
                  setSaving(true);
                  onSave(patch);
                } catch (cause) { /* the preview already says the prompt is empty */ }
                setSaving(false);
              }}
            >保存修改</button>
            <button onClick={onRunNow}>立即按新内容跑</button>
            {active ? <button className="ghost-danger" onClick={onCancel}>取消这个任务</button> : null}
            <span className="spacer" />
            <button className="edit-workspace" onClick={onPickWorkspace} title={workspace}>
              <FolderGlyph />{workspace ? workspace.split("/").slice(-1)[0] : "选择工作空间"}
            </button>
          </div>
          <p className="edit-hint">保存只改这一条任务：历史执行记录留着，原来的排期换成新的。</p>
          {notice ? <p className="notice">{notice}</p> : null}
        </section>

        {bridge ? (
          <section className="edit-card" aria-label="执行记录">
            <div className="edit-label">执行记录</div>
            <RunList task={task} bridge={bridge} />
          </section>
        ) : null}

        <section className="chat" aria-label="继续对话">
          <div className="chat-head">
            <span>继续对话</span>
            <span className="chat-note">{sessionNote}</span>
            <span className="spacer" />
            {running ? <button className="stop" onClick={onStop}>停止 <em>⌘.</em></button> : null}
          </div>
          <div className="chat-log" ref={log}>
            {items.length ? <Transcript items={items} onAnswer={onAnswer} /> : (
              <p className="hint">{starting ? "正在接上这次任务的会话…" : "说一句话就能接着往下做：改哪一处、为什么没跑完、下一步做什么。"}</p>
            )}
          </div>
          <div className="chat-composer">
            {running && progress && <ProgressView progress={progress} />}
            {error ? <p className="error">{error}</p> : null}
            <textarea
              value={text}
              rows={2}
              placeholder={running ? "它正在操作，先停止或等这一轮结束…" : "接着说，比如「为什么没跑完？把第 2 步重做一遍」"}
              onChange={event => setText(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
                if (event.key === "." && (event.metaKey || event.ctrlKey)) { event.preventDefault(); onStop(); }
              }}
            />
            <div className="chat-row">
              {executionSwitch}
              <button className="ghost-chip" onClick={onOpenPolicy}><ShieldGlyph />权限策略</button>
              <button className="ghost-chip" onClick={onPickWorkspace}><FolderGlyph />{workspace ? workspace.split("/").slice(-1)[0] : "选择工作空间"}</button>
              <span className="ghost-chip mute">{computer.enabled ? "可以操作屏幕" : "只能读写文件"}</span>
              <span className="spacer" />
              {running
                ? <button className="send stop-round" title="停止" onClick={onStop}>■</button>
                : <button className="send" disabled={!text.trim() || starting} onClick={submit}><ArrowGlyph /></button>}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

/** Every finished execution of one task, newest first, loaded when the row is opened. */
function RunList({ task, bridge }: { task: CreatorTask; bridge: CreatorBridge }): React.ReactElement {
  const [runs, setRuns] = useState<CreatorRun[] | undefined>();
  const [openIndex, setOpenIndex] = useState<number | undefined>();
  useEffect(() => {
    let live = true;
    void bridge.runs(task.id, 30).then(rows => { if (live) setRuns(rows); }).catch(() => { if (live) setRuns([]); });
    return () => { live = false; };
  }, [bridge, task.id, task.runs]);

  if (!runs) return <p className="run-empty">读取执行记录…</p>;
  if (!runs.length) return <p className="run-empty">还没有执行记录。第一次执行跑完后这里会逐条列出。</p>;
  return (
    <ol className="runs">
      {[...runs].reverse().map((run, index) => (
        <li key={`${run.from}-${index}`} className={run.status}>
          <button onClick={() => setOpenIndex(openIndex === index ? undefined : index)}>
            <span className={`dot ${run.status}`} />
            <span className="run-time">{dayClock(run.from)} – {clock(run.to)}</span>
            <span className="run-status">{STATUS_LABEL[run.status] ?? run.status}</span>
            {run.usage ? <span className="run-usage">{run.usage.calls} 次调用 · {run.usage.input + run.usage.output} tokens</span> : null}
          </button>
          {run.result ? (
            openIndex === index
              ? <div className="run-body"><Markdown text={run.result} /></div>
              : <p className="run-excerpt">{run.result.replace(/\s+/gu, " ").slice(0, 96)}</p>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

/**
 * The 记忆 drawer: what a project carries from one run to the next.
 *
 * Facts are what the model chose to keep; 记录 is the automatic journal of
 * finished runs. Both are the same Markdown file, so this view never invents a
 * second store — clearing here deletes the file, and the next run starts fresh.
 */
export function Memory({ rows, onClose, onClear }: {
  rows: CreatorMemory[]; onClose: () => void; onClear: (workspace: string) => void;
}): React.ReactElement {
  const facts = rows.reduce((sum, row) => sum + row.facts.length, 0);
  const runs = rows.reduce((sum, row) => sum + row.runs.length, 0);
  return (
    <div className="drawer-wrap">
      <div className="drawer-backdrop" onClick={onClose} />
      <aside className="drawer memory">
        <header>
          <div>
            <h2>项目记忆</h2>
            <p>{rows.length} 个项目 · 事实 {facts} · 记录 {runs}</p>
          </div>
          <button className="drawer-close" onClick={onClose}>✕</button>
        </header>
        <div className="drawer-body">
          {rows.length ? rows.map(row => (
            <article className="memory-project" key={row.workspace}>
              <p className="memory-title">{row.project}<span>{row.workspace}</span></p>
              {row.facts.length ? (
                <>
                  <div className="drawer-section">事实</div>
                  <ul className="memory-list">
                    {row.facts.map(fact => <li key={`${fact.at}-${fact.text}`}><b>{dayClock(fact.at)}</b>{fact.text}</li>)}
                  </ul>
                </>
              ) : null}
              {row.runs.length ? (
                <>
                  <div className="drawer-section">记录（最近 {Math.min(row.runs.length, MEMORY_RUNS_SHOWN)} 条）</div>
                  <ul className="memory-list">
                    {row.runs.slice(-MEMORY_RUNS_SHOWN).map(run => <li key={`${run.at}-${run.text}`}><b>{dayClock(run.at)}</b>{run.text}</li>)}
                  </ul>
                </>
              ) : null}
              {!row.facts.length && !row.runs.length ? <p className="hint">这个项目还没有记忆。</p> : null}
              <button className="wide" onClick={() => onClear(row.workspace)}>清除这个项目的记忆</button>
            </article>
          )) : <p className="hint">还没有任何记忆。任务里说「记住…」，或让它调用 remember 工具；下一次执行就会带上。</p>}
        </div>
      </aside>
    </div>
  );
}

function App(): React.ReactElement {
  const bridge = window.creator;
  const [snapshot, setSnapshot] = useState<CreatorSnapshot | undefined>();
  const [view, setView] = useState<"drive" | "queue" | "task">("drive");
  const [conversations, setConversations] = useState<CreatorConversation[]>([]);
  const [conversationWorkspace, setConversationWorkspace] = useState("");
  const [taskQuery, setTaskQuery] = useState("");
  const detailRequest = useRef(0);
  const [workspace, setWorkspace] = useState<string>("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState<"active" | "done" | "approvals">("active");
  const [memoryRows, setMemoryRows] = useState<CreatorMemory[] | undefined>();

  // Control session
  const [frames, setFrames] = useState<DriveFrame[]>([]);
  const [progress, setProgress] = useState<LiveProgress>();
  const [computer, setComputer] = useState<DriveComputer>({});
  const [allowed, setAllowed] = useState<string[]>([]);
  const [autoApprove, setAutoApprove] = useState(false);
  const [savingApproval, setSavingApproval] = useState(false);
  const [driving, setDriving] = useState(false);
  const [model, setModel] = useState("");
  const [currentModel, setCurrentModel] = useState("");
  const [models, setModels] = useState<CreatorModel[]>([]);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState("");
  const [sayError, setSayError] = useState("");
  const started = useRef(false);

  // 任务详情: the queue row's conversation, continued from the transcript its last
  // run wrote. Only one child runs at a time, so opening a task takes the window's
  // session over from 操控 rather than starting a second one behind the switch.
  const [openTaskId, setOpenTaskId] = useState<string>();
  const [history, setHistory] = useState<ConversationMessage[]>([]);
  const [sessionId, setSessionId] = useState<string>();
  const [sessionNote, setSessionNote] = useState("");
  const [taskError, setTaskError] = useState("");
  const [taskNotice, setTaskNotice] = useState("");
  const [starting, setStarting] = useState(false);

  const refresh = useCallback(async () => {
    if (!bridge) return;
    try { setSnapshot(await bridge.snapshot()); }
    catch (cause) { setError(String((cause as Error).message || cause)); }
  }, [bridge]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const timer = setInterval(() => { void refresh(); }, 2000);
    return () => clearInterval(timer);
  }, [refresh]);

  const refreshConversations = useCallback(() => {
    void bridge?.conversations?.().then(setConversations).catch(() => {});
  }, [bridge]);
  useEffect(() => { refreshConversations(); }, [refreshConversations]);

  // Seed the transcript from whatever the child already produced, then follow it live.
  useEffect(() => {
    if (!bridge) return;
    const updateSettings = (settings: CreatorSettings): void => {
      setAllowed(settings.allowed ?? []);
      setAutoApprove(settings.autoApprove === true);
    };
    void bridge.drive().then(state => {
      setFrames(state.events ?? []);
      setCurrentModel([...(state.events ?? [])].reverse().find(event => event.type === "ready")?.model ?? "");
      setComputer(restoredComputer(state));
      if (state.settings) updateSettings(state.settings);
      setDriving(state.running);
    }).catch(() => undefined);
    const offSettings = bridge.onSettings(updateSettings);
    const off = bridge.onDrive(event => {
      // This ephemeral projection should never evict actions from the history.
      if (event.type === "progress") {
        setProgress(event.state === "ended" || event.state === "interrupted" ? undefined : event);
        return;
      }
      if (event.type === "exit" || event.type === "turn-end") setProgress(undefined);
      setDriving(true);
      if (event.type === "ready") {
        setComputer((event as { computer?: DriveComputer }).computer ?? {});
        setCurrentModel((event as { model?: string }).model ?? "");
      }
      if (event.type === "exit") { started.current = false; setDriving(false); }
      if (event.type === "turn-end") refreshConversations();
      if (event.type === "session") {
        setSessionId(event.id);
        setSessionNote(event.resumed ? "已恢复对话" : "已保存到对话记录");
      }
      setFrames(previous => [...previous, event].slice(-400));
    });
    const offLog = bridge.onDriveLog(line => { if (line.startsWith("error:")) setSayError(line.slice(6).trim()); });
    return () => { off(); offLog(); offSettings(); };
  }, [bridge, refreshConversations]);

  useEffect(() => {
    if (snapshot && !workspace) setWorkspace(snapshot.tasks[0]?.workspace || snapshot.home);
  }, [snapshot, workspace]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 8000);
    return () => clearTimeout(timer);
  }, [notice]);

  const tasks = snapshot?.tasks ?? [];
  const active = useMemo(() => tasks.filter(task => ["queued", "running", "paused"].includes(task.status)), [tasks]);
  const done = useMemo(() => tasks.filter(task => !["queued", "running", "paused"].includes(task.status)), [tasks]);
  const items = useMemo(() => timeline(frames), [frames]);
  const lastTurnEvent = [...frames].reverse().find(frame => frame.type === "turn-start" || frame.type === "turn-end" || frame.type === "exit");
  const running = driving && (Boolean(progress) || lastTurnEvent?.type === "turn-start");

  // 任务详情 reuses one transcript renderer: what the saved session already said,
  // then whatever this window's child has produced since.
  const opened = openTaskId === undefined ? undefined : tasks.find(task => task.id === openTaskId);
  const modelWorkspace = view === "task" ? opened?.workspace || workspace : view === "drive" ? conversationWorkspace || workspace : workspace;
  useEffect(() => {
    if (!bridge?.models) return;
    let live = true;
    setModelBusy(true);
    void bridge.models(modelWorkspace).then(reply => {
      if (!live) return;
      setModels(reply.models);
      setModel(reply.active);
      setModelError("");
    }).catch(error => { if (live) setModelError(String(error)); })
      .finally(() => { if (live) setModelBusy(false); });
    return () => { live = false; };
  }, [bridge, modelWorkspace]);
  const activeModel = models.find(item => item.id === model);
  const selectModel = async (next: string, effort?: ReasoningEffort | null): Promise<void> => {
    if (!bridge?.setModel || running || starting || modelBusy) return;
    setModelBusy(true);
    try {
      if (started.current) {
        await bridge.driveStop();
        started.current = false;
        setDriving(false);
        setCurrentModel("");
      }
      const reply = await bridge.setModel({ model: next, workspace: modelWorkspace, effort });
      setModel(reply.active);
      setModels(reply.models);
      setModelError("");
    } catch (error) { setModelError(String(error)); }
    finally { setModelBusy(false); }
  };
  const historyItems = useMemo<Item[]>(() => history.map(message => ({
    kind: message.role === "user" ? "you" as const : message.role === "edit" ? "edit" as const : "reply" as const,
    text: message.text,
    at: message.at ?? Date.now(),
  })), [history]);
  const taskItems = useMemo(() => [...historyItems, ...timeline(frames)], [historyItems, frames]);

  const ensureSession = async (): Promise<void> => {
    if (!bridge) return;
    if (started.current) return;
    started.current = true;
    const state = await bridge.driveStart({ workspace: opened?.workspace || conversationWorkspace || workspace || undefined, task: Boolean(opened), model: model || undefined, ...(sessionId ? { resume: sessionId } : {}) });
    setDriving(state.running);
    if (state.computer) setComputer(state.computer);
    if (state.events?.length) setFrames(state.events);
  };

  const say = async (text: string, input?: DriveInput, signal?: AbortSignal): Promise<boolean> => {
    if (!bridge || starting || modelBusy || running || signal?.aborted) return false;
    setSayError("");
    try {
      await ensureSession();
      if (signal?.aborted) return false;
      const result = await bridge.driveSay(text, input);
      if (!result.sent) setSayError("消息未发送，请确认会话已启动后重试。");
      return result.sent;
    } catch (cause) { if (!driving) started.current = false; setSayError(String((cause as Error).message || cause)); return false; }
  };

  const stop = async (): Promise<void> => {
    if (!bridge) return;
    await bridge.driveStop();
    started.current = false;
    setDriving(false);
    const ended: DriveFrame = { type: "exit", signal: "SIGTERM" };
    setFrames(previous => [...previous, ended].slice(-400));
  };

  const changeAutoApprove = async (enabled: boolean): Promise<boolean> => {
    if (!bridge || savingApproval) return false;
    setSavingApproval(true);
    try {
      const next = await bridge.setAutoApprove(enabled);
      setAutoApprove(next.autoApprove === true);
      return next.autoApprove === enabled;
    } catch (cause) {
      setSayError(String((cause as Error).message));
      return false;
    } finally { setSavingApproval(false); }
  };
  const executionSwitch = <AutoExecuteSwitch enabled={autoApprove} busy={savingApproval} onChange={enabled => { void changeAutoApprove(enabled); }} />;

  const toggleComputer = async (on: boolean): Promise<void> => {
    if (!bridge) return;
    try {
      const next = await bridge.setComputer(on);
      setComputer(previous => ({ supported: previous.supported, enabled: next.computer }));
      setSayError("");
    } catch (cause) {
      if (!on) setComputer(previous => ({ ...previous, enabled: false }));
      setSayError(String((cause as Error).message || cause));
    }
  };

  const forgetApprovals = async (): Promise<void> => {
    if (!bridge) return;
    const next = await bridge.forgetApprovals();
    setAllowed(next.allowed ?? []);
    // The main process stopped the session to make the reset real.
    started.current = false;
    setDriving(false);
  };

  /** Open the drawer and load what is on disk right now, not a cached list. */
  const openMemory = async (): Promise<void> => {
    if (!bridge) return;
    try { setMemoryRows(await bridge.memory()); }
    catch (cause) { setError(String((cause as Error).message || cause)); setMemoryRows([]); }
  };

  const clearMemory = async (workspace: string): Promise<void> => {
    if (!bridge) return;
    try { setMemoryRows(await bridge.clearMemory(workspace)); setNotice("已清除这个项目的记忆"); }
    catch (cause) { setError(String((cause as Error).message || cause)); }
  };

  /** Open a queue row as a conversation: load what it already said, then continue it. */
  const openTask = async (task: CreatorTask): Promise<void> => {
    if (!bridge) return;
    if (openTaskId === task.id) { setView("task"); return; }
    if (running || starting) {
      setView(openTaskId ? "task" : "drive");
      setSayError("请等当前对话结束或点击停止，再打开另一项任务。");
      return;
    }
    const request = ++detailRequest.current;
    setView("task");
    setOpenTaskId(task.id);
    setTaskError("");
    setSayError("");
    setTaskNotice("");
    setFrames([]);
    setHistory([]);
    setSessionId(undefined);
    setSessionNote("");
    setStarting(true);
    try {
      if (started.current) await bridge.driveStop();
      if (request !== detailRequest.current) return;
      started.current = false;
      setDriving(false);
      const found = await bridge.session(task.id);
      if (request !== detailRequest.current) return;
      setHistory(found.transcript?.messages ?? []);
      setSessionId(found.session || undefined);
      setSessionNote(found.session ? "已载入上次对话" : "暂无对话记录");
    } catch (cause) {
      if (request === detailRequest.current) setTaskError(String((cause as Error).message || cause));
    } finally { if (request === detailRequest.current) setStarting(false); }
  };

  const openControl = async (): Promise<void> => {
    if (!bridge) return;
    if (!openTaskId) { setView("drive"); return; }
    if (running || starting) { setView("task"); setTaskError("请等当前对话结束或点击停止，再切换到即时对话。"); return; }
    if (started.current) {
      setStarting(true);
      try { await bridge.driveStop(); }
      catch (cause) { setTaskError(String(cause)); return; }
      finally { setStarting(false); }
    }
    setView("drive");
    setOpenTaskId(undefined);
    setConversationWorkspace("");
    setSessionId(undefined);
    setHistory([]);
    setSessionNote("");
    setSayError("");
    started.current = false;
    setDriving(false);
    setFrames([]);
  };

  const openConversation = async (row?: CreatorConversation): Promise<void> => {
    if (!bridge || running || starting) return;
    if (row && !openTaskId && row.id === sessionId) { setView("drive"); return; }
    setStarting(true);
    try {
      const saved = row ? await bridge.conversation?.(row.id) : undefined;
      if (row && !saved) return;
      if (started.current) await bridge.driveStop();
      started.current = false;
      setDriving(false);
      setFrames([]);
      setOpenTaskId(undefined);
      setSessionId(row?.id);
      setHistory(saved?.messages ?? []);
      setConversationWorkspace(saved?.workspace ?? "");
      setSayError("");
      setView("drive");
    } catch (cause) { setSayError(String(cause)); setView("drive"); }
    finally { setStarting(false); }
  };

  const startWorker = async (): Promise<void> => {
    if (!bridge) return;
    try {
      const result = await bridge.startWorker();
      setSnapshot(result.snapshot);
      if (!result.started && result.reason === "launch-agent") setError("执行器由 LaunchAgent 托管，无需手动启动");
    } catch (cause) { setError(String((cause as Error).message || cause)); }
  };

  const policyDialog = useRef<HTMLDialogElement>(null);
  const [policy, setPolicy] = useState<{ path: string; text: string }>();
  const [policyText, setPolicyText] = useState("");
  const [policyError, setPolicyError] = useState("");
  const [policySaving, setPolicySaving] = useState(false);
  const openPolicy = useCallback(async () => {
    if (!bridge || policyDialog.current?.open) return;
    setPolicy(undefined);
    setPolicyError("");
    policyDialog.current?.showModal();
    try {
      const file = await bridge.openPolicy();
      setPolicy(file);
      setPolicyText(file.text);
    } catch (error) { setPolicyError(String(error)); }
  }, [bridge]);
  useEffect(() => bridge?.onShowPolicy?.(() => { void openPolicy(); }), [bridge, openPolicy]);

  if (!bridge) {
    return (
      <div className="creator empty-bridge">
        <h1>Creator</h1>
        <p>这是桌面端的界面。用 <code>npm run creator</code> 打开它。</p>
      </div>
    );
  }

  const count = { active: active.length, done: done.length, approvals: snapshot?.requests.length ?? 0 };
  const worker = snapshot?.worker;
  const queueTasks = tab === "active" ? active : tab === "done" ? done : [];
  const needle = taskQuery.trim().toLocaleLowerCase();
  const shown = queueTasks.filter(task => `${task.prompt} ${task.workspace}`.toLocaleLowerCase().includes(needle));
  const now = snapshot?.now ?? Date.now();

  return (
    <div className="creator">
      <dialog className="policy-editor" ref={policyDialog} aria-label="权限策略"
        onCancel={event => { if (policySaving) event.preventDefault(); }}>
        <h2>权限策略</h2>
        {policy && <>
          <p>{policy.path}</p>
          <textarea aria-label="权限策略 JSON" spellCheck={false} value={policyText}
            disabled={policySaving} onChange={event => setPolicyText(event.target.value)} />
        </>}
        {policyError && <p role="alert">{policyError}</p>}
        {!policy && !policyError && <p>正在读取…</p>}
        <div className="policy-actions">
          <button disabled={policySaving} onClick={() => policyDialog.current?.close()}>关闭</button>
          <button disabled={!policy || policySaving || policyText === policy.text} onClick={async () => {
            if (!policy) return;
            setPolicySaving(true);
            setPolicyError("");
            try {
              await bridge.savePolicy(policy.text, policyText);
              policyDialog.current?.close();
            } catch (error) { setPolicyError(String(error)); }
            finally { setPolicySaving(false); }
          }}>保存</button>
        </div>
      </dialog>
      {/* Left rail: brand, the two modes, then the queue and worker state. */}
      <aside className="side">
        <div className="side-top">
          <div className="brand">
            <img src="./creator-icon.png" alt="" />
            <span>Creator</span>
          </div>
          <button className="discover" onClick={() => { void bridge.openData(); }}>数据目录</button>
        </div>

        <button className="new-task" disabled={running || starting} onClick={() => { void openConversation(); }}>
          <PlusGlyph />新对话
        </button>

        <nav className="side-nav">
          <button data-view="drive" className={view === "drive" ? "on" : ""} onClick={() => { void openControl(); }}>
            <CursorGlyph />对话{running ? <b className="live">运行中</b> : null}
          </button>
          <button data-view="queue" className={view === "queue" || view === "task" ? "on" : ""} onClick={() => setView("queue")}>
            <ClockGlyph />任务记录{count.active ? <b>{count.active}</b> : null}
          </button>
          <button data-view="policy" onClick={() => { void openPolicy(); }}>
            <FileGlyph />权限策略
          </button>
          <button data-view="memory" className={memoryRows ? "on" : ""} onClick={() => { void openMemory(); }}>
            <ListGlyph />记忆
          </button>
        </nav>

        <div className="side-label">对话记录</div>
        <div className="side-list">
          {conversations.length ? conversations.map(row => (
            <button key={row.id} className={`side-task${sessionId === row.id ? " on" : ""}`}
              disabled={running || starting} title={row.workspace} onClick={() => { void openConversation(row); }}>
              <span className="title">{row.title}</span>
            </button>
          )) : <p className="side-empty">还没有对话</p>}
        </div>

        <label className="creator-model-picker">
          <span>对话模型</span>
          <select value={model} disabled={!models.length || running || starting || modelBusy}
            onChange={event => { void selectModel(event.target.value); }}>
            {!models.length && <option value="">正在读取模型…</option>}
            {models.map(option => <option key={option.id} value={option.id}>{option.name} · {option.id}</option>)}
          </select>
          {driving && currentModel && currentModel !== model && <small>运行中：{currentModel}</small>}
          {modelError && <small role="alert">{modelError}</small>}
        </label>

        {!!activeModel?.efforts?.length && <label className="creator-model-picker">
          <span>推理强度</span>
          <select value={activeModel.effort ?? ""} disabled={running || starting || modelBusy}
            onChange={event => {
              const effort = activeModel.efforts.find(level => level === event.target.value) ?? null;
              void selectModel(activeModel.id, effort);
            }}>
            <option value="">默认{activeModel.defaultEffort ? `（${activeModel.defaultEffort}）` : ""}</option>
            {activeModel.efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
          </select>
        </label>}

        <div className="side-label">空间</div>
        <button className="side-space" type="button" onClick={async () => { const picked = await bridge.pickWorkspace(); if (picked) setWorkspace(picked); }}>
          <FolderGlyph />
          <span>{workspace ? workspace.split(/[\\/]/u).at(-1) : "选择工作空间"}</span>
        </button>

        <div className="side-foot">
          <button className={`worker ${computer.enabled ? "busy" : worker?.running ? "idle" : "off"}`}
            disabled={computer.supported === false} title={computer.note} onClick={() => { void toggleComputer(!computer.enabled); }}>
            <span className="dot" />
            {computer.supported === false ? "电脑操控不可用" : computer.enabled ? "电脑操控已开启" : "电脑操控未开启"}
          </button>
          <div className="side-user">
            <span className="avatar">造</span>
            <span className="name">luban</span>
            <button className="ghost-icon" title="收起窗口" onClick={() => { void bridge.hide(); }}>⌄</button>
          </div>
        </div>
      </aside>

      <main className={`main${view === "drive" || view === "task" ? " locked" : ""}`}>
        {view === "task" && opened ? (
          <TaskDetail
            task={opened}
            now={now}
            items={taskItems}
            progress={progress}
            executionSwitch={executionSwitch}
            running={running}
            computer={computer}
            workspace={opened.workspace}
            sessionNote={sessionNote}
            starting={starting}
            error={taskError || sayError || (!computer.enabled ? computer.note ?? "" : "")}
            notice={taskNotice}
            bridge={bridge}
            onBack={() => setView("queue")}
            onSave={patch => {
              if (!bridge) return;
              setTaskNotice("");
              void bridge.edit(opened.id, patch).then(result => {
                setSnapshot(result.snapshot);
                setTaskNotice("已保存，按新内容重新排队");
              }).catch(cause => setTaskError(String((cause as Error).message || cause)));
            }}
            onRunNow={() => {
              if (!bridge) return;
              setTaskError("");
              void bridge.edit(opened.id, { runNow: true }).then(result => {
                setSnapshot(result.snapshot);
                setTaskNotice("已排到队首，执行器下一次检查就会开始");
                void startWorker();
              }).catch(cause => setTaskError(String((cause as Error).message || cause)));
            }}
            onCancel={() => {
              if (!bridge) return;
              void bridge.cancel(opened.id).then(setSnapshot).catch(cause => setTaskError(String((cause as Error).message || cause)));
            }}
            onSay={text => { void say(text); }}
            onStop={() => { void stop(); }}
            onAnswer={(id, allow) => { void bridge?.driveApprove(id, allow); }}
            onPickWorkspace={async () => {
              if (!bridge) return;
              const picked = await bridge.pickWorkspace();
              if (picked) {
                const result = await bridge.edit(opened.id, { workspace: picked });
                setSnapshot(result.snapshot);
                setTaskNotice("工作区已更换，下一轮在新目录里执行");
              }
            }}
            onOpenPolicy={() => { void openPolicy(); }}
          />
        ) : view === "drive" ? (
          <DrivePane
            progress={progress}
            name={snapshot?.name || "造物主"}
            executionSwitch={executionSwitch}
            autoApprove={autoApprove}
            voiceBar={<VoiceBar bridge={bridge} actions={{
              busy: running || starting || modelBusy,
              vision: activeModel?.vision === true, send: say, stop, autoApprove, setAutoApprove: changeAutoApprove,
            }} />}
            items={[...historyItems, ...items]}
            computer={computer}
            running={running}
            ready={driving}
            model={driving ? currentModel || model : ""}
            workspace={conversationWorkspace || workspace}
            onSay={text => { void say(text); }}
            onStop={() => { void stop(); }}
            onToggleComputer={on => { void toggleComputer(on); }}
            onPickWorkspace={async () => { const picked = await bridge.pickWorkspace(); if (picked && !started.current && !sessionId) setWorkspace(picked); }}
            onOpenPolicy={() => { void openPolicy(); }}
            onOpenTasks={() => setView("queue")}
            onAnswer={(id, allow) => { void bridge.driveApprove(id, allow); }}
            error={sayError}
          />
        ) : (
          <div className="pane compact task-dashboard">
            <header className="task-dashboard-head">
              <div>
                <h1>任务记录</h1>
                <p>任务只在你明确安排时创建：回对话里说一句「每天 9:00 提醒我…」或「5 分钟后提醒我下班」，我才会排进来。普通聊天不会建任务。</p>
              </div>
              <button className="worker-inline" disabled={worker?.running || worker?.launchAgent} onClick={() => { void startWorker(); }}>
                <span className={`dot ${worker?.running ? "idle" : "off"}`} />
                {worker?.running ? (worker.task ? "执行器正在运行任务" : "执行器待命") : worker?.launchAgent ? "系统托管" : "启动执行器"}
              </button>
            </header>

            {notice ? <p className="notice">{notice}</p> : null}

            <section className="queue">
              <div className="queue-head">
                <span>{tab === "active" ? "进行中" : tab === "done" ? "已完成" : "授权"}</span>
                <span className="count">{tab === "approvals" ? count.approvals : queueTasks.length}</span>
                <span className="segmented small">
                  {([["active", "进行中"], ["done", "已完成"], ["approvals", "授权"]] as Array<["active" | "done" | "approvals", string]>).map(([key, label]) => (
                    <button key={key} className={tab === key ? "on" : ""} aria-pressed={tab === key} onClick={() => setTab(key)}>{label}</button>
                  ))}
                </span>
              </div>
              {tab !== "approvals" && <input className="task-filter" type="search" aria-label="搜索任务"
                placeholder="搜索任务或工作区" value={taskQuery} onChange={event => setTaskQuery(event.target.value)} />}
              {tab === "approvals" ? (
                <>
                  <RememberedApprovals allowed={allowed} onForget={() => { void forgetApprovals(); }} />
                  {snapshot?.requests.length ? (
                    <>
                      {snapshot.requests.map(request => (
                        <article className="request" key={request.id}>
                          <p className="request-tool">{request.tool}</p>
                          <p className="request-reason">{request.reason}</p>
                          <pre>{JSON.stringify(request.args, null, 2)}</pre>
                          <p className="request-meta">{request.workspace} · {request.createdAt}</p>
                        </article>
                      ))}
                      <button className="wide" onClick={() => { void openPolicy(); }}>打开 permissions.json</button>
                    </>
                  ) : <p className="hint">没有待授权的调用。</p>}
                </>
              ) : shown.length ? (
                shown.map(task => (
                  <TaskRow key={task.id} task={task} now={now}
                    onOpen={open => { void openTask(open); }}
                    onCancel={id => { if (bridge) void bridge.cancel(id).then(setSnapshot); }} />
                ))
              ) : (
                <p className="hint">{needle ? "没有匹配的任务" : tab === "active"
                  ? "还没有任务。回对话里说一句「每天 9:00 提醒我…」，这里就会出现。"
                  : "还没有执行完的记录。任务跑完会把结论留在这里。"}</p>
              )}
            </section>

            <p className="disclaimer">内容由 AI 生成，请核实重要信息</p>
          </div>
        )}
      </main>

      {memoryRows ? (
        <Memory
          rows={memoryRows}
          onClose={() => setMemoryRows(undefined)}
          onClear={workspace => { void clearMemory(workspace); }}
        />
      ) : null}

      {(error || notice) ? <p className={`toast${error ? " bad" : ""}`} role={error ? "alert" : "status"}>{error || notice}</p> : null}
    </div>
  );
}

/* Inline glyphs: 1.2px strokes at 14px keep the rail crisp without an icon font. */
function PlusGlyph(): React.ReactElement {
  return <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;
}
function ShieldGlyph(): React.ReactElement {
  return <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M8 2.4l4.6 1.7v4.1c0 2.6-1.9 4.4-4.6 5.4-2.7-1-4.6-2.8-4.6-5.4V4.1z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /></svg>;
}
function FileGlyph(): React.ReactElement {
  return <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M4 2.6h5l3 3v7.8H4z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /><path d="M9 2.8v3h3" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>;
}
function FolderGlyph(): React.ReactElement {
  return <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M1.9 4.4c0-.5.4-.9.9-.9h3c.3 0 .6.1.8.35l.6.75h5.9c.5 0 .9.4.9.9v6.2c0 .5-.4.9-.9.9H2.8c-.5 0-.9-.4-.9-.9z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /></svg>;
}
function ClockGlyph(): React.ReactElement {
  return <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M8 4.8V8l2.2 1.6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>;
}
function ListGlyph(): React.ReactElement {
  return <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M3 4.4h10M3 8h10M3 11.6h6.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>;
}
function CursorGlyph(): React.ReactElement {
  return <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M4.2 2.6l6.4 6.1-3.3.5L9 12.9l-1.5.8-1.6-3.6-2.5 2z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /></svg>;
}
function ArrowGlyph(): React.ReactElement {
  return <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 12.4V4M4.3 7.4L8 3.7l3.7 3.7" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

const root = typeof document === "undefined" ? null : document.getElementById("root");
if (root) createRoot(root).render(window.creatorProgress ? <ProgressPanel panel={window.creatorProgress} /> : <App />);
