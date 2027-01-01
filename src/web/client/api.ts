import type {
  ApprovalView, DiffPayload, FileContent, FileEntry, FileVersions, InboxMessage, JobStatus,
  MeshJob, MobileJob, NodeInfo, PeerView, SessionDetail, SessionSummary,
} from "./types";

import { pairedFetch } from "./mobile-pairing.js";

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Reply of `POST /api/providers`: the block is saved and its models are known. */
export interface AddProviderReply {
  ok: boolean;
  provider: string;
  models: string[];
  /** True when the endpoint answered /models and that listing became the catalog. */
  discovered: boolean;
  /** Set when discovery failed; the provider is still saved. */
  warning?: string;
}

let nodeScope: string | undefined;
let accountScope: string | undefined;

/** Non-secret account precondition on relay control-plane calls only. */
export function relayAccountPath(path: string, id = accountScope): string {
  if (!id) return path;
  return `${path}${path.includes("?") ? "&" : "?"}relay_account=${encodeURIComponent(id)}`;
}

/**
 * Relay mode: pin every API call to one connected node.
 *
 * The relay can hold several laptops at once, so the phone's console has to say
 * which one it means. The token is carried by a cookie, which every request
 * (including the SSE stream) already sends.
 */
export function setNodeScope(node?: string, accountId?: string): void {
  nodeScope = node?.trim() || undefined;
  accountScope = accountId;
}

/** Device cards can read a sibling without changing the console's selection.
 * Decide on encryption before constructing any network-visible URL. */
export function workspaceFetch(path: string, node: string | undefined, init: RequestInit, fetcher: typeof fetch = fetch) {
  if (accountScope) return pairedFetch(accountScope, node, path, init);
  const scoped = node ? `${path}${path.includes("?") ? "&" : "?"}node=${encodeURIComponent(node)}` : path;
  return fetcher(scoped, init);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const requestScope = nodeScope;
  const owner = accountScope;
  // Every endpoint here reports live state (jobs, files, sessions); a cached
  // reply would make the file tree and job list lag behind disk.
  const response = await workspaceFetch(path, requestScope, {
    ...init, cache: init?.cache ?? "no-store", redirect: owner ? "error" : init?.redirect,
  });
  const text = await response.text();
  if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  if (owner !== accountScope || requestScope !== nodeScope) throw new ApiError(409, "账号或设备已切换，忽略旧响应");
  let body: unknown;
  try { body = text ? JSON.parse(text) : {}; }
  catch { body = { error: text.slice(0, 400) }; }
  const payload = body as { ok?: boolean; error?: string };
  if (!response.ok || payload?.ok === false) {
    throw new ApiError(response.status, payload?.error || `HTTP ${response.status}`);
  }
  return body as T;
}

function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>(path, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
}

/** Text-only turns keep the JSON protocol. Send image bytes directly so a
 * large paste never needs a base64 string in the renderer or the transcript. */
function postTurn<T>(path: string, payload: unknown, images?: File[], signal?: AbortSignal): Promise<T> {
  if (!images?.length) return post<T>(path, payload, signal);
  const form = new FormData();
  form.set("payload", JSON.stringify(payload));
  for (const image of images) form.append("images", image);
  return request<T>(path, { method: "POST", body: form, signal });
}

const query = (params: Record<string, string | number | undefined>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
};

