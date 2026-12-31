import type { MeshJob, NodeInfo, SessionDetail, SessionSummary } from "./types";
import { restoredTaskMode, taskMode } from "./workbench-sessions";

export type MobileTaskMode = "personal" | "edits" | "agent" | "read";

/** Follow only an advertised phone profile. Older nodes and private Desktop
 * listeners must not interpret a phone's default as a Desktop shell grant. */
export function mobileTaskMode(choice: MobileTaskMode, node?: Pick<NodeInfo, "personal_permission" | "desktop_permissions">,
  job?: Pick<MeshJob, "mode">, session?: Pick<SessionDetail, "webMode" | "mode">) {
  if (choice !== "personal") return choice;
  const restricted = restoredTaskMode(session?.webMode, session?.mode) ?? restoredTaskMode(job?.mode);
  return taskMode(restricted, Boolean(node?.personal_permission && !node.desktop_permissions));
}

type PromptTarget =
  | { kind: "submit" }
  | { kind: "steer"; jobId: string }
  | { kind: "wait"; message: string };

/** A live conversation must never fall through to a second POST /api/jobs.
 * Only the owner of the turn can accept input, not the latest job in a list. */
export function mobilePromptTarget(job?: Pick<MeshJob, "id" | "status" | "accepts_input">, live?: SessionDetail["live"]): PromptTarget {
  if (job?.status === "working") return job.id && job.accepts_input !== false
    ? { kind: "steer", jobId: job.id } : { kind: "wait", message: "当前节点暂时无法接收补充" };
  if (job?.status === "queued" || job?.status === "pending") {
    return { kind: "wait", message: "任务开始后即可补充指令" };
  }
  if (live?.running) return live.jobId ? { kind: "steer", jobId: live.jobId }
    : { kind: "wait", message: "会话正在执行，暂不能从这里补充" };
  return { kind: "submit" };
}

/** A conversation the next instruction must be appended to. */
export interface Continuation {
  id: string;
  title: string;
  /** A job's session is stored under the job's project, not the phone's pick. */
  project?: string;
}

export interface ContinuationInput {
  /** The session the reader opened; it owns the transcript on screen. */
  picked?: Pick<SessionSummary, "id" | "title" | "project">;
  /** The job in the live view; its session is the conversation it belongs to. */
  job?: Pick<MeshJob, "session_id" | "title" | "project_id">;
  /** Newest first, as `/api/sessions` returns them; may not know the job's session yet. */
  sessions: SessionSummary[];
}

/**
 * Which conversation the next instruction appends to.
 *
 * Opening a session and sending one instruction used to clear the session
 * pointer, so the second instruction silently started a new conversation and
 * the phone showed two sessions where the reader meant one. The job that
 * carries the first turn already knows its session, so a follow-up sent while
 * that job is on screen has to stay in it.
 */
export function continuationForPrompt({ picked, job, sessions }: ContinuationInput): Continuation | undefined {
  // The session names its own project: the phone's current workspace can be
  // another one, and a continuation that inherits it would run in the wrong
  // directory while appending to this conversation.
  if (picked) {
    return { id: picked.id, title: picked.title, ...(picked.project ? { project: picked.project } : {}) };
  }
  if (!job?.session_id) return undefined;
  const known = sessions.find(item => item.id === job.session_id);
  return {
    id: job.session_id,
    title: known?.title || job.title || "",
    ...(job.project_id ? { project: job.project_id } : {}),
  };
}
