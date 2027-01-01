export type JobStatus = "queued" | "pending" | "working" | "paused" | "done" | "failed" | "cancelled";

export type JobStreamEvent =
  | { kind: "status"; text: string; progress?: boolean }
  /** A model round trip started; lets the console show which one is in flight. */
  | { kind: "model-call"; index: number }
  | { kind: "delta"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool-start"; callId: string; name: string; args: Record<string, unknown>; summary: string }
  | { kind: "tool-end"; callId: string; name: string; ok: boolean; elapsedMs: number; preview: string; editPreview?: string }
  | { kind: "usage"; input: number; output: number; cached?: number }
  /** A follow-up line reached the running agent: the model has been told now. */
  | { kind: "input"; id: string; text: string; imageNames?: string[] }
  | { kind: "error"; text: string };

export interface JobStreamRecord {
  seq: number;
  at: number;
  event: JobStreamEvent;
}

export interface JobLog {
  t: number;
  level: string;
  msg: string;
}

export interface MeshJob {
  id: string;
  source: string;
  target: string;
  kind: string;
  project_id: string;
  workspace: string;
  instruction: string;
  images?: { path: string }[];
  title: string;
  status: JobStatus;
  progress: number;
  logs: JobLog[];
  result: string;
  error: string;
  created_at: number;
  updated_at: number;
  done_at: number | null;
  session_id?: string;
  resume_count?: number;
  /** Permission mode requested when the job was submitted from the browser. */
  mode?: string;
  preset?: import("../../core/types").WorkspacePreset;
  runtime?: string;
  events?: JobStreamRecord[];
  event_next?: number;
  /** Absent on older nodes. Only the process with the live inbox can steer. */
  accepts_input?: boolean;
  interactive?: boolean;
  approvals?: ApprovalView[];
  questions?: QuestionView[];
}

export type MobileJob = Pick<MeshJob, "id" | "title" | "project_id" | "session_id" | "status" | "progress" | "created_at" | "updated_at" | "resume_count" | "accepts_input">
  & { instruction?: string }; // Legacy nodes may supply only the original instruction instead of a title.

export interface ApprovalView {
  once_only?: boolean;
  can_remember_model?: boolean;
  task_directory?: import("../../core/types").TaskDirectory;
  id: string;
  job_id: string;
  tool: string;
  description: string;
  risk: string;
  args: Record<string, unknown>;
  created_at: number;
}

export interface QuestionView {
  id: string;
  job_id: string;
  project_id?: string;
  workspace_project?: string;
  session_id?: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
  created_at: number;
}

export interface PeerView {
  name: string;
  host: string;
  port: number;
  udp_port: number;
  capabilities: string[];
  last_seen: number;
  note: string;
  online: boolean;
  /** Peer luban version; "unknown" until the peer answers nodeInfo. */
  version: string;
}

export interface InboxMessage {
  id: string;
  from: string;
  to?: string;
  text: string;
  received_at: number;
}

export interface FileEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  size?: number;
  children?: FileEntry[];
}

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export interface NodeInfo {
  name: string;
  /** Workspace this node runs in; shown when a phone picks between nodes. */
  workspace?: string;
  project?: string;
  host: string;
  port: number;
  udp_port: number;
  capabilities: string[];
  projects: Record<string, string>;
  serving: boolean;
  model: string;
  /** Catalog id of the active model, used by the model picker. */
  model_id?: string;
  provider: string;
  reasoning_effort?: ReasoningEffort | null;
  models: Array<{ id: string; name: string; provider: string; vision?: boolean; reasoning_effort?: ReasoningEffort | null; reasoning_efforts?: ReasoningEffort[] }>;
  /** 极简模式: hide the process, keep the question and the final answer. */
  concise?: boolean;
  version: string;
  runtime: string;
  interactive: boolean;
  /** Effective personal profile offered by this backend, never a client-supplied grant. */
  personal_permission?: "ask" | "edits" | "allow";
  /** Display only: the paired backend independently checks each command. */
  phone_allow_all_commands?: boolean;
  desktop_permissions?: {
    mode: "ask" | "edits" | "allow"; unreviewed?: "edits" | "allow"; remembered_model: boolean;
    allow_all_commands: boolean;
    mode_reviewed?: boolean; share_with_phone?: boolean; phone_allow_all_commands?: boolean; trust_codex?: boolean;
    outside: import("../../core/types").OutsidePolicy; legacy_outside: boolean; shell_review: boolean; sandbox_off: boolean;
  };
  /** True when the endpoint requires an access token. */
  auth_required?: boolean;
  web: { host: string; port: number };
}

export interface FileContent {
  path: string;
  size: number;
  binary: boolean;
  truncated: boolean;
  content: string;
  language: string;
  lines?: number;
}

export interface FileVersions {
  path: string;
  original: string;
  current: string;
}

export interface DiffPayload {
  project: string;
  available: boolean;
  files: Array<{ status: string; path: string }>;
  patch: string;
  error?: string;
}

export interface SessionSummary {
  running?: boolean;
  id: string;
  title: string;
  project: string;
  workspace: string;
  model: string;
  mode: string;
  updatedAt: string;
  createdAt: string;
  messages: number;
  edits: number;
}

export interface SessionMessage {
  role: string;
  content: string;
  images?: { path: string }[];
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  editPreview?: string;
}

export interface SessionDetail extends Omit<SessionSummary, "messages" | "edits"> {
  webMode?: import("../../core/types").WebJobMode;
  preset?: import("../../core/types").WorkspacePreset;
  messages: SessionMessage[];
  /** Offsets in the displayable (non-system) transcript. Absent on older nodes. */
  page?: { start: number; total: number; prompt?: { index: number; text: string } };
  edits?: Array<{ id: string; name: string; preview: string }>;
  pendingInputs?: Array<{ id: string; text: string }>;
  live?: { running: boolean; jobId?: string; events: JobStreamRecord[] };
}

/** A tool invocation assembled from the structured event stream. */
export interface ToolRun {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  summary: string;
  status: "running" | "done" | "failed";
  elapsedMs?: number;
  preview?: string;
  editPreview?: string;
  seq: number;
}

/** One rendered row of the transcript, rebuilt from the event stream. */
export type TimelineItem =
  | { kind: "user"; id: string; text: string; at: number; jobId?: string; mode?: string; steer?: boolean; imageNames?: string[] }
  | { kind: "status"; id: string; text: string; at: number }
  | { kind: "thinking"; id: string; text: string; at: number }
  | { kind: "assistant"; id: string; text: string; at: number; streaming?: boolean }
  | { kind: "tool"; id: string; run: ToolRun; at: number }
  | { kind: "error"; id: string; text: string; at: number }
  | { kind: "result"; id: string; text: string; at: number; status: JobStatus };

/** What the desktop's 「电脑操控」 switch can see of the OS right now. */
export interface ComputerStatus {
  enabled: boolean;
  platform?: string;
  /** Whether this machine has an input backend at all (macOS, Linux X11). */
  supported?: boolean;
  accessibility?: boolean;
  postEvent?: boolean;
  screenRecording?: boolean;
  displayScale?: number;
  error?: string;
}