export const api = {
  codexQuota: () => request<import("../codex-quota-types").CodexQuota>("/api/codex/quota"),
  codexReset: (input: { creditId?: string; requestId: string }) =>
    post<{ ok: boolean; outcome: string; message: string; quota: import("../codex-quota-types").CodexQuota }>(
      "/api/codex/quota/reset", { credit_id: input.creditId, request_id: input.requestId }),
  themes: () => request<import("./desktop-theme").ThemeCatalog>("/api/themes"),
  setTheme: (id: string) => post<{ active: import("./desktop-theme").DesktopTheme }>("/api/theme", { id }),
  setModel: (model: string, effort?: import("./types").ReasoningEffort | null) =>
    post<{ ok: boolean }>("/api/model", { model, reasoning_effort: effort }),
  node: (signal?: AbortSignal) => request<NodeInfo>("/api/node", { signal }),
  /** 极简模式: display only, saved to config.json for the terminal too. */
  setConcise: (enabled: boolean) => post<{ ok: boolean; concise: boolean }>("/api/concise", { enabled }),
  /** Add one provider block; model names are optional (the node asks /models). */
  addProvider: (input: { name: string; base_url: string; api?: string; api_key?: string; models?: string[] }) =>
    post<{ ok: boolean; provider: string; models: string[]; discovered: boolean; warning?: string }>("/api/providers", input),
  computer: () => request<import("./types").ComputerStatus>("/api/computer"),
  setComputer: (input: { enabled?: boolean; stop?: boolean }) =>
    post<{ ok: boolean; enabled: boolean; stopped?: boolean }>("/api/computer", input),
  peers: () => request<PeerView[]>("/api/peers"),
  inbox: (limit = 20) => request<InboxMessage[]>(`/api/inbox${query({ limit })}`),
  automations: (project: string) => request<Array<{ id: string; prompt: string; status: string; at: number; every?: number }>>(`/api/automations${query({ project })}`),
  jobs: (project?: string) => request<MeshJob[]>(`/api/jobs${query({ project })}`),
  mobileJobs: (project?: string, signal?: AbortSignal) => request<MobileJob[]>(`/api/jobs${query({ project, summary: 1 })}`, { signal }),
  job: (id: string, since = 0, signal?: AbortSignal) => request<MeshJob>(`/api/jobs/${encodeURIComponent(id)}${query({ since })}`, { signal }),
  mobileJob: (id: string, since: number, signal: AbortSignal) =>
    request<MeshJob>(`/api/jobs/${encodeURIComponent(id)}${query({ since, mobile: 1 })}`, { signal }),
  jobStream: (id: string, since = 0) => request<{
    ok: boolean; job_id: string; next: number; complete: boolean;
    events: Array<{ seq: number; at: number; event: import("./types").JobStreamEvent }>;
  }>(`/api/jobs/${encodeURIComponent(id)}/stream${query({ since })}`),
  submit: ({ images, ...input }: { instruction: string; images?: File[]; project_id: string; mode: string; preset?: import("../../core/types").WorkspacePreset; interaction: string; session_id?: string; restart_at?: number; session_updated_at?: string }, signal?: AbortSignal) =>
    postTurn<{ ok: boolean; job_id: string; status: JobStatus; interactive: boolean }>("/api/jobs", input, images, signal),
  cancel: (id: string) => post<{ ok: boolean; status: string }>(`/api/jobs/${encodeURIComponent(id)}/cancel`, {}),
  /** Hand a follow-up line to the agent that is already working on this run. */
  steer: (id: string, text: string, delivery: "steer" | "queue" = "steer", images?: File[], signal?: AbortSignal) =>
    postTurn<{ ok: boolean; job_id: string; input_id: string; delivery: string }>("/api/input", { job_id: id, text, delivery }, images, signal),
  resume: (id: string, signal?: AbortSignal) => post<{ ok: boolean; job_id: string; status: JobStatus }>(`/api/jobs/${encodeURIComponent(id)}/resume`, {}, signal),
  approvals: (job?: string, signal?: AbortSignal) => request<ApprovalView[]>(`/api/approvals${query({ job })}`, { signal }),
  decide: (id: string, decision: import("../../core/types").ApprovalDecision) => post<{ ok: boolean }>("/api/approvals", { id, decision }),
  setPermissions: (input: { mode: "ask" | "edits" | "allow" } | { allow_all_commands: boolean } | { outside: import("../../core/types").OutsidePolicy }
    | { forget_model: string } | { share_with_phone: boolean } | { phone_allow_all_commands: boolean } | { trust_codex: boolean }) => post<{ ok: boolean }>("/api/permissions", input),
  questions: (job?: string, signal?: AbortSignal) => request<import("./types").QuestionView[]>(`/api/questions${query({ job })}`, { signal }),
  answerQuestion: (id: string, answer: string) => post<{ ok: boolean }>("/api/questions", { id, answer }),
  workspace: (project: string, sub = "") => request<{ project: string; root: string; tree: FileEntry[] }>(`/api/workspace${query({ project, sub })}`),
  file: (project: string, path: string) => request<FileContent>(`/api/file${query({ project, path })}`),
  fileVersions: (project: string, path: string) => request<FileVersions>(`/api/file-versions${query({ project, path })}`),
  diff: (project: string) => request<DiffPayload>(`/api/diff${query({ project })}`),
  addProject: (input: { name?: string; path?: string }) =>
    post<{ ok: boolean; project: string; workspace: string; created: boolean }>("/api/projects", input),
  sessions: (project: string, limit = 60, signal?: AbortSignal) => request<SessionSummary[]>(`/api/sessions${query({ project, limit })}`, { signal }),
  sessionPage: (id: string, project: string, limit: number, before?: number, signal?: AbortSignal) =>
    request<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}${query({ project, limit, before })}`, { signal }),
  session: (id: string, project: string) => request<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}${query({ project })}`),
  workbenchSession: (id: string, project: string, signal?: AbortSignal) =>
    request<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}${query({ project, view: "workbench" })}`, { signal }),
  sync: (input: { peer: string; direction: "push" | "pull"; project_id: string; mode: string }) =>
    post<{ ok: boolean; output: string }>("/api/sync", input),
  chat: (peer: string, message: string) => post<{ ok: boolean; output: string }>("/api/chat", { peer, message }),
  addContact: (input: { name: string; host: string; port: number; udp_port: number; note?: string }) =>
    post<{ ok: boolean }>("/api/contacts", input),
  ping: (peer: string) => post<{ ok: boolean; output: string }>("/api/ping", { peer }),
  handoff: (input: { peer: string; instruction: string; project_id: string }) =>
    post<{ ok: boolean; output: string }>("/api/handoff", input),
  // Release checks: `refresh` is the explicit "check now" button, the plain
  // call is the ten-minute cached answer the sidebar asks for on every mount.
  update: (refresh = false) =>
    request<import("./desktop-update").UpdatePayload>(`/api/update${refresh ? "?refresh=1" : ""}`),
  saveUpdateSettings: (input: { check?: boolean; skippedVersion?: string }) =>
    post<{ ok: boolean; settings: import("./desktop-update").UpdateSettings }>("/api/update/settings", input),
  installUpdate: () =>
    post<{ ok: boolean; version: string; target?: string; restart?: string }>("/api/update/install", {}),
  // Skill-pack storefront. Search runs on the server so the catalog stays one
  // cached request; install/uninstall return the ledger entry the panel shows.
  plugins: (q = "", refresh = false) =>
    request<import("./desktop-plugins").PluginPayload>(`/api/plugins${query({ q, refresh: refresh ? 1 : undefined })}`),
  installPlugin: (id: string) =>
    post<{ ok: boolean; installed: import("./desktop-plugins").InstalledPluginView }>("/api/plugins/install", { id }),
  uninstallPlugin: (id: string) =>
    post<{ ok: boolean; skills: string[] }>("/api/plugins/uninstall", { id }),
};
