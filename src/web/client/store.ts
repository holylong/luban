import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "./api";
import { latestSessionJob, nextFollowableLocalJob } from "./desktop-conversation";
import { jobFromFrame } from "./desktop-jobs";
import { createLiveEventBatch, mergeEvents } from "./job-events";
import { clearResume, loadResume, saveResume } from "./desktop-resume";
import { pollPrompts, workbenchPrompts, type PendingRun } from "./workbench-prompts";
import { restoredTaskMode, sameSessions, sessionReader, taskMode } from "./workbench-sessions";
import type { ApprovalDecision } from "../../core/types";
import { GOAL_COMMAND } from "../../core/goal";
import type {
  ApprovalView, DiffPayload, FileContent, FileEntry, InboxMessage, JobStreamRecord, MeshJob,
  NodeInfo, PeerView, QuestionView, SessionDetail, SessionSummary,
} from "./types";

export type TaskMode = import("../../core/types").WebJobMode;
type Preset = import("../../core/types").WorkspacePreset;
export type SideTab = "runs" | "sessions";
export type PreviewTab = "files" | "diff" | "session";

/** Statuses that mean the selected job still owns its session. */
const RUNNING = ["queued", "pending", "working"];

// The two surfaces share the backend, but a browser tab can be using a
// non-default project. A desktop window is already pinned to its own root.
function initialProject(info: NodeInfo): string {
  try {
    const previous = !window.lubanDesktop && sessionStorage.getItem("luban.web.project");
    if (previous && Object.hasOwn(info.projects, previous)) return previous;
  } catch { /* storage can be blocked */ }
  return info.project && info.projects?.[info.project] ? info.project : Object.keys(info.projects ?? {})[0] ?? "";
}

/** One identity per navigation, including saved-only and A → B → A. */
interface Selection {
  jobId?: string;
  sessionId?: string;
  request?: AbortController;
}

export interface Toast { id: number; text: string; error?: boolean }

/**
 * The list is polled every 2.5s, and a new array is a new store: every run row,
 * the transcript and every effect that depends on the store then re-render even
 * when nothing changed. Keeping the old array means an idle window stays still.
 */
function sameJobs(current: MeshJob[], next: MeshJob[]): boolean {
  if (current === next) return true;
  if (current.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) {
    const a = current[i]!;
    const b = next[i]!;
    if (a.id !== b.id || a.status !== b.status || a.updated_at !== b.updated_at
      || a.progress !== b.progress || a.title !== b.title || a.result !== b.result
      || a.error !== b.error || a.session_id !== b.session_id || a.resume_count !== b.resume_count) return false;
  }
  return true;
}

export interface WorkbenchStore {
  node?: NodeInfo;
  connected: boolean;
  connectionError?: string;
  live: boolean;
  jobs: MeshJob[];
  peers: PeerView[];
  inbox: InboxMessage[];
  sessions: SessionSummary[];
  selectedId?: string;
  /** Saved conversation the next submission continues, if any. */
  activeSessionId?: string;
  job?: MeshJob;
  events: JobStreamRecord[];
  approvals: ApprovalView[];
  questions: QuestionView[];
  pending: PendingRun[];
  promptDialog?: { title: string; questions: QuestionView[]; close: () => void };
  toasts: Toast[];
  project: string;
  mode: TaskMode;
  preset?: Preset;
  setPreset: (preset?: Preset) => void;
  sideTab: SideTab;
  previewTab: PreviewTab;
  tree: FileEntry[];
  treePath: string;
  file?: FileContent;
  /**
   * Counts every `openFile` call. A path alone cannot separate two clicks on the
   * same file, so the editor keys its loader on this number instead: a file
   * whose tab was just closed must load again, while unrelated re-renders must
   * not reload the buffer.
   */
  fileRequest: number;
  fileLine?: number;
  fileError?: string;
  diff?: DiffPayload;
  session?: SessionDetail;
  sessionError?: string;
  busy: boolean;
  /** Instructions waiting for the running job to settle, in submission order. */
  queued: string[];
  /**
   * Follow-up lines the running job has accepted but not yet reached the model.
   *
   * A steer is durable on the server the moment it returns; these rows are only
   * the local receipt, removed when the run's `input` event carries the same id.
   */
  steers: { id: string; text: string }[];
  clearQueue: () => void;
  notify: (text: string, error?: boolean) => void;
  dismiss: (id: number) => void;
  selectJob: (id: string) => void;
  startNew: () => void;
  submit: (instruction: string, images?: File[]) => Promise<boolean>;
  restartAt: (instruction: string, session: SessionDetail, index: number, question?: string, images?: File[]) => Promise<boolean>;
  cancel: () => Promise<void>;
  resume: () => Promise<void>;
  decide: (id: string, decision: ApprovalDecision) => Promise<void>;
  setPermissions: (input: Parameters<typeof api.setPermissions>[0]) => Promise<boolean>;
  answerQuestion: (id: string, answer: string) => Promise<void>;
  setProject: (project: string) => void;
  /** Switches the active model for subsequent tasks; the server persists it. */
  setModel: (id: string, effort?: import("./types").ReasoningEffort | null) => Promise<void>;
  /** 极简模式: hide tool calls and narration, keep the question and the conclusion. */
  concise: boolean;
  setConcise: (enabled: boolean) => Promise<void>;
  /** 新增服务商; model names are optional because the node asks /models. */
  addProvider: (input: { name: string; base_url: string; api?: string; api_key?: string; models?: string[] }) => Promise<import("./api").AddProviderReply>;
  setMode: (mode: TaskMode) => void;
  setSideTab: (tab: SideTab) => void;
  setPreviewTab: (tab: PreviewTab) => void;
  browse: (sub: string) => Promise<void>;
  openFile: (path: string, line?: number) => Promise<void>;
  openSession: (id: string) => void;
  leaveSession: () => void;
  refreshDiff: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  syncPeer: (direction: "push" | "pull") => Promise<void>;
  messagePeer: (peer: string, text: string) => Promise<void>;
  addContact: (input: { name: string; host: string; port: number; udp_port: number }) => Promise<void>;
}

