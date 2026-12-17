import type { JobStreamRecord, MeshJob, TimelineItem, ToolRun } from "./types";

/** Event replay makes fresh row objects. Compare their visible data so completed
 * rows can keep their DOM, code tokens and local expansion state on each delta. */
export function sameTimelineItem(left: TimelineItem, right: TimelineItem): boolean {
  if (left === right) return true;
  if (left.kind !== right.kind || left.id !== right.id || left.at !== right.at) return false;
  if (left.kind === "tool" && right.kind === "tool") {
    const a = left.run, b = right.run;
    return a.callId === b.callId && a.name === b.name && a.args === b.args && a.summary === b.summary
      && a.status === b.status && a.elapsedMs === b.elapsedMs && a.preview === b.preview
      && a.editPreview === b.editPreview && a.seq === b.seq;
  }
  if (!("text" in left) || !("text" in right) || left.text !== right.text) return false;
  if (left.kind === "user" && right.kind === "user") return left.mode === right.mode && left.jobId === right.jobId && left.steer === right.steer
    && left.imageNames?.join("\n") === right.imageNames?.join("\n");
  if (left.kind === "result" && right.kind === "result") return left.status === right.status;
  if (left.kind === "assistant" && right.kind === "assistant") return left.streaming === right.streaming;
  return true;
}

/** Two frames carry the same thought when only whitespace differs. */
const squeezeText = (value: string): string => value.replace(/\s+/gu, "");

/**
 * Project a job's structured event stream onto transcript rows.
 *
 * The server keeps a bounded per-job event buffer, so this replays from the
 * first retained event. When the buffer has been trimmed the caller still has
 * the durable job record (`logs`, `result`), which supplies the opening
 * instruction and the final answer, and the replay simply starts mid-task.
 */
export function deriveTimeline(job: Pick<MeshJob, "id" | "instruction" | "created_at" | "mode" | "images">, events: JobStreamRecord[]): TimelineItem[] {
  const items: TimelineItem[] = [{
    kind: "user",
    id: `${job.id}-user`,
    text: job.instruction,
    imageNames: job.images?.map(image => image.path),
    at: job.created_at,
    jobId: job.id,
    mode: job.mode,
  }];
  const toolPositions = new Map<string, number>();
  let assistant: { id: string; text: string; at: number } | undefined;
  let thinking: Extract<TimelineItem, { kind: "thinking" }> | undefined;

  const flushAssistant = (): void => {
    if (!assistant || !assistant.text) { assistant = undefined; return; }
    items.push({ kind: "assistant", id: assistant.id, text: assistant.text, at: assistant.at });
    assistant = undefined;
  };

  for (const record of events) {
    const event = record.event;
    if (event.kind !== "thinking") thinking = undefined;
    switch (event.kind) {
      case "thinking":
        flushAssistant();
        if (!thinking) {
          // A `thought` record repeats the full reasoning a stream already
          // delivered - and the stream's copy is collapsed into one block a
          // `usage` or `model-call` frame may have just closed. Same text back
          // to back is the same thought, not a second one.
          const previous = items.at(-1);
          if (previous?.kind === "thinking" && squeezeText(previous.text) === squeezeText(event.text)) {
            thinking = previous;
            break;
          }
          thinking = { kind: "thinking", id: `think-${record.seq}`, text: "", at: record.at };
          items.push(thinking);
        }
        thinking.text += event.text;
        break;
      case "status":
        flushAssistant();
        // Live phase labels are what the working indicator is derived from, not
        // transcript rows. Once per step they pushed one identical bubble per
        // step into the console, exactly as they did in the terminal.
        if (!event.progress) items.push({ kind: "status", id: `status-${record.seq}`, text: event.text, at: record.at });
        break;
      case "delta": {
        // Consecutive deltas belong to one assistant bubble; a tool call or a
        // new status closes it so ordering in the transcript stays truthful.
        if (!assistant) assistant = { id: `assistant-${record.seq}`, text: "", at: record.at };
        assistant.text += event.text;
        break;
      }
      case "tool-start": {
        flushAssistant();
        const run: ToolRun = {
          callId: event.callId, name: event.name, args: event.args, summary: event.summary,
          status: "running", seq: record.seq,
        };
        toolPositions.set(event.callId, items.length);
        items.push({ kind: "tool", id: `tool-${event.callId}`, run, at: record.at });
        break;
      }
      case "tool-end": {
        flushAssistant();
        const index = toolPositions.get(event.callId) ?? items.length;
        const row = items[index];
        const existing = row?.kind === "tool" ? row.run : undefined;
        const run: ToolRun = existing
          ? { ...existing, status: event.ok ? "done" : "failed", elapsedMs: event.elapsedMs, preview: event.preview, editPreview: event.editPreview }
          : { callId: event.callId, name: event.name, args: {}, summary: event.name, status: event.ok ? "done" : "failed", elapsedMs: event.elapsedMs, preview: event.preview, editPreview: event.editPreview, seq: record.seq };
        toolPositions.set(event.callId, index);
        items[index] = { kind: "tool", id: `tool-${event.callId}`, run, at: record.at };
        break;
      }
      case "input":
        // A follow-up line the running agent accepted. It sits where it was
        // typed, so the transcript shows the model was told mid-task instead of
        // pretending the sentence only arrived after the run ended.
        flushAssistant();
        thinking = undefined;
        items.push({ kind: "user", id: `input-${event.id}`, text: event.text, at: record.at, steer: true, imageNames: event.imageNames });
        break;
      case "error":
        flushAssistant();
        items.push({ kind: "error", id: `error-${record.seq}`, text: event.text, at: record.at });
        break;
      case "usage":
        break;
      case "model-call":
        // Not a transcript row: it is what the live indicator is derived from.
        break;
      default:
        break;
    }
  }
  flushAssistant();
  return items;
}

