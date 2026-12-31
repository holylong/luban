import type { ApprovalView, MeshJob, QuestionView, SessionSummary } from "./types";

type Prompt = ApprovalView | QuestionView;

export interface PendingRun {
  jobId: string;
  conversationId: string;
  /** The owner uses a private job store. Open the saved session instead. */
  sessionOnly?: boolean;
  /** The same directory has a different project id here. Answer in place. */
  promptOnly?: QuestionView[];
  title: string;
  questions: number;
  approvals: number;
  createdAt: number;
}

export function pendingLabel(run: PendingRun): string {
  const count = (label: string, n: number) => n > 1 ? `${label} ${n}` : n ? label : "";
  return [count("待选择", run.questions), count("待审批", run.approvals)].filter(Boolean).join(" · ");
}

/** A phone can submit to a terminal with its own jobs directory. The broker
 * supplies the project/session even when /jobs cannot serve that id. Never
 * infer the destination of an approval or a bare, unknown job id. */
export function workbenchPrompts(jobs: MeshJob[], sessions: SessionSummary[], project: string, selectedId: string | undefined,
  questions: QuestionView[], approvals: ApprovalView[], activeSessionId?: string) {
  const runs = new Map<string, PendingRun>();
  const selected = jobs.find(row => row.id === selectedId);
  const inProject = !selected || selected.project_id === project;
  const add = (item: Prompt, kind: "questions" | "approvals"): void => {
    const job = jobs.find(row => row.id === item.job_id);
    const question = "question" in item ? item : undefined;
    // Only a workspace-scoped backend can vouch for an alias. Its session
    // lives under the owner's project, so don't open or continue a local one.
    if (project && question?.workspace_project === project && question.project_id && question.project_id !== project
      && question.session_id && question.session_id !== item.job_id) {
      const run: PendingRun = runs.get(item.job_id) ?? {
        jobId: item.job_id, conversationId: item.job_id, title: `手机/网页任务 · ${question.project_id} · ${item.job_id}`,
        promptOnly: [], questions: 0, approvals: 0, createdAt: item.created_at,
      };
      run.promptOnly?.push(question);
      run.questions++;
      run.createdAt = Math.min(run.createdAt, item.created_at);
      runs.set(item.job_id, run);
      return;
    }
    if ((job && job.project_id !== project) || (question?.project_id && question.project_id !== project)) return;
    if (!job && (!question?.session_id || question.project_id !== project || question.session_id === item.job_id)) return;
    let run = runs.get(item.job_id);
    if (!run) {
      const conversationId = job?.session_id || question?.session_id || item.job_id;
      const session = sessions.find(row => row.id === conversationId && row.project === project);
      run = { jobId: item.job_id, conversationId, ...(!job && { sessionOnly: true }),
        title: session?.title || job?.title || job?.instruction || `手机/网页任务 · ${item.job_id}`,
        questions: 0, approvals: 0, createdAt: item.created_at };
      runs.set(item.job_id, run);
    }
    run[kind]++;
    run.createdAt = Math.min(run.createdAt, item.created_at);
  };
  for (const item of questions) add(item, "questions");
  for (const item of approvals) add(item, "approvals");
  return {
    questions: questions.filter(item => {
      if (item.project_id && item.project_id !== project) return false;
      if (item.job_id === selectedId) return inProject;
      const run = runs.get(item.job_id);
      return run && (run.sessionOnly || !selectedId) && run.conversationId === activeSessionId;
    }),
    approvals: approvals.filter(item => inProject && item.job_id === selectedId),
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
      // The prompt is immutable but its session routing may arrive later.
      if (next.length === rows.length && next.every((item, i) => {
        const prev = rows[i]!;
        if (item.id !== prev.id || item.job_id !== prev.job_id) return false;
        return !("question" in item) || ("question" in prev && item.session_id === prev.session_id
          && item.project_id === prev.project_id && item.workspace_project === prev.workspace_project);
      })) return;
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