export function useWorkbench(chatSurface = false): WorkbenchStore {
  const [node, setNode] = useState<NodeInfo>();
  const [connected, setConnected] = useState(false);
  const [connectionError, setConnectionError] = useState<string>();
  const [live, setLive] = useState(false);
  const [jobs, setJobs] = useState<MeshJob[]>([]);
  /** Distinguishes "no runs yet" from "the list has not arrived": restoring a
   *  remembered run before the first overview would resurrect a job that is gone. */
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [peers, setPeers] = useState<PeerView[]>([]);
  const [inbox, setInbox] = useState<InboxMessage[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selection, setSelection] = useState<Selection>({});
  const selectionRef = useRef(selection);
  const selectedId = selection.jobId;
  const [job, setJob] = useState<MeshJob>();
  const activeSessionId = job?.session_id || selection.sessionId;
  const [events, setEvents] = useState<JobStreamRecord[]>([]);
  // Which run `events` belongs to and how far it is read, so the safety-net poll
  // can ask for the tail of the stream instead of the whole replay.
  const eventsRef = useRef<{ id?: string; seq: number }>({ seq: 0 });
  eventsRef.current = { id: selectedId, seq: events.length ? events[events.length - 1]!.seq : 0 };
  /** Latest overview for optimistic writes; a ref keeps `setModel` stable. */
  const nodeRef = useRef<NodeInfo | undefined>(undefined);
  nodeRef.current = node;
  const [allApprovals, setAllApprovals] = useState<ApprovalView[]>([]);
  const [allQuestions, setAllQuestions] = useState<QuestionView[]>([]);
  const approvalReader = useRef<ReturnType<typeof pollPrompts> | undefined>(undefined);
  const questionReader = useRef<ReturnType<typeof pollPrompts> | undefined>(undefined);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [project, setProjectState] = useState("");
  const { approvals, questions, pending } = useMemo(() =>
    workbenchPrompts(jobs, sessions, project, selectedId, allQuestions, allApprovals, activeSessionId),
    [jobs, sessions, project, selectedId, allQuestions, allApprovals, activeSessionId]);
  // Keep only the identity of the clicked prompt. A phone answer, cancellation
  // or project change removes the dialog without touching the current draft.
  const [promptId, setPromptId] = useState<string>();
  const promptDialog = useMemo(() => {
    if (!promptId) return;
    const run = pending.find(row => row.promptOnly?.some(q => q.id === promptId));
    if (run?.promptOnly) {
      return { title: run.title, questions: run.promptOnly, close: () => setPromptId(undefined) };
    }
  }, [pending, promptId]);
  const [chosenMode, setMode] = useState<TaskMode>();
  const personal = node?.personal_permission && node.project === project;
  const mode = taskMode(chosenMode, Boolean(personal));
  const [preset, setPreset] = useState<Preset>();
  const [sideTab, setSideTab] = useState<SideTab>(chatSurface ? "sessions" : "runs");
  const [previewTab, setPreviewTab] = useState<PreviewTab>("files");
  const [tree, setTree] = useState<FileEntry[]>([]);
  const [treePath, setTreePath] = useState("");
  const [file, setFile] = useState<FileContent>();
  const [fileLine, setFileLine] = useState<number>();
  const [fileRequest, setFileRequest] = useState(0);
  const [fileError, setFileError] = useState<string>();
  const [diff, setDiff] = useState<DiffPayload>();
  const [history, setHistory] = useState<SessionDetail>();
  const session = history?.id === activeSessionId && history?.project === project ? history : undefined;
  const [sessionError, setSessionError] = useState<string>();
  const listRequest = useRef<AbortController | undefined>(undefined);
  const historyReader = useRef<ReturnType<typeof sessionReader> | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState<string[]>([]);
  const [steers, setSteers] = useState<{ id: string; text: string }[]>([]);
  // 极简模式: mirrors `config.json` via /api/node; the top-bar button writes it back.
  const [concise, setConciseState] = useState(false);
  const toastId = useRef(0);
  const projectRef = useRef("");
  projectRef.current = project;
  const followedLocalJobs = useRef(new Set<string>());
  // Mirrors `queued` so callbacks always read the freshest list.
  const queueRef = useRef<{ text: string; images?: File[] }[]>([]);
  const setQueue = useCallback((next: typeof queueRef.current) => {
    queueRef.current = next;
    setQueued(next.map(item => item.text));
  }, []);

  const notify = useCallback((text: string, error = false) => {
    const id = ++toastId.current;
    setToasts(current => [...current, { id, text, error }]);
    setTimeout(() => setToasts(current => current.filter(toast => toast.id !== id)), error ? 6000 : 3200);
  }, []);
  const dismiss = useCallback((id: number) => setToasts(current => current.filter(toast => toast.id !== id)), []);

  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const loadJob = useCallback(async (id: string, since = 0) => {
    const owner = selectionRef.current;
    if (owner.jobId !== id) return;
    const detail = await api.job(id, since, owner.request?.signal);
    if (selectionRef.current !== owner || detail.id !== id) return;
    // A terminal SSE frame can beat the initial (still working) snapshot.
    setJob(current => current && (current.updated_at > detail.updated_at ||
      (current.updated_at === detail.updated_at && !RUNNING.includes(current.status) && RUNNING.includes(detail.status))) ? current : detail);
    saveResume(projectRef.current, { jobId: id, sessionId: detail.session_id || owner.sessionId });
    setEvents(current => mergeEvents(current, detail.events ?? []));
  }, []);

  // Pick the destination synchronously. The job replay and saved history have
  // independent readers; neither has to wait for the other to paint its rows.
  const navigate = useCallback((jobId?: string, sessionId?: string, continuing = false) => {
    const summary = jobId ? jobsRef.current.find(item => item.id === jobId) : undefined;
    const next: Selection = { jobId, sessionId: sessionId || summary?.session_id, request: jobId ? new AbortController() : undefined };
    selectionRef.current.request?.abort();
    selectionRef.current = next;
    setSelection(next);
    setJob(summary);
    setEvents([]);
    setSteers([]);
    if (summary && !continuing) {
      setMode(restoredTaskMode(summary.mode));
      setPreset(summary.preset);
    }
    setSessionError(undefined);
    if (!continuing) {
      setHistory(undefined);
      if (queueRef.current.length) setQueue([]);
    }
    if (!jobId) return;
    followedLocalJobs.current.add(jobId);
    void loadJob(jobId).catch(error => {
      if (selectionRef.current !== next || next.request?.signal.aborted) return;
      clearResume(projectRef.current);
      notify(error instanceof Error ? error.message : String(error), true);
    });
  }, [loadJob, notify, setQueue]);

  // Already running tasks are not new phone submissions. Do not bounce back to
  // one of them when the user deliberately opens history or a blank composer.
  const leaveRunningJobs = useCallback(() => {
    for (const item of jobsRef.current) {
      if (item.project_id === projectRef.current && RUNNING.includes(item.status)) followedLocalJobs.current.add(item.id);
    }
  }, []);
  const selectJob = useCallback((id: string) => {
    const shared = pending.find(run => run.jobId === id);
    if (shared?.promptOnly?.length) return setPromptId(shared.promptOnly[0]!.id);
    leaveRunningJobs();
    if (shared?.sessionOnly) navigate(undefined, shared.conversationId);
    else navigate(id);
  }, [leaveRunningJobs, navigate, pending]);

  const startNew = useCallback(() => {
    leaveRunningJobs();
    navigate();
    clearResume(projectRef.current);
  }, [leaveRunningJobs, navigate]);

  const refreshOverview = useCallback(async () => {
    try {
      // Node/model availability must not depend on peers, jobs or inbox. Each
      // request updates independently, so a slow/failed sidebar cannot disable
      // a perfectly healthy model selector (or hide its actual connection error).
      const [info, , jobList] = await Promise.all([
        api.node().then(info => {
          setNode(info);
          setConnected(true);
          setConnectionError(undefined);
          // Choosing the initial project must not re-run the machine-wide
          // overview effect or reconnect the event stream.
          setProjectState(current => current || initialProject(info));
          return info;
        }).catch(error => {
          setConnected(false);
          setConnectionError(error instanceof Error ? error.message : String(error));
          return undefined;
        }),
        api.peers().then(setPeers).catch(() => undefined),
        api.jobs().then(list => { setJobs(current => (sameJobs(current, list) ? current : list)); setJobsLoaded(true); return list; }).catch(() => undefined),
        api.inbox(20).then(setInbox).catch(() => undefined),
      ]);
      return info ? jobList : undefined;
    } catch (error) {
      setConnected(false);
      setConnectionError(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }, []);

  const setModel = useCallback(async (id: string, effort?: import("./types").ReasoningEffort | null) => {
    // The picker renders from `node`, and refreshing the overview is a network
    // round-trip. Waiting for it left the closed combobox showing the previous
    // model until the fetch landed (or forever when it failed), which reads as
    // "the selection did not refresh". Apply the choice locally first, let the
    // server confirm it, and roll back if the save is rejected.
    const previous = nodeRef.current;
    setNode(current => {
      if (!current) return current;
      const picked = current.models.find(item => item.id === id);
      if (!picked) return current;
      const models = effort === undefined
        ? current.models
        : current.models.map(item => item.id === id ? { ...item, reasoning_effort: effort } : item);
      return { ...current, models, model_id: picked.id, provider: picked.provider };
    });
    try {
      await api.setModel(id, effort);
      await refreshOverview();
      notify(`模型设置已保存（下一轮生效）`);
    } catch (error) {
      if (previous) setNode(previous);
      notify(error instanceof Error ? error.message : String(error), true);
    }
  }, [notify, refreshOverview]);

  /**
   * Toggle 极简模式. Optimistic: the transcript filters on local state at once,
   * then the write to config.json confirms it. A failed write flips the button
   * back instead of leaving the UI promising a setting the node never saved.
   */
  const setConcise = useCallback(async (enabled: boolean) => {
    setConciseState(enabled);
    setNode(current => current ? { ...current, concise: enabled } : current);
    try {
      await api.setConcise(enabled);
      notify(enabled ? "极简模式已开启 · 中间过程只在状态行闪过，只留最终结论" : "极简模式已关闭 · 恢复完整的工具与过程记录");
    } catch (error) {
      setConciseState(!enabled);
      setNode(current => current ? { ...current, concise: !enabled } : current);
      notify(error instanceof Error ? error.message : String(error), true);
    }
  }, [notify]);

  const refreshSessions = useCallback(async (background = false) => {
    if (!project || projectRef.current !== project) return;
    // A slow workspace scan should not be cancelled by the next timer tick.
    if (background && listRequest.current && !listRequest.current.signal.aborted) return;
    listRequest.current?.abort();
    const request = new AbortController();
    listRequest.current = request;
    const timer = setTimeout(() => request.abort(), 30_000);
    try {
      const list = await api.sessions(project, 60, request.signal);
      if (request.signal.aborted || projectRef.current !== project) return;
      setSessions(current => sameSessions(current, list) ? current : list);
      // Compare with the last successful detail, not the previous picker poll.
      void historyReader.current?.refresh(list);
    } catch (error) {
      if (!background && !request.signal.aborted) notify(error instanceof Error ? error.message : String(error), true);
    } finally {
      clearTimeout(timer);
      if (listRequest.current === request) listRequest.current = undefined;
    }
  }, [project, notify]);

  /**
   * Add a provider block. The server asks the endpoint for its model list and
   * persists the result, so the picker renders new models after one refresh —
   * no restart, and no model names typed by hand.
   */
  const addProvider = useCallback(async (input: { name: string; base_url: string; api?: string; api_key?: string; models?: string[] }) => {
    const result = await api.addProvider(input);
    await refreshOverview();
    const count = result.models.length;
    const head = result.discovered
      ? `已添加服务商 ${result.provider} · 获取到 ${count} 个模型`
      : count ? `已添加服务商 ${result.provider} · 保存 ${count} 个模型名` : `已添加服务商 ${result.provider}`;
    notify(result.warning ? `${head}（${result.warning}）` : head, Boolean(result.warning && !count));
    return result;
  }, [notify, refreshOverview]);

  const browse = useCallback(async (sub: string) => {
    if (!project) return;
    try {
      const reply = await api.workspace(project, sub);
      setTree(reply.tree);
      setTreePath(sub);
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [project, notify]);

  const openFile = useCallback(async (path: string, line?: number) => {
    if (!project) return;
    setPreviewTab("files");
    setFileError(undefined);
    try {
      const opened = await api.file(project, path);
      setFile(opened);
      setFileLine(line);
      // 最近 panel: remember what this window opened (older builds may lack the bridge).
      const remember = window.lubanDesktop?.rememberRecentFile;
      if (remember) void remember(opened.path).catch(() => undefined);
      // Bump only after the payload is in hand, so the editor's loader sees a
      // request number together with the file it belongs to.
      setFileRequest(count => count + 1);
    }
    catch (error) {
      setFile(undefined);
      setFileError(error instanceof Error ? error.message : String(error));
    }
  }, [project]);

  const openSession = useCallback((id: string) => {
    if (!project) return;
    leaveRunningJobs();
    setPreviewTab("session");
    navigate(latestSessionJob(jobsRef.current, project, id)?.id, id);
  }, [project, leaveRunningJobs, navigate]);

  const leaveSession = startNew;

  const refreshDiff = useCallback(async () => {
    if (!project) return;
    setPreviewTab("diff");
    try { setDiff(await api.diff(project)); }
    catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [project, notify]);

  const dispatch = useCallback(async (instruction: string, images?: File[], restart?: { session: SessionDetail; index: number }) => {
    if (selectionRef.current !== selection) return false;
    const sessionId = activeSessionId;
    setBusy(true);
    try {
      const reply = await api.submit({
        instruction, images, project_id: project, mode, interaction: "on",
        ...(chatSurface && mode !== "chat" && preset ? { preset } : {}),
        ...(restart ? { session_id: restart.session.id, restart_at: restart.index, session_updated_at: restart.session.updatedAt }
          : sessionId ? { session_id: sessionId } : {}),
      });
      // This window opens its own submission explicitly; do not let the
      // follow effect mistake it for a phone run and clear the session pointer.
      followedLocalJobs.current.add(reply.job_id);
      if (selectionRef.current !== selection) return true;
      if (!reply.interactive) notify("服务器未启用交互审批：需要确认的操作将被拒绝");
      navigate(reply.job_id, restart ? undefined : sessionId, !restart);
      void refreshOverview();
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), true);
      return false;
    } finally { setBusy(false); }
  }, [project, mode, preset, chatSurface, selection, activeSessionId, notify, refreshOverview, navigate]);

  const submit = useCallback(async (instruction: string, images?: File[]) => {
    const text = instruction.trim();
    if (!text || selectionRef.current !== selection || (!job && (selectedId || (activeSessionId && !session)))) return false;
    // A running job owns the session. A line typed mid-task is handed to that
    // agent so it lands at the next step boundary; the local queue is only the
    // fallback for a run that no longer accepts input (still queued here, or
    // finishing this very second).
    if (job && RUNNING.includes(job.status)) {
      if (!GOAL_COMMAND.test(text)) {
        try {
          const reply = await api.steer(job.id, text, "steer", images);
          if (selectionRef.current !== selection) return true;
          setSteers(current => [...current, { id: reply.input_id, text }]);
          notify("已补充给正在执行的任务，模型会在下一步看到");
          return true;
        } catch (error) {
          // Queue only a definite rejection by a closing run. A failed upload
          // or a lost reply must not dispatch the same turn a second time.
          if (!(error instanceof ApiError && error.status === 409 && /^(?:job is |Agent is finishing)/u.test(error.message))) {
            notify(error instanceof Error ? error.message : String(error), true);
            return false;
          }
          if (selectionRef.current !== selection) return false;
        }
      }
      setQueue([...queueRef.current, { text, images }]);
      notify(`已排入队列（${queueRef.current.length} 条），本轮结束后自动继续`);
      return true;
    }
    return dispatch(text, images);
  }, [selection, selectedId, activeSessionId, session, job, dispatch, notify, setQueue]);

  /**
   * Ask a saved conversation again from one of its questions.
   *
   * The server refuses a stale snapshot (`session_updated_at`), and the moment
   * between picking the question and pressing send is exactly when a run can
   * finish and rewrite the session — which used to surface as a 409 toast that
   * read like the button had done nothing. Re-read the session, and refuse with
   * a named reason when the question at that index is no longer the one picked.
   */
  const restartAt = useCallback(async (instruction: string, source: SessionDetail, index: number, question?: string, images?: File[]): Promise<boolean> => {
    if (busy || queueRef.current.length || (job && RUNNING.includes(job.status))
      || source.id !== session?.id || source.project !== project) {
      notify("会话已切换或任务仍在执行，请重新打开这段会话再重问", true);
      return false;
    }
    let fresh = source;
    try {
      fresh = await api.workbenchSession(source.id, project, selection.request?.signal);
    } catch (error) {
      if (selectionRef.current !== selection) return false;
      notify(error instanceof Error ? error.message : String(error), true);
      return false;
    }
    const target = fresh.messages?.[index];
    if (target?.role !== "user" || (question !== undefined && target.content !== question)) {
      notify("会话已更新，请重新选择要重问的问题", true);
      return false;
    }
    return dispatch(instruction, images, { session: fresh, index });
  }, [busy, job, project, selection, session?.id, dispatch, notify]);

  const clearQueue = useCallback(() => setQueue([]), [setQueue]);

  const cancel = useCallback(async () => {
    if (!selectedId) return;
    try { await api.cancel(selectedId); notify("已请求取消任务"); }
    catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [selectedId, notify]);

  const resume = useCallback(async () => {
    if (!selectedId) return;
    try { await api.resume(selectedId); notify("任务已重新排队"); }
    catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [selectedId, notify]);

  const setPermissions = useCallback(async (input: Parameters<typeof api.setPermissions>[0]) => {
    try {
      await api.setPermissions(input);
      await refreshOverview();
      if ("mode" in input) {
        setMode(current => current === "chat" || current === "read" ? current : undefined);
        notify("默认设置已保存，下一次提交生效。只读和聊天模式不变。");
      } else if ("allow_all_commands" in input) notify("命令权限已保存，下次使用默认设置提交任务时生效。");
      else if ("outside" in input) notify("工作区外访问设置已保存，下一次提交生效。");
      else if ("share_with_phone" in input) notify(input.share_with_phone ? "手机可跟随电脑的普通工具权限。" : "已关闭手机权限共享。");
      else if ("phone_allow_all_commands" in input) notify(input.phone_allow_all_commands
        ? "已授权配对手机在「跟随电脑」新任务中执行所有命令。" : "已恢复手机命令检查，普通工具共享设置不变。");
      else if ("trust_codex" in input) notify(input.trust_codex ? "已授权所有工作区使用原生 Codex。" : "已撤销全局 Codex 授权，其他授权不变。");
      else notify("已撤销当前工作区的模型地址授权，全局授权不变。");
      return true;
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); return false; }
  }, [notify, refreshOverview]);

  const decide = useCallback(async (id: string, decision: ApprovalDecision) => {
    try {
      await api.decide(id, decision);
      approvalReader.current?.remove(id);
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [notify]);

  const answering = useRef(new Set<string>());
  const answerQuestion = useCallback(async (id: string, answer: string) => {
    if (answering.current.has(id)) return;
    answering.current.add(id);
    try {
      await api.answerQuestion(id, answer);
      questionReader.current?.remove(id);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        questionReader.current?.remove(id);
        notify("提问已在其他端回答或已结束");
      } else notify(error instanceof Error ? error.message : String(error), true);
    } finally { answering.current.delete(id); }
  }, [notify]);

  const setProject = useCallback((next: string) => {
    if (next === projectRef.current) return;
    setPromptId(undefined);
    navigate();
    listRequest.current?.abort();
    setSessions([]);
    projectRef.current = next;
    try { if (!window.lubanDesktop) sessionStorage.setItem("luban.web.project", next); } catch { /* storage can be blocked */ }
    setProjectState(next);
    setFile(undefined);
    setDiff(undefined);
    setTree([]);
    setTreePath("");
  }, [navigate]);

  const syncPeer = useCallback(async (direction: "push" | "pull") => {
    const peer = peers[0]?.name;
    if (!peer) { notify("没有可用的 mesh 节点", true); return; }
    try {
      const reply = await api.sync({ peer, direction, project_id: project, mode: "auto" });
      notify(reply.output || `${direction} 完成`);
      await refreshDiff();
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [peers, project, notify, refreshDiff]);

  const messagePeer = useCallback(async (peer: string, text: string) => {
    if (!peer) { notify("请选择节点", true); return; }
    try {
      const reply = await api.chat(peer, text);
      notify(reply.output || "消息已送达");
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [notify]);

  const addContact = useCallback(async (input: { name: string; host: string; port: number; udp_port: number }) => {
    try {
      await api.addContact(input);
      notify("联系人已保存");
      await refreshOverview();
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [notify, refreshOverview]);

  // Initial load.
  useEffect(() => { void refreshOverview(); }, [refreshOverview]);
  // A crashed renderer is rebuilt by loading the same URL again: React mounts
  // from scratch and the run the operator was reading would be gone from the
  // column even though the transcript is still stored on the backend. Reopen
  // the run this workspace was last reading, once per project and only after
  // the job list arrived (a remembered id the server dropped must not win).
  const resumedProjects = useRef(new Set<string>());
  useEffect(() => {
    if (!project || !jobsLoaded || resumedProjects.current.has(project)) return;
    resumedProjects.current.add(project);
    if (selectionRef.current.jobId || selectionRef.current.sessionId) return;
    const entry = loadResume(project);
    if (!entry) return;
    const jobNow = jobs.find(item => item.id === entry.jobId && item.project_id === project);
    const target = jobNow ?? (entry.sessionId ? latestSessionJob(jobs, project, entry.sessionId) : undefined);
    if (target || entry.sessionId) navigate(target?.id, target?.session_id || entry.sessionId);
    else clearResume(project);
  }, [project, jobsLoaded, jobs, navigate]);
  // The node is the source of truth (`/concise` in the terminal writes the same
  // file), so a poll that reports a different value wins over local state.
  useEffect(() => { if (node) setConciseState(node.concise === true); }, [node?.concise]);
  useEffect(() => { if (project && !chatSurface) void browse(""); }, [project, browse, chatSurface]);

  // CLI saves do not produce job events. Watch the picker even when the
  // explorer shows files instead of sessions, as long as a thread is open.
  const watchSessions = sideTab === "sessions" || Boolean(activeSessionId);
  useEffect(() => {
    if (!project || !watchSessions) return;
    const check = () => { if (!document.hidden) void refreshSessions(true); };
    check();
    const timer = setInterval(check, 2500);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      listRequest.current?.abort();
    };
  }, [project, watchSessions, refreshSessions]);

  // A phone or another browser can start a run in the conversation this window
  // has open. Follow that local run once, unless the operator is already busy
  // with one in this window.
  useEffect(() => {
    if (chatSurface || !project || busy || selectionRef.current !== selection || (selectedId && !job)) return;
    const next = nextFollowableLocalJob(jobs, node?.name, job, followedLocalJobs.current, project);
    if (next) navigate(next.id, next.session_id);
  }, [jobs, node?.name, job?.id, job?.status, project, selection, selectedId, busy, navigate, chatSurface]);

  // Periodic reconciliation: the stream carries the live detail, polling is the
  // safety net for missed frames and for peers/jobs that changed elsewhere.
  useEffect(() => {
    const timer = setInterval(() => {
      void refreshOverview().then(list => {
        if (selectionRef.current !== selection) return;
        const active = list?.find(item => item.id === selectedId);
        if (active && selectedId) {
          const known = job?.updated_at ?? 0;
          // Ask for the events this window has not read yet. A `since` that
          // belongs to another run would leave the transcript half empty, so
          // only trust it when the ids agree.
          if (active.updated_at !== known || active.status !== job?.status) {
            const seen = eventsRef.current;
            void loadJob(selectedId, seen.id === selectedId ? seen.seq : 0).catch(() => undefined);
          }
        }
      });
    }, 2500);
    return () => clearInterval(timer);
  }, [refreshOverview, loadJob, selection, selectedId, job?.updated_at, job?.status]);

  // Live event stream, with the per-job stream as the replay path on reconnect.
  useEffect(() => {
    let source: EventSource | undefined;
    let stopped = false;
    const batch = createLiveEventBatch(() => selectionRef.current.jobId,
      records => setEvents(current => mergeEvents(current, records)));
    const handleJobEvent = (data: { id: string; seq: number; event: JobStreamRecord["event"] }) => {
      if (stopped || data.id !== selectionRef.current.jobId) return;
      batch.push(data.id, { seq: data.seq, at: Date.now() / 1000, event: data.event });
      // The run just proved it told the model: the local receipt becomes the
      // transcript row built from this event, so keeping both would show it twice.
      if (data.event.kind === "input") {
        const inputId = data.event.id;
        setSteers(current => current.filter(item => item.id !== inputId));
      }
    };
    const handleJob = (frame: unknown) => {
      // The frame carries the whole mesh event, not the record (see jobFromFrame).
      // Storing the wrapper produced a job with no id and no logs, and the task
      // panel's `logs.slice(-30)` then took the workbench down.
      const next = jobFromFrame(frame);
      if (!next) return;
      setJobs(current => {
        const index = current.findIndex(item => item.id === next.id);
        if (index < 0) return [next, ...current];
        const copy = [...current];
        copy[index] = next;
        return copy;
      });
      if (next.id === selectionRef.current.jobId) {
        setJob(current => ({ ...(current ?? next), ...next }));
        if (!["queued", "pending", "working"].includes(next.status)) {
          batch.flush();
          // A finished run can no longer take input: anything still pending here
          // was never delivered, and the transcript's own rows are the record.
          setSteers([]);
          void loadJob(next.id).catch(() => undefined);
        }
      }
    };
    const connect = (): void => {
      if (stopped) return;
      source = new EventSource("/api/events");
      source.onopen = () => {
        if (stopped) return;
        setLive(true);
        const owner = selectionRef.current;
        const id = owner.jobId;
        const seen = eventsRef.current;
        if (id) void api.jobStream(id, seen.id === id ? seen.seq : 0)
          .then(reply => {
            if (stopped || selectionRef.current !== owner) return;
            batch.flush();
            setEvents(current => mergeEvents(current, reply.events));
          })
          .catch(() => undefined);
      };
      source.onerror = () => { setLive(false); };
      source.addEventListener("job-event", message => {
        try { handleJobEvent(JSON.parse((message as MessageEvent).data)); } catch { /* ignore malformed frame */ }
      });
      source.addEventListener("job", message => {
        try { handleJob(JSON.parse((message as MessageEvent).data) as MeshJob); } catch { /* ignore */ }
      });
      source.addEventListener("chat", message => {
        try {
          const payload = JSON.parse((message as MessageEvent).data) as { message: InboxMessage };
          setInbox(current => [payload.message, ...current].slice(0, 50));
          notify(`📨 ${payload.message.from}: ${payload.message.text}`);
        } catch { /* ignore */ }
      });
      source.addEventListener("peer", () => { void refreshOverview(); });
    };
    connect();
    return () => { stopped = true; batch.clear(); source?.close(); setLive(false); };
  }, [loadJob, notify, refreshOverview]);

  // The sole history reader for clicks, recovery, phone runs and continuations.
  // Progress and queued → working do not change the baseline. Completion does.
  const finished = Boolean(job && !RUNNING.includes(job.status));
  useEffect(() => {
    if (!project || !activeSessionId || selectionRef.current !== selection) return;
    const reader = sessionReader(project, activeSessionId, api.workbenchSession, (detail, first) => {
      if (selectionRef.current !== selection) return;
      setHistory(detail);
      setSessionError(undefined);
      // A background refresh is not a navigation. Do not reset the mode or
      // preset the operator chose while reading this thread.
      if (first && !selection.jobId) {
        saveResume(project, { sessionId: activeSessionId });
        setMode(restoredTaskMode(detail.webMode, detail.mode));
        setPreset(detail.preset);
      }
    }, error => {
      if (selectionRef.current !== selection) return;
      setSessionError(error instanceof Error ? error.message : String(error));
      if (!selection.jobId && error instanceof ApiError && error.status === 404) clearResume(project);
    });
    // While this job owns the session, its event stream supplies the tail.
    if (!selection.jobId || finished) historyReader.current = reader;
    void reader.refresh();
    return () => {
      reader.stop();
      if (historyReader.current === reader) historyReader.current = undefined;
    };
  }, [selection, project, activeSessionId, finished]);

  useEffect(() => () => {
    selectionRef.current.request?.abort();
    listRequest.current?.abort();
  }, []);

  // A rejected steer may be queued just after the terminal event arrived.
  // Consume at most one entry per settled run, whichever arrives first.
  const settled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!job || RUNNING.includes(job.status)) { settled.current = undefined; return; }
    if (busy || selectionRef.current.jobId !== job.id || settled.current === job.id) return;
    const next = queueRef.current[0];
    if (!next) return;
    settled.current = job.id;
    setQueue(queueRef.current.slice(1));
    void dispatch(next.text, next.images);
  }, [job?.id, job?.status, queued, busy, dispatch, setQueue]);

  // Reflect completion immediately. The picker poll also picks up the title
  // once the asynchronous naming call finishes, even after a slow response.
  const lastCompletion = jobs.reduce((latest, run) => run.project_id === project ? Math.max(latest, run.done_at ?? 0) : latest, 0);
  useEffect(() => {
    if (lastCompletion && sideTab === "sessions" && !document.hidden) void refreshSessions(true);
  }, [lastCompletion, sideTab, refreshSessions]);

  // The brokers are independent of the stream. Keep listening even on a blank
  // composer or saved-only conversation; navigation just changes the controls.
  useEffect(() => {
    approvalReader.current = pollPrompts(api.approvals, setAllApprovals);
    questionReader.current = pollPrompts(api.questions, setAllQuestions);
    return () => {
      approvalReader.current?.stop();
      questionReader.current?.stop();
      approvalReader.current = questionReader.current = undefined;
    };
  }, []);

  return useMemo<WorkbenchStore>(() => ({
    node, connected, connectionError, live, jobs, peers, inbox, sessions, selectedId, activeSessionId, job, events, approvals, questions, pending, promptDialog, toasts,
    project, mode, preset, setPreset, sideTab, previewTab, tree, treePath, file, fileRequest, fileLine, fileError, diff, session, sessionError, busy, queued, steers, concise,
    notify, dismiss, selectJob, startNew, submit, restartAt, clearQueue, cancel, resume, decide, answerQuestion,
    setProject, setModel, setMode, setSideTab, setPreviewTab, browse, openFile, openSession, leaveSession,
    setConcise, setPermissions, addProvider,
    refreshDiff, refreshSessions, syncPeer, messagePeer, addContact,
  }), [
    node, connected, connectionError, live, jobs, peers, inbox, sessions, selectedId, activeSessionId, job, events, approvals, questions, pending, promptDialog, toasts,
    project, mode, preset, sideTab, previewTab, tree, treePath, file, fileRequest, fileLine, fileError, diff, session, sessionError, busy, queued, steers, concise,
    notify, dismiss, selectJob, startNew, submit, restartAt, clearQueue, cancel, resume, decide, answerQuestion,
    setProject, setModel, setConcise, setPermissions, addProvider, browse, openFile, openSession, leaveSession, refreshDiff, refreshSessions, syncPeer, messagePeer, addContact,
  ]);
}

export { ApiError };
