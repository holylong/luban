import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "./api";
import { nextFollowableLocalJob } from "./desktop-conversation";
import { jobFromFrame } from "./desktop-jobs";
import { createLiveEventBatch, mergeEvents } from "./job-events";
import { clearResume, loadResume, saveResume } from "./desktop-resume";
import { GOAL_COMMAND } from "../../core/goal";
import type {
  ApprovalView, DiffPayload, FileContent, FileEntry, InboxMessage, JobStreamRecord, MeshJob,
  NodeInfo, PeerView, QuestionView, SessionDetail, SessionSummary,
} from "./types";

export type TaskMode = "edits" | "agent" | "read";
export type SideTab = "runs" | "sessions";
export type PreviewTab = "files" | "diff" | "session";

/** Statuses that mean the selected job still owns its session. */
const RUNNING = ["queued", "pending", "working"];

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
  toasts: Toast[];
  project: string;
  mode: TaskMode;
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
  decide: (id: string, decision: "once" | "tool" | "always" | "deny") => Promise<void>;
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
  openSession: (id: string) => Promise<void>;
  leaveSession: () => void;
  refreshDiff: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  syncPeer: (direction: "push" | "pull") => Promise<void>;
  messagePeer: (peer: string, text: string) => Promise<void>;
  addContact: (input: { name: string; host: string; port: number; udp_port: number }) => Promise<void>;
}

