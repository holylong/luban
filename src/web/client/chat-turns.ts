import { historyBeforeRun, sessionReplacesReplay } from "./desktop-conversation";
import { deriveTimeline, withOutcome } from "./timeline";
import type { JobStreamRecord, MeshJob, SessionDetail, TimelineItem } from "./types";

type VisibleItem = Exclude<TimelineItem, { kind: "thinking" }>;
export interface ChatTurn {
  question: Extract<VisibleItem, { kind: "user" }>;
  trace: VisibleItem[];
  answer?: Extract<VisibleItem, { kind: "assistant" | "result" }>;
  status?: MeshJob["status"];
  duration?: number;
}

/** A turn ends at the final assistant message, not at each intermediate tool call. */
function group(rows: TimelineItem[], job?: MeshJob): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const row of rows) {
    if (row.kind === "user") { turns.push({ question: row, trace: [] }); continue; }
    const turn = turns.at(-1);
    if (!turn || row.kind === "thinking") continue;
    if (row.kind === "result" || row.kind === "assistant") {
      if (turn.answer) turn.trace.push(turn.answer);
      turn.answer = row;
    } else turn.trace.push(row);
  }
  const last = turns.at(-1);
  if (last && job) {
    last.status = job.status;
    if (job.done_at) last.duration = Math.max(0, Math.round(job.done_at - job.created_at));
  }
  return turns;
}

/** Saved messages do not contain reasoning, raw arguments or timestamps. Keep
 * the original offsets as keys, and use job times only for matched questions. */
export function savedTurns(session: SessionDetail, jobs: MeshJob[]): ChatTurn[] {
  const rows: TimelineItem[] = [];
  const edits = new Map(session.edits?.map(edit => [edit.id, edit]));
  const rounds = jobs.filter(job => job.project_id === session.project && job.session_id === session.id)
    .sort((a, b) => a.created_at - b.created_at);
  let round: MeshJob | undefined;
  session.messages.forEach((message, index) => {
    const { role, content: text, name } = message;
    const id = `${session.id}-${index}`;
    if (role === "user" && name !== "output-limit" && !/^resume-\d+$/u.test(name ?? "")) {
      const found = rounds.findIndex(item => item.instruction === text);
      round = found < 0 ? undefined : rounds.splice(found, 1)[0];
      rows.push({ kind: "user", id: round ? `${round.id}-user` : id, text, at: round?.created_at ?? 0, imageNames: message.images?.map(image => image.path) });
    } else if (role === "assistant" && text && !message.tool_calls?.length) {
      rows.push({ kind: "assistant", id, text, at: round?.done_at ?? 0 });
    } else if (role === "tool") {
      const edit = message.tool_call_id ? edits.get(message.tool_call_id) : undefined;
      rows.push({ kind: "tool", id, at: 0, run: { name: name || edit?.name || "工具", callId: message.tool_call_id || id,
        args: {}, summary: "", preview: text, editPreview: message.editPreview || edit?.preview,
        seq: index, status: text.startsWith("TOOL ERROR") ? "failed" : "done" } });
    }
  });
  return group(rows);
}

export function chatTurns(session: SessionDetail | undefined, jobs: MeshJob[], job: MeshJob | undefined, events: JobStreamRecord[]): ChatTurn[] {
  if (!job || sessionReplacesReplay(session, job, events)) return session ? savedTurns(session, jobs) : [];
  const history = session && historyBeforeRun(session, job, events);
  // A restart clears the replay and a long execution evicts the oldest frames.
  // Neither should discard follow-ups or inline edits from the saved transcript.
  if (session && history !== session && job.status === "done" && (!events.length || events[0]!.seq > 1)) {
    const all = savedTurns(session, jobs);
    const last = all.at(-1);
    if (last?.answer) {
      last.status = job.status;
      if (job.done_at) last.duration = Math.max(0, Math.round(job.done_at - job.created_at));
      return all;
    }
  }
  const live = group(withOutcome(deriveTimeline(job, events), job), job);
  return [...(history ? savedTurns(history, jobs) : []), ...live];
}

export function chatText(turns: ChatTurn[]): string {
  return turns.map(({ question, answer }) => `**我**\n\n${question.text}\n\n**luban**\n\n${answer?.text ?? ""}`).join("\n\n---\n\n");
}