/** Seconds of silence after which the console calls a round trip stalled. */
export const STALL_SECONDS = 25;

export interface LiveProgress {
  /** Phase name, matching the wording of the terminal's working line. */
  label: string;
  /** Newest reasoning or answer line, or the running tool's summary. */
  detail: string;
  /** Seconds spent in the current step. */
  seconds: number;
  /** Seconds since the job produced anything at all. */
  silentSeconds: number;
  stalled: boolean;
}

/** Last non-empty line of a streamed buffer, for the one-line detail. */
function tailLine(text: string): string {
  const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? "").slice(-160);
}

/**
 * What the running job is doing, reconstructed from the tail of the event
 * buffer.
 *
 * The terminal derives this from live callbacks; the console only sees the
 * event stream. Without it a request that never comes back is indistinguishable
 * from an agent that is thinking hard — and the idle timeout is ten minutes, so
 * that state can last a long time.
 */
export function liveProgress(events: JobStreamRecord[], now = Date.now() / 1000): LiveProgress | null {
  const last = events[events.length - 1];
  if (!last) return null;
  const newest = last.event.kind;
  const label = newest === "thinking" ? "推理中"
    : newest === "delta" ? "生成回复"
      : newest === "tool-start" ? "执行工具"
        : "等待模型响应";
  // Walk back to the start of this step, collecting the prose it produced so
  // the detail is a real line instead of the last couple of streamed characters.
  let phaseAt = last.at;
  let toolDetail = "";
  const fragments: string[] = [];
  const reasoning: string[] = [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const record = events[index];
    const kind = record.event.kind;
    if (kind === "model-call" || kind === "tool-start") {
      phaseAt = record.at;
      if (record.event.kind === "tool-start") toolDetail = record.event.summary;
      break;
    }
    if (kind === "delta" && fragments.length < 200) fragments.push(record.event.text);
    if (kind === "thinking" && reasoning.length < 200) reasoning.push(record.event.text);
  }
  const seconds = Math.max(0, Math.round(now - phaseAt));
  const silentSeconds = Math.max(0, Math.round(now - last.at));
  // Reasoning is streamed too, so the line can show what the model is actually
  // working through instead of a fixed "正在推理…" for minutes on end.
  const detail = (newest === "thinking" ? tailLine([...reasoning].reverse().join("")) : "") || toolDetail
    || tailLine([...fragments].reverse().join(""))
    || (newest === "thinking" ? "正在推理…" : newest === "delta" ? "正在生成回复…" : "等待下一步…");
  return {
    label, detail, seconds, silentSeconds,
    stalled: newest !== "tool-start" && silentSeconds >= STALL_SECONDS,
  };
}

/** Append the job outcome after the event-derived rows. */
export function withOutcome(items: TimelineItem[], job: MeshJob): TimelineItem[] {
  const active = ["queued", "pending", "working"].includes(job.status);
  if (active) return items;
  if (job.status === "cancelled") {
    return [...items, { kind: "result", id: `${job.id}-result`, text: job.error || "任务已取消", at: job.done_at ?? job.updated_at, status: job.status }];
  }
  if (job.status === "failed") {
    return [...items, { kind: "result", id: `${job.id}-result`, text: job.error || "任务失败", at: job.done_at ?? job.updated_at, status: job.status }];
  }
  // A paused job keeps its partial summary: it is what the user resumes from.
  const text = job.result || (job.status === "paused" ? "已达到步数上限，可继续执行。" : "");
  if (!text) return items;
  const result: TimelineItem = { kind: "result", id: `${job.id}-result`, text, at: job.done_at ?? job.updated_at, status: job.status };
  // The stream has already shown the answer as assistant deltas. Once the
  // durable job result arrives, replace that identical bubble with the final
  // result card instead of rendering the same answer twice.
  const lastAssistant = items.findLastIndex(item => item.kind === "assistant");
  if (lastAssistant >= 0 && items[lastAssistant]!.kind === "assistant"
    && items[lastAssistant]!.text.trim() === text.trim()) {
    return [...items.slice(0, lastAssistant), ...items.slice(lastAssistant + 1), result];
  }
  return [...items, result];
}