export function useWorkbench(): WorkbenchStore {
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
  const [selectedId, setSelectedId] = useState<string>();
  const [job, setJob] = useState<MeshJob>();
  const [events, setEvents] = useState<JobStreamRecord[]>([]);
  // Which run `events` belongs to and how far it is read, so the safety-net poll
  // can ask for the tail of the stream instead of the whole replay.
  const eventsRef = useRef<{ id?: string; seq: number }>({ seq: 0 });
  eventsRef.current = { id: selectedId, seq: events.length ? events[events.length - 1]!.seq : 0 };
  /** Latest overview for optimistic writes; a ref keeps `setModel` stable. */
  const nodeRef = useRef<NodeInfo | undefined>(undefined);
  nodeRef.current = node;
  const [approvals, setApprovals] = useState<ApprovalView[]>([]);
  const [questions, setQuestions] = useState<QuestionView[]>([]);
  const answeredQuestions = useRef(new Set<string>());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [project, setProjectState] = useState("");
  const [mode, setMode] = useState<TaskMode>("edits");
  const [sideTab, setSideTab] = useState<SideTab>("runs");
  const [previewTab, setPreviewTab] = useState<PreviewTab>("files");
  const [tree, setTree] = useState<FileEntry[]>([]);
  const [treePath, setTreePath] = useState("");
  const [file, setFile] = useState<FileContent>();
  const [fileLine, setFileLine] = useState<number>();
  const [fileRequest, setFileRequest] = useState(0);
  const [fileError, setFileError] = useState<string>();
  const [diff, setDiff] = useState<DiffPayload>();
  const [session, setSession] = useState<SessionDetail>();
  const [activeSessionId, setActiveSessionId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState<string[]>([]);
  const [steers, setSteers] = useState<{ id: string; text: string }[]>([]);
  // 极简模式: mirrors `config.json` via /api/node; the top-bar button writes it back.
  const [concise, setConciseState] = useState(false);
  const toastId = useRef(0);
  const selectedRef = useRef<string | undefined>(undefined);
  selectedRef.current = selectedId;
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

  const loadJob = useCallback(async (id: string, since = 0) => {
    const detail = await api.job(id, since);
    if (selectedRef.current !== id) return detail;
    setJob(detail);
    // What a rebuilt window has to reopen is the run the operator was reading.
    saveResume(projectRef.current, { jobId: id, sessionId: detail.session_id });
    setEvents(current => (selectedRef.current === id ? mergeEvents(current, detail.events ?? []) : (detail.events ?? [])));
    setApprovals(detail.approvals ?? []);
    setQuestions((detail.questions ?? []).filter(item => !answeredQuestions.current.has(item.id)));
    return detail;
  }, []);

  const selectJob = useCallback((id: string, continuing = false) => {
    // A queued turn (including its files) may only follow its own conversation.
    if (!continuing && selectedRef.current !== id && queueRef.current.length) setQueue([]);
    selectedRef.current = id;
    setSelectedId(id);
    setQuestions([]);
    setEvents([]);
    setApprovals([]);
    setSteers([]);
    setJob(undefined);
    void loadJob(id).catch(error => {
      if (selectedRef.current !== id) return;
      // A run this window remembered but the server no longer has must not be
      // remembered again: it would fail on every restart.
      clearResume(projectRef.current);
      notify(error instanceof Error ? error.message : String(error), true);
    });
  }, [loadJob, notify, setQueue]);

  const resetSelection = useCallback(() => {
    selectedRef.current = undefined;
    setSelectedId(undefined);
    setJob(undefined);
    setEvents([]);
    setApprovals([]);
    setQuestions([]);
    setSession(undefined);
    setActiveSessionId(undefined);
    setQueue([]);
    setSteers([]);
  }, [setQueue]);

  const startNew = useCallback(() => {
    resetSelection();
    clearResume(projectRef.current);
  }, [resetSelection]);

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
          if (!project) setProjectState(info.project && info.projects?.[info.project] ? info.project : Object.keys(info.projects ?? {})[0] ?? "");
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
  }, [project]);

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

  const refreshSessions = useCallback(async () => {
    if (!project) return;
    try { setSessions(await api.sessions(project)); }
    catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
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

  /**
   * Open a run that arrived from the phone or another browser. Selecting the
   * job is not enough: the right column reads the saved session for history, so
   * the session pointer must follow the job too or a later round would sit next
   * to the wrong conversation.
   */
  const followJob = useCallback((next: MeshJob) => {
    selectJob(next.id);
    if (!next.session_id) {
      setSession(undefined);
      setActiveSessionId(undefined);
      return;
    }
    setActiveSessionId(next.session_id);
    const sessionProject = next.project_id || project;
    if (!sessionProject) return;
    void api.session(next.session_id, sessionProject)
      .then(detail => {
        if (selectedRef.current !== next.id) return;
        setSession(detail);
        void refreshSessions();
      })
      .catch(() => undefined);
  }, [project, refreshSessions, selectJob]);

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

  const openSession = useCallback(async (id: string) => {
    if (!project) return;
    setPreviewTab("session");
    try {
      const detail = await api.session(id, project);
      if (projectRef.current !== project) return;
      const related = jobs.filter(item => item.session_id === detail.id).sort((a, b) => b.created_at - a.created_at)[0];
      if (related) selectJob(related.id);
      else resetSelection();
      setSession(detail);
      setActiveSessionId(detail.id);
      if (!related) {
        // A saved conversation without a live run is still what this window was
        // reading: remember the session itself so a rebuild reopens it.
        saveResume(project, { sessionId: detail.id });
      }
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [project, notify, jobs, selectJob, resetSelection]);

  const leaveSession = startNew;

  const refreshDiff = useCallback(async () => {
    if (!project) return;
    setPreviewTab("diff");
    try { setDiff(await api.diff(project)); }
    catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [project, notify]);

  const dispatch = useCallback(async (instruction: string, images?: File[], restart?: { session: SessionDetail; index: number }) => {
    const selection = selectedRef.current;
    const sessionId = job?.session_id ?? activeSessionId;
    setBusy(true);
    try {
      const reply = await api.submit({
        instruction, images, project_id: project, mode, interaction: "on",
        ...(restart ? { session_id: restart.session.id, restart_at: restart.index, session_updated_at: restart.session.updatedAt }
          : sessionId ? { session_id: sessionId } : {}),
      });
      // This window opens its own submission explicitly; do not let the
      // follow effect mistake it for a phone run and clear the session pointer.
      followedLocalJobs.current.add(reply.job_id);
      if (projectRef.current !== project || selectedRef.current !== selection) return true;
      if (!reply.interactive) notify("服务器未启用交互审批：本任务按自动放行执行");
      if (restart) {
        setSession(undefined);
        setActiveSessionId(undefined);
      }
      selectJob(reply.job_id, true);
      void refreshOverview();
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), true);
      return false;
    } finally { setBusy(false); }
  }, [project, mode, job?.session_id, activeSessionId, notify, refreshOverview, selectJob]);

  const submit = useCallback(async (instruction: string, images?: File[]) => {
    const text = instruction.trim();
    if (!text) return false;
    // A running job owns the session. A line typed mid-task is handed to that
    // agent so it lands at the next step boundary; the local queue is only the
    // fallback for a run that no longer accepts input (still queued here, or
    // finishing this very second).
    if (job && RUNNING.includes(job.status)) {
      if (!GOAL_COMMAND.test(text)) {
        try {
          const reply = await api.steer(job.id, text, "steer", images);
          if (job.id !== selectedRef.current) return true;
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
          if (job.id !== selectedRef.current) return false;
        }
      }
      setQueue([...queueRef.current, { text, images }]);
      notify(`已排入队列（${queueRef.current.length} 条），本轮结束后自动继续`);
      return true;
    }
    return dispatch(text, images);
  }, [job, dispatch, notify, setQueue]);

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
      fresh = await api.session(source.id, project);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), true);
      return false;
    }
    const target = fresh.messages?.[index];
    if (target?.role !== "user" || (question !== undefined && target.content !== question)) {
      notify("会话已更新，请重新选择要重问的问题", true);
      return false;
    }
    return dispatch(instruction, images, { session: fresh, index });
  }, [busy, job, project, session?.id, dispatch, notify]);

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

  const decide = useCallback(async (id: string, decision: "once" | "tool" | "always" | "deny") => {
    try {
      await api.decide(id, decision);
      setApprovals(current => current.filter(item => item.id !== id));
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [notify]);

  const answerQuestion = useCallback(async (id: string, answer: string) => {
    try {
      await api.answerQuestion(id, answer);
      answeredQuestions.current.add(id);
      setQuestions(current => current.filter(item => item.id !== id));
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [notify]);

  const setProject = useCallback((next: string) => {
    if (next === projectRef.current) return;
    resetSelection();
    setProjectState(next);
    setFile(undefined);
    setDiff(undefined);
    setTree([]);
    setTreePath("");
  }, [resetSelection]);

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
    if (selectedRef.current) return;
    const entry = loadResume(project);
    if (!entry) return;
    const jobNow = entry.jobId ? jobs.find(item => item.id === entry.jobId) : undefined;
    const related = entry.sessionId ? jobs.find(item => item.session_id === entry.sessionId) : undefined;
    const target = jobNow ?? related;
    if (target) selectJob(target.id);
    else if (entry.jobId) clearResume(project);
    const sessionId = entry.sessionId ?? target?.session_id;
    if (!sessionId) return;
    setActiveSessionId(sessionId);
    void api.session(sessionId, project)
      .then(detail => { if (projectRef.current === project) setSession(detail); })
      .catch(() => undefined);
  }, [project, jobsLoaded, jobs, selectJob]);
  // The node is the source of truth (`/concise` in the terminal writes the same
  // file), so a poll that reports a different value wins over local state.
  useEffect(() => { if (node) setConciseState(node.concise === true); }, [node?.concise]);
  useEffect(() => { if (project) void browse(""); }, [project, browse]);
  useEffect(() => { if (project && sideTab === "sessions") void refreshSessions(); }, [project, sideTab, refreshSessions]);

  // A phone or another browser can start a run in the conversation this window
  // has open. Follow that local run once, unless the operator is already busy
  // with one in this window.
  useEffect(() => {
    if (!project) return;
    const next = nextFollowableLocalJob(jobs, node?.name, job, followedLocalJobs.current, project);
    if (!next) return;
    followedLocalJobs.current.add(next.id);
    followJob(next);
  }, [jobs, node?.name, job?.id, job?.status, project, followJob]);

  // Periodic reconciliation: the stream carries the live detail, polling is the
  // safety net for missed frames and for peers/jobs that changed elsewhere.
  useEffect(() => {
    const timer = setInterval(() => {
      void refreshOverview().then(list => {
        const active = list?.find(item => item.id === selectedRef.current);
        if (active && selectedRef.current) {
          const known = job?.updated_at ?? 0;
          // Ask for the events this window has not read yet. A `since` that
          // belongs to another run would leave the transcript half empty, so
          // only trust it when the ids agree.
          if (active.updated_at !== known) {
            const seen = eventsRef.current;
            void loadJob(selectedRef.current, seen.id === selectedRef.current ? seen.seq : 0);
          }
        }
      });
    }, 2500);
    return () => clearInterval(timer);
  }, [refreshOverview, loadJob, job?.updated_at]);

  // Live event stream, with the per-job stream as the replay path on reconnect.
  useEffect(() => {
    let source: EventSource | undefined;
    let stopped = false;
    const batch = createLiveEventBatch(() => selectedRef.current,
      records => setEvents(current => mergeEvents(current, records)));
    const handleJobEvent = (data: { id: string; seq: number; event: JobStreamRecord["event"] }) => {
      if (stopped || data.id !== selectedRef.current) return;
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
      if (next.id === selectedRef.current) {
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
        const id = selectedRef.current;
        const seen = eventsRef.current;
        if (id) void api.jobStream(id, seen.id === id ? seen.seq : 0)
          .then(reply => {
            if (stopped || selectedRef.current !== id) return;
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

  // A continuation job writes into the same transcript; mirror it once it settles.
  useEffect(() => {
    if (!project) return;
    if (!activeSessionId && job?.session_id) { setActiveSessionId(job.session_id); return; }
    if (!activeSessionId) return;
    if (job && ["queued", "pending", "working"].includes(job.status) && session) return;
    if (job?.session_id && job.session_id !== activeSessionId) return;
    let active = true;
    api.session(activeSessionId, project)
      .then(next => { if (active) { setSession(next); void refreshSessions(); } })
      .catch(() => undefined);
    return () => { active = false; };
  }, [activeSessionId, project, job?.status, job?.updated_at, job?.session_id, refreshSessions]);

  // A rejected steer may be queued just after the terminal event arrived.
  // Consume at most one entry per settled run, whichever arrives first.
  const settled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!job || RUNNING.includes(job.status)) { settled.current = undefined; return; }
    if (busy || selectedRef.current !== job.id || settled.current === job.id) return;
    const next = queueRef.current[0];
    if (!next) return;
    settled.current = job.id;
    setQueue(queueRef.current.slice(1));
    void dispatch(next.text, next.images);
  }, [job?.id, job?.status, queued, busy, dispatch, setQueue]);

  // A job names its session a moment after it settles (the model writes the
  // title), so the list is refreshed once more than the immediate sync would.
  useEffect(() => {
    if (!job || RUNNING.includes(job.status)) return;
    if (sideTab !== "sessions") return;
    const timer = setTimeout(() => { void refreshSessions(); }, 4000);
    return () => clearTimeout(timer);
  }, [job?.id, job?.status, sideTab, refreshSessions]);

  // Approval prompts refresh alongside the stream, since they arrive out of band.
  useEffect(() => {
    if (!selectedId) { setApprovals([]); setQuestions([]); return; }
    let active = true;
    const tick = async (): Promise<void> => {
      try {
        const [list, pendingQuestions] = await Promise.all([api.approvals(selectedId), api.questions(selectedId)]);
        if (active && selectedRef.current === selectedId) {
          setApprovals(list);
          setQuestions(pendingQuestions.filter(item => !answeredQuestions.current.has(item.id)));
        }
      } catch { /* transient */ }
    };
    void tick();
    const timer = setInterval(tick, 1500);
    return () => { active = false; clearInterval(timer); };
  }, [selectedId]);

  return useMemo<WorkbenchStore>(() => ({
    node, connected, connectionError, live, jobs, peers, inbox, sessions, selectedId, activeSessionId, job, events, approvals, questions, toasts,
    project, mode, sideTab, previewTab, tree, treePath, file, fileRequest, fileLine, fileError, diff, session, busy, queued, steers, concise,
    notify, dismiss, selectJob, startNew, submit, restartAt, clearQueue, cancel, resume, decide, answerQuestion,
    setProject, setModel, setMode, setSideTab, setPreviewTab, browse, openFile, openSession, leaveSession,
    setConcise, addProvider,
    refreshDiff, refreshSessions, syncPeer, messagePeer, addContact,
  }), [
    node, connected, connectionError, live, jobs, peers, inbox, sessions, selectedId, activeSessionId, job, events, approvals, questions, toasts,
    project, mode, sideTab, previewTab, tree, treePath, file, fileRequest, fileLine, fileError, diff, session, busy, queued, steers, concise,
    notify, dismiss, selectJob, startNew, submit, restartAt, clearQueue, cancel, resume, decide, answerQuestion,
    setProject, setModel, setConcise, addProvider, browse, openFile, openSession, leaveSession, refreshDiff, refreshSessions, syncPeer, messagePeer, addContact,
  ]);
}

export { ApiError };
