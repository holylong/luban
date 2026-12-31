import type { JobStreamRecord, MeshJob, SessionDetail, SessionSummary } from "./types";
import type { PendingRun } from "./workbench-prompts";

const RUNNING = new Set<MeshJob["status"]>(["queued", "pending", "working"]);

/**
 * Pick the local phone/web job the desktop should open next.
 *
 * The desktop has one transcript column, so it follows a new local run only
 * while the operator is not already busy with another run. Jobs already
 * followed are skipped so clicking an older conversation does not bounce back
 * to the same task on every poll.
 */
export function nextFollowableLocalJob(
  jobs: MeshJob[],
  nodeName: string | undefined,
  current: MeshJob | undefined,
  followed: ReadonlySet<string>,
  project?: string,
): MeshJob | undefined {
  if (!nodeName || (current && RUNNING.has(current.status))) return undefined;
  return jobs
    .filter(job => job.source === nodeName && job.target === nodeName && RUNNING.has(job.status)
      && (!project || job.project_id === project) && !followed.has(job.id))
    .sort((left, right) => right.created_at - left.created_at)[0];
}

/** A CLI continuation has no job. Once it advances the saved transcript beyond
 * a finished round, replaying that round would hide (or repeat) newer turns.
 * Use the commit time even for identical questions. Title changes do not bump it. */
export function sessionReplacesReplay(session?: SessionDetail, job?: MeshJob, events?: JobStreamRecord[]): boolean {
  if (!session || !job || job.session_id !== session.id || RUNNING.has(job.status)) return false;
  if (session.project && job.project_id && session.project !== job.project_id) return false;
  const saved = Date.parse(session.updatedAt) / 1000;
  if (saved < job.created_at) return false;
  if (saved > (job.done_at ?? job.updated_at)) return true;
  // Older records can lack a precise finish time. Never cut off a later
  // question, even if it was a supplement no longer in the event buffer.
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const last = messages.findLastIndex(message => message.role === "user" && message.name !== "output-limit"
    && !/^resume-\d+$/u.test(message.name ?? ""));
  // A mid-run supplement still present in the replay belongs to this job.
  return last >= 0 && messages[last]!.content !== job.instruction
    && !events?.some(({ event }) => event.kind === "input" && event.text === messages[last]!.content)
    && messages.some((message, index) => index < last && message.role === "user" && message.content === job.instruction);
}

/** Keep the current round in the live timeline, not twice in the saved history. */
export function historyBeforeRun(session: SessionDetail, job?: MeshJob, events?: JobStreamRecord[]): SessionDetail {
  if (!job || job.session_id !== session.id || (session.project && job.project_id && session.project !== job.project_id)
    || Date.parse(session.updatedAt) / 1000 < job.created_at || sessionReplacesReplay(session, job, events)) return session;
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const start = messages.findLastIndex(message => message.role === "user" && message.content === job.instruction);
  return start < 0 ? session : { ...session, messages: messages.slice(0, start) };
}

/** Resolve the round from the overview, before any network I/O. */
export function latestSessionJob(jobs: MeshJob[], project: string, sessionId: string): MeshJob | undefined {
  let latest: MeshJob | undefined;
  for (const job of jobs) {
    if (job.project_id !== project || job.session_id !== sessionId) continue;
    if (!latest || job.created_at > latest.created_at) latest = job;
  }
  return latest;
}

/** One navigation entry per conversation, even when many execution rounds exist. */
export function conversationEntries(sessions: SessionSummary[], jobs: MeshJob[], project: string) {
  const entries = sessions.filter(session => !session.project || session.project === project)
    .map(session => ({ id: session.id, title: session.title, sessionId: session.id, job: undefined as MeshJob | undefined }));
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  for (const job of [...jobs].sort((a, b) => b.created_at - a.created_at)) {
    if (job.project_id !== project) continue;
    const id = job.session_id || job.id;
    const existing = byId.get(id);
    if (existing) { if (!existing.job) existing.job = job; }
    else {
      const entry = { id, title: job.title || job.instruction, sessionId: job.session_id || "", job };
      byId.set(id, entry);
      entries.push(entry);
    }
  }
  return entries;
}

/** Both desktop surfaces use the same project boundary, recency and filters.
 * A pending prompt may belong to an older round: keep its exact destination. */
export function conversationRows(sessions: SessionSummary[], jobs: MeshJob[], project: string, pending: PendingRun[]) {
  const times = new Map(sessions.filter(s => !s.project || s.project === project).map(s => [s.id, Date.parse(s.updatedAt)]));
  const waiters = new Map([...pending].reverse().map(run => [run.conversationId, run]));
  const entries = conversationEntries(sessions, jobs, project);
  // A phone question can arrive before the picker poll, or outside its 60-row page.
  for (const [id, run] of waiters) {
    if ((run.sessionOnly || run.promptOnly) && !entries.some(item => item.id === id)) {
      entries.push({ id, sessionId: run.sessionOnly ? id : "", title: run.title, job: undefined });
    }
  }
  return entries.map(item => ({ ...item,
    time: Math.max(times.get(item.id) || 0, (item.job?.updated_at || 0) * 1000, (waiters.get(item.id)?.createdAt || 0) * 1000),
    active: Boolean(waiters.get(item.id)?.sessionOnly || waiters.get(item.id)?.promptOnly || (item.job && RUNNING.has(item.job.status))),
    waiting: waiters.get(item.id),
  })).sort((a, b) => b.time - a.time);
}

export const conversationFilters = ["全部会话", "进行中", "待处理"] as const;
export type ConversationFilter = typeof conversationFilters[number];

export function filterConversations(rows: ReturnType<typeof conversationRows>, filter: ConversationFilter, query: string) {
  const term = query.trim().toLowerCase();
  return rows.filter(item => (filter === "全部会话" || (filter === "进行中" ? item.active : item.waiting))
    && (!term || `${item.title} ${item.job?.instruction ?? ""}`.toLowerCase().includes(term)));
}