const EDIT_TOOLS = /^(edit_file|write_file|apply_patch)$/u;

export function isEditRun(run: ToolRun): boolean {
  return EDIT_TOOLS.test(run.name) && Boolean(run.editPreview);
}

// The record format is owned by the runtime; re-exported here so browser
// components keep one import site while the parser stays single-sourced.
export { editDisplayRows, editPairText, editRecordStats, editRecordTitle, parseEditRecord } from "../../core/edit-preview";
export type { EditCell, EditDisplayRow, EditRecordRow, EditRecordStats } from "../../core/edit-preview";

/** Human label for a tool call, matching the terminal surface. */
export const TOOL_LABELS: Record<string, string> = {
  bash: "Shell", read_file: "Read", edit_file: "Edit", write_file: "Write", apply_patch: "Patch",
  grep_files: "Search", glob_files: "Glob", list_dir: "List", web_fetch: "Fetch",
  read_image: "Image", delegate_task: "Delegate", update_plan: "Plan", read_plan: "Plan",
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] || name;
}

export function formatDuration(ms?: number): string {
  if (ms === undefined) return "";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function formatClock(seconds?: number | null): string {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function relativeTime(seconds?: number | null): string {
  if (!seconds) return "";
  const delta = Math.max(0, Date.now() / 1000 - seconds);
  if (delta < 60) return `${Math.floor(delta)}s`;
  if (delta < 3600) return `${Math.floor(delta / 60)}m`;
  if (delta < 86_400) return `${Math.floor(delta / 3600)}h`;
  return `${Math.floor(delta / 86_400)}d`;
}

export const STATUS_LABELS: Record<string, string> = {
  queued: "排队中", pending: "等待中", working: "执行中", paused: "已暂停",
  done: "已完成", failed: "失败", cancelled: "已取消",
};

/**
 * 极简模式: keep only the question and the conclusion.
 *
 * Everything that is process — tool cards, thinking, status labels — is dropped
 * from the transcript, and so is a reply that a later step superseded (narration
 * before a tool call is not the answer). The events are untouched, so turning
 * the switch back on restores the full record of the same run.
 */
export function conciseTimeline(items: TimelineItem[]): TimelineItem[] {
  const kept: TimelineItem[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (item.kind === "tool" || item.kind === "thinking" || item.kind === "status") continue;
    if (item.kind === "assistant") {
      // The run continues past this bubble, so it was only narration between steps.
      const later = items.slice(index + 1).some(other =>
        other.kind === "tool" || other.kind === "assistant" || other.kind === "thinking");
      if (later) continue;
    }
    kept.push(item);
  }
  return kept;
}

/** The single updating line 极简模式 keeps while a run is in flight. */
export interface ConciseLive {
  /** Short phase name, matching the terminal's working line. */
  label: string;
  /** Newest reasoning line, the running tool, or the phase label. */
  detail: string;
  /** Seconds on this row. */
  seconds: number;
}

/**
 * What 极简模式 shows while it hides the process rows.
 *
 * 极简 drops tool cards, thinking and status labels from the transcript, so
 * without a live line the panel looks frozen for minutes even though the agent
 * is streaming reasoning and calling tools the whole time. The newest process
 * row is therefore projected onto one line that refreshes with every event:
 * the reasoning tail while it thinks, then the tool it runs, then the wait for
 * the next step. A finished answer or result is already in the transcript, so
 * the line disappears once the tail is real content rather than process.
 */
export function conciseLiveLine(items: TimelineItem[], now = Date.now() / 1000): ConciseLive | undefined {
  const last = items[items.length - 1];
  if (!last) return undefined;
  if (last.kind !== "thinking" && last.kind !== "tool" && last.kind !== "status" && last.kind !== "error") return undefined;
  const seconds = Math.max(0, Math.round(now - last.at));
  switch (last.kind) {
    case "thinking":
      return { label: "推理中", detail: tailLine(last.text) || "正在思考…", seconds };
    case "status":
      return { label: "进展", detail: last.text, seconds };
    case "error":
      return { label: "出错", detail: tailLine(last.text) || last.text, seconds };
    default: {
      const run = last.run;
      // `summary` is already the display string the tool card shows
      // ("Shell · npm run build"); prefixing the label again read as a stutter.
      const detail = run.summary || toolLabel(run.name);
      if (run.status === "failed") return { label: "工具失败", detail, seconds };
      if (run.status === "running") return { label: "执行工具", detail, seconds };
      // The tool is done but nothing streamed yet: the model is thinking about
      // the result, which is what the terminal's live line calls waiting.
      return { label: seconds >= 3 ? "等待模型响应" : "工具完成", detail, seconds };
    }
  }
}
