import type { ApprovalView, MeshJob, QuestionView, SessionSummary } from "./types";

type Prompt = ApprovalView | QuestionView;

export interface PendingRun {
  jobId: string;
  conversationId: string;
  title: string;
  questions: number;
  approvals: number;
  createdAt: number;
}

/** Only the selected run can present the actual controls. Background notices
 * carry no question text or tool arguments, and only name known project jobs. */
export function workbenchPrompts(jobs: MeshJob[], sessions: SessionSummary[], project: string, selectedId: string | undefined,
  questions: QuestionView[], approvals: ApprovalView[]) {
  const runs = new Map<string, PendingRun>();
  const add = (item: Prompt, kind: "questions" | "approvals"): void => {
    let run = runs.get(item.job_id);
    if (!run) {
      const job = jobs.find(row => row.id === item.job_id && row.project_id === project);
      if (!job) return;
      const conversationId = job.session_id || job.id;
      const session = sessions.find(row => row.id === conversationId && row.project === project);
      run = { jobId: job.id, conversationId, title: session?.title || job.title || job.instruction || job.id,
        questions: 0, approvals: 0, createdAt: item.created_at };
      runs.set(job.id, run);
    }
    run[kind]++;
    run.createdAt = Math.min(run.createdAt, item.created_at);
  };
  for (const item of questions) add(item, "questions");
  for (const item of approvals) add(item, "approvals");
  return {
    questions: questions.filter(item => item.job_id === selectedId),
    approvals: approvals.filter(item => item.job_id === selectedId),
    pending: [...runs.values()].sort((a, b) => a.createdAt - b.createdAt),
  };
}

/** One independent reader per broker, not one pair per conversation. A local
 * decision invalidates reads already in flight, without retaining answered IDs. */
export function pollPrompts<T extends Prompt>(read: (job: undefined, signal: AbortSignal) => Promise<T[]>,
  publish: (rows: T[]) => void) {
  let request: AbortController | undefined;
  let rows: T[] = [];
  const tick = async (): Promise<void> => {
    if (request) return;
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const next = await read(undefined, controller.signal);
      if (controller.signal.aborted || !Array.isArray(next)) return;
      // Requests are immutable. An idle poll need not rerender the workbench.
      if (next.length === rows.length && next.every((item, i) => item.id === rows[i]!.id && item.job_id === rows[i]!.job_id)) return;
      rows = next;
      publish(rows);
    } catch { /* Keep the last good list until a successful refresh. */ }
    finally {
      clearTimeout(timeout);
      request = undefined;
    }
  };
  void tick();
  const timer = setInterval(tick, 1500);
  return {
    remove(id: string) {
      request?.abort();
      rows = rows.filter(item => item.id !== id);
      publish(rows);
    },
    stop() { clearInterval(timer); request?.abort(); },
  };
}
