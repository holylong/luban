import type { SealedDevice } from "../relay-protocol.js";
import { clearPairings, pairDevice, PairedEvents, unlockDevices, type MobileDevice } from "./mobile-pairing.js";
import { groupRelayMachines, machineWorkspaceRoutes } from "./mobile-machines";
import { scratchWorkspace } from "./mobile-project";
import { LockedComputer, MobileDeviceCard } from "./mobile-device-card";
import { MobileCodexQuota } from "./mobile-codex-quota";
import { MobileWorkspaces } from "./mobile-workspaces";
import { MobileCollapse } from "./mobile-collapse";
import { continuationForPrompt, mobilePromptTarget, mobileTaskMode, type Continuation, type MobileTaskMode } from "./mobile-continue";
import { pickDefaultSession } from "./mobile-session-pick";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, relayAccountPath, setNodeScope } from "./api";
import { ACCOUNT_KEY, mobileKeys, readMobileAccess, syncMobileAccount, type AccountView, type MobileAccess } from "./mobile-auth.js";
import { MobileEnrollment } from "./mobile-enrollment.js";
import { jobFromFrame } from "./desktop-jobs";
import { createLiveEventBatch, mergeEvents } from "./job-events";
import type { ApprovalView, JobStreamRecord, MeshJob, MobileJob, NodeInfo, QuestionView, ReasoningEffort, SessionSummary, ToolRun } from "./types";
import {
  MobileConversation, MobileOperations, mobileJobTimeline, phoneActivity, phoneConversation,
  sessionTimeline, type SentSteer,
} from "./mobile-session";
import { MobileLoading } from "./mobile-loading";
import { useMobileHistory } from "./mobile-history";
import { MobileJobReader, mobileRead, pollMobileList } from "./mobile-read";
import { clearNativeInsets, hasNativeMenu, openNativeMenu, reportNativeConnected, reportNativeStatus } from "./mobile-native";
import { followTranscript } from "./transcript-scroll";
import { mobileProject, mobileProjects } from "./mobile-project";
import {
  appearanceOf, applyAppearance, loadAppearance, saveAppearance, systemDark,
  THEME_OPTIONS, type Appearance, type ThemeMode,
} from "./mobile-theme";
import {
  editRecordStats, formatDuration, parseEditRecord,
  relativeTime, STATUS_LABELS, toolLabel,
} from "./timeline";

/**
 * Phone console.
 *
 * It talks to the same HTTP API as the desktop workbench, so "multi-device"
 * means one job queue and one session store rather than a second, parallel
 * view of the work. Two callers exist: the local web server (`luban web`, LAN)
 * and the relay (`luban relay`, public) which forwards to the node over the
 * tunnel. The relay adds `/relay/nodes`; its presence is how this page knows
 * which of the two it is talking to.
 */

type Tab = "live" | "devices" | "jobs" | "approvals" | "settings";

type AuthState = MobileAccess | { state: "loading" } | { state: "error"; message: string };

interface Toast { id: number; text: string; error?: boolean }

const MODE_LABELS: Record<MobileTaskMode, string> = { personal: "跟随电脑", edits: "自动编辑", agent: "修改前确认", read: "只读" };

function initialNodeScope({ NODE_KEY, JOB_KEY }: ReturnType<typeof mobileKeys>): string | undefined {
  const linkedNode = new URLSearchParams(window.location.search).get("node") || undefined;
  if (linkedNode && linkedNode !== localStorage.getItem(NODE_KEY)) localStorage.removeItem(JOB_KEY);
  if (linkedNode) localStorage.setItem(NODE_KEY, linkedNode);
  return linkedNode || localStorage.getItem(NODE_KEY) || undefined;
}

function nameClass(name: string): string {
  if (name === "bash") return "bash";
  if (/^(edit_file|write_file|apply_patch)$/u.test(name)) return "edit";
  if (/^(read_file|list_dir|glob_files|grep_files|read_image)$/u.test(name)) return "read";
  return "";
}

/** Inline execution record, sized down for a phone (line numbers, no syntax colors). */
function EditLines({ preview }: { preview: string }): React.ReactElement {
  const rows = useMemo(() => parseEditRecord(preview), [preview]);
  const stats = useMemo(() => editRecordStats(rows), [rows]);
  return (
    <div>
      <div className="m-tool-head" style={{ paddingBottom: 6 }}>
        <span className="m-tool-summary" style={{ color: "var(--fg)" }}>{stats.path || "unknown file"}</span>
        <span className="m-chip done">+{stats.added}</span>
        <span className="m-chip failed">−{stats.removed}</span>
      </div>
      <div className="m-edit-lines">
        {rows.filter(row => row.kind !== "header").map((row, index) => row.kind === "meta"
          ? <div className="m-edit-line" key={index}><span className="no" /><span className="txt" style={{ color: "var(--dim)" }}>{row.text}</span></div>
          : (
            <div className={`m-edit-line ${row.kind === "add" ? "add" : row.kind === "remove" ? "del" : ""}`} key={index}>
              <span className="no">{row.line ?? ""}</span>
              <span className="txt">{row.kind === "add" ? "+" : row.kind === "remove" ? "−" : " "}{row.text}</span>
            </div>
          ))}
      </div>
    </div>
  );
}

function ToolCard({ run }: { run: ToolRun }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const hasBody = Boolean(run.editPreview || run.preview);
  const label = run.status === "running" ? "执行中"
    : run.status === "failed" ? `失败${run.elapsedMs === undefined ? "" : ` · ${formatDuration(run.elapsedMs)}`}`
      : `完成${run.elapsedMs === undefined ? "" : ` · ${formatDuration(run.elapsedMs)}`}`;
  return (
    <div className={`m-tool ${run.status}`}>
      <button className="m-tool-head" disabled={!hasBody} onClick={() => setOpen(value => !value)}
        aria-expanded={hasBody ? open : undefined}>
        <span className={`m-tool-name ${nameClass(run.name)}`}>{toolLabel(run.name)}</span>
        <span className="m-tool-summary">{run.summary || run.name}</span>
        <span className={`m-tool-status ${run.status === "done" ? "ok" : run.status === "failed" ? "bad" : ""}`}>{label}</span>
        <span style={{ color: "var(--dim)" }}>{hasBody ? (open ? "▾" : "▸") : ""}</span>
      </button>
      {open && hasBody && (
        run.editPreview
          ? <EditLines preview={run.editPreview} />
          : <pre className="m-tool-preview">{run.name === "bash" && run.args.command ? `$ ${String(run.args.command)}\n${run.preview ?? ""}` : run.preview}</pre>
      )}
    </div>
  );
}

const ACTIVE_STATUS = new Set(["queued", "pending", "working"]);

/** Login/register screen shown by a relay with accounts enabled. */
function AuthScreen({ emailVerification, onAuthenticated }: {
  emailVerification: boolean;
  onAuthenticated(): void;
}): React.ReactElement {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown(value => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const sendCode = async (): Promise<void> => {
    if (sending || cooldown > 0) return;
    setSending(true);
    setError(undefined);
    try {
      const response = await fetch("/api/auth/send-code", {
        method: "POST", redirect: "error", cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error || `HTTP ${response.status}`);
      setCodeSent(true);
      setCooldown(60);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSending(false);
    }
  };

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const response = await fetch(`/api/auth/${mode}`, {
        method: "POST", redirect: "error", cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: email.trim(),
          password,
          ...(mode === "register" && emailVerification ? { code: code.trim() } : {}),
        }),
      });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; account?: AccountView };
      if (!response.ok || !payload.ok || !payload.account) throw new Error(payload.error || `HTTP ${response.status}`);
      onAuthenticated(); // Verify the cookie via /me before mounting any private state.
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const switchMode = (): void => {
    setMode(current => current === "login" ? "register" : "login");
    setError(undefined);
    setCode("");
    setCodeSent(false);
    setCooldown(0);
  };

  const needsCode = mode === "register" && emailVerification;
  return (
    <div className="m-app m-auth">
      <div className="m-auth-card">
        <div className="m-auth-brand"><span className="m-brand">luban</span><span className="m-auth-sub">手机远控</span></div>
        <h1>{mode === "login" ? "登录你的账户" : "创建账户"}</h1>
        <p className="m-note">
          {mode === "login"
            ? "登录后，请在「设备」中配对已授权的电脑。"
            : "注册后，在自己的电脑上确认授权并登录同一账号。"}
          请核对中继地址：{location.origin}
        </p>
        <form onSubmit={event => void submit(event)}>
          <label className="m-field">
            <span>邮箱</span>
            <input className="m-input" type="email" autoComplete="email" required value={email}
              onChange={event => setEmail(event.target.value)} placeholder="you@example.com" />
          </label>
          <label className="m-field">
            <span>密码</span>
            <input className="m-input" type="password" required minLength={8}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              value={password} onChange={event => setPassword(event.target.value)} placeholder="至少 8 位" />
          </label>
          {needsCode && (
            <label className="m-field">
              <span>邮箱验证码</span>
              <div className="m-auth-code-row">
                <input className="m-input" inputMode="numeric" pattern="[0-9]{6}" maxLength={6}
                  required value={code} onChange={event => setCode(event.target.value.replace(/\D/gu, ""))}
                  placeholder="6 位数字" />
                <button className="m-auth-code-btn" type="button" disabled={sending || cooldown > 0 || !email.trim()}
                  onClick={() => void sendCode()}>
                  {sending ? "发送中…" : cooldown > 0 ? `${cooldown}s` : codeSent ? "重新发送" : "发送验证码"}
                </button>
              </div>
              {codeSent && <span className="m-auth-hint">验证码已发送，请查收邮箱（包括垃圾箱）。</span>}
            </label>
          )}
          {error && <div className="m-auth-error">{error}</div>}
          <button className="m-send m-auth-submit" type="submit"
            disabled={busy || !email.trim() || password.length < 8 || (needsCode && code.length !== 6)}>
            {busy ? "请稍候…" : mode === "login" ? "登录" : "注册并登录"}
          </button>
        </form>
        <button className="m-auth-switch" type="button" onClick={switchMode}>
          {mode === "login" ? "没有账户？注册" : "已有账户？登录"}
        </button>
      </div>
    </div>
  );
}

/** Never construct a console (including its draft, streams and pending writes)
 * until the session has been checked. Changing owners unmounts the whole tree. */
export function MobileApp(): React.ReactElement {
  const [auth, setAuth] = useState<AuthState>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const recheck = useCallback(() => {
    setAuth({ state: "loading" });
    setAttempt(value => value + 1);
  }, []);
  useEffect(() => {
    const page = new AbortController();
    applyAppearance(loadAppearance(location.search));
    void mobileRead(readMobileAccess, page.signal).then(access => {
      if (page.signal.aborted) return;
      if (access.state !== "direct") syncMobileAccount(access.state === "account" ? access.account.id : undefined);
      setAuth(access);
    }).catch(error => {
      if (!page.signal.aborted) setAuth({ state: "error", message: error instanceof Error ? error.message : String(error) });
    });
    return () => page.abort();
  }, [attempt]);
  useEffect(() => {
    if (auth.state !== "account" && auth.state !== "anonymous") return;
    const changed = (event: StorageEvent) => {
      if (event.key === ACCOUNT_KEY || event.key === null) recheck();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [auth.state, recheck]);
  if (auth.state === "loading") return <div className="m-app"><MobileLoading>正在检查登录状态…</MobileLoading></div>;
  if (auth.state === "error") return <div className="m-app m-auth"><div className="m-auth-card">
    <p className="m-auth-error" role="alert">无法确认登录状态：{auth.message}</p>
    <button className="m-btn primary" onClick={recheck}>重试</button>
  </div></div>;
  if (auth.state === "anonymous") return <AuthScreen emailVerification={auth.emailVerification} onAuthenticated={recheck} />;
  const account = auth.state === "account" ? auth.account : undefined;
  return <MobileConsole key={account?.id ?? "direct"} account={account} onExpired={recheck} />;
}

function MobileConsole({ account, onExpired }: { account?: AccountView; onExpired(): void }): React.ReactElement {
  const accountId = account?.id;
  const relayMode = Boolean(account);
  const keys = mobileKeys(accountId);
  const { NODE_KEY, JOB_KEY, DRAFT_KEY, PENDING_KEY } = keys;
  const [tab, setTab] = useState<Tab>(relayMode ? "devices" : "live");
  // Inside the Android shell the native ⋮ owns the top-right corner and the
  // shell menu is one row away in 设置; a plain browser shows neither.
  const [nativeShell, setNativeShell] = useState(false);
  useEffect(() => {
    if (!hasNativeMenu()) return;
    setNativeShell(true);
    document.documentElement.dataset.shell = "android";
  }, []);
  // Painted on <html> via data-luban-theme. The Android shell pins it with
  // ?theme= so the native window and the page cannot disagree.
  const [look, setLook] = useState<Appearance>(() => loadAppearance(location.search));
  const [relayNodes, setRelayNodes] = useState<MobileDevice[]>([]);
  const [scope, setScope] = useState<string | undefined>(() => initialNodeScope(keys));
  const [node, setNode] = useState<NodeInfo | undefined>();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [continueSession, setContinueSession] = useState<SessionSummary | undefined>();
  // The conversation the job on screen belongs to, remembered from the send that
  // created it: a job only reports its session id once the node has written it.
  const [sentSession, setSentSession] = useState<(Continuation & { jobId: string }) | undefined>();
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [jobError, setJobError] = useState<string>();
  const [sessionListError, setSessionListError] = useState<string | undefined>();
  const [connected, setConnected] = useState(false);
  const [connectionError, setConnectionError] = useState<string | undefined>();
  const [live, setLive] = useState(false);
  const [jobs, setJobs] = useState<MobileJob[]>([]);
  const [jobReader] = useState(() => new MobileJobReader());
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [jobsError, setJobsError] = useState<string>();
  const navigation = useRef(0);
  const sessionPinned = useRef(false);
  const [discovered, setDiscovered] = useState(!relayMode);
  const [selectedId, setSelectedId] = useState<string | undefined>(() => localStorage.getItem(JOB_KEY) || undefined);
  const [job, setJob] = useState<MeshJob | undefined>();
  const [events, setEvents] = useState<JobStreamRecord[]>([]);
  const [sentSteers, setSentSteers] = useState<SentSteer[]>([]);
  const [approvals, setApprovals] = useState<ApprovalView[]>([]);
  const [questions, setQuestions] = useState<QuestionView[]>([]);
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string>>({});
  const [project, setProject] = useState("");
  const [permission, setPermission] = useState<MobileTaskMode>("personal");
  const [busy, setBusy] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [modelBusy, setModelBusy] = useState(false);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [draft, setDraft] = useState(() => localStorage.getItem(DRAFT_KEY) || "");
  const [submissionPending, setSubmissionPending] = useState(() => Boolean(localStorage.getItem(PENDING_KEY)));
  const submittingRef = useRef(false);
  useEffect(() => {
    if (!accountId || localStorage.getItem(ACCOUNT_KEY) === accountId) localStorage.setItem(DRAFT_KEY, draft);
  }, [DRAFT_KEY, accountId, draft]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [showOperations, setShowOperations] = useState(false);
  const toastId = useRef(0);
  const selectedRef = useRef<string | undefined>(selectedId);
  selectedRef.current = selectedId;
  // A single event stream spans all of this node's projects.
  const projectRef = useRef("");
  projectRef.current = project;
  const ready = discovered && (!relayMode || relayNodes.some(item => item.id === scope && !item.locked));
  // An account sign-in happens inside this page, so the Android shell learns
  // from here that the console is usable and can drop its connection notice.
  const nativeConnected = ready && Boolean(node);
  useEffect(() => {
    if (!nativeShell) return;
    clearNativeInsets();
    reportNativeConnected(nativeConnected);
  }, [nativeShell, nativeConnected]);
  useEffect(() => { applyAppearance(look); }, [look]);
  // Follow the OS while the page owns the choice. Inside the Android shell the
  // shell resolves "跟随系统" itself and pins the result through ?theme=.
  useEffect(() => {
    if (look.locked || look.mode !== "system" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setLook(current => current.mode === "system" && !current.locked
      ? appearanceOf("system", false, media.matches) : current);
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [look.locked, look.mode]);
  const chooseAppearance = useCallback((mode: ThemeMode) => {
    if (look.locked) return;
    saveAppearance(mode);
    setLook(appearanceOf(mode, false, systemDark()));
  }, [look.locked]);
  useEffect(() => () => {
    navigation.current++;
    clearPairings();
    // Late work from a retired login must never fall through to a plaintext fetch.
    setNodeScope(undefined, accountId);
    reportNativeConnected(false);
    reportNativeStatus({ working: false });
  }, []);

  const notify = useCallback((text: string, error = false) => {
    const id = ++toastId.current;
    setToasts(current => [...current, { id, text, error }]);
    setTimeout(() => setToasts(current => current.filter(toast => toast.id !== id)), error ? 6000 : 3200);
  }, []);

  // Every API call, including the SSE stream, is pinned to the chosen node.
  useEffect(() => { setNodeScope(scope, accountId); }, [scope, accountId]);

  useEffect(() => () => jobReader.reset(), [jobReader, ready]);
  const loadJob = useCallback(async (id: string) => {
    const requestNode = localStorage.getItem(NODE_KEY);
    if (selectedRef.current !== id) return;
    const detail = await jobReader.read(requestNode, id).catch(error => {
      if (selectedRef.current === id && localStorage.getItem(NODE_KEY) === requestNode) {
        setJobError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    });
    if (!detail || selectedRef.current !== id || localStorage.getItem(NODE_KEY) !== requestNode) return;
    setJobError(undefined);
    setJob(current => current?.id === id && current.updated_at > detail.updated_at ? current : detail);
    // Older nodes don't necessarily return prompts with the job.
    const { approvals, questions } = detail;
    if (approvals) setApprovals(current => [...current.filter(item => item.job_id !== id), ...approvals]);
    if (questions) setQuestions(current => [...current.filter(item => item.job_id !== id), ...questions]);
    setEvents(current => mergeEvents(current, detail.events ?? []));
  }, [jobReader]);

  const overview = useRef<AbortController | undefined>(undefined);
  const prompts = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => overview.current?.abort(), [ready, scope]);
  const refresh = useCallback(async () => {
    const requestNode = localStorage.getItem(NODE_KEY);
    overview.current?.abort();
    const controller = new AbortController();
    overview.current = controller;
    try {
      const info = await mobileRead(api.node, controller.signal);
      if (controller.signal.aborted || localStorage.getItem(NODE_KEY) !== requestNode) return;
      setNode(info);
      setConnected(true);
      setConnectionError(undefined);
      setProject(current => mobileProject(info, current));
    } catch (error) {
      if (controller.signal.aborted || localStorage.getItem(NODE_KEY) !== requestNode) return;
      setConnected(false);
      if (accountId && error instanceof ApiError && error.status === 401) onExpired();
      setConnectionError(error instanceof Error ? error.message : String(error));
    } finally {
      if (overview.current === controller) overview.current = undefined;
    }
  }, [NODE_KEY, accountId, onExpired]);

  // Model choice lives on the computer: switching here applies to the next
  // task, and every refresh replaces the catalog so a model added on the
  // desktop appears without reinstalling the app.
  const switchModel = useCallback(async (id: string, effort?: ReasoningEffort | null) => {
    if (modelBusy) return;
    setModelBusy(true);
    try {
      await api.setModel(id, effort);
      await refresh();
      notify(`模型已切换为 ${id}`);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), true);
    } finally { setModelBusy(false); }
  }, [modelBusy, refresh, notify]);

  // A selection owns its replay cursor. Even reopening the same job starts
  // from zero if we cleared the displayed events in between.
  const clearSelection = useCallback((id?: string) => {
    navigation.current++;
    jobReader.reset();
    selectedRef.current = id;
    setSelectedId(id);
    if (id) localStorage.setItem(JOB_KEY, id);
    else localStorage.removeItem(JOB_KEY);
    setJob(undefined);
    setJobError(undefined);
    setEvents([]);
    setSentSteers([]);
    setShowOperations(false);
    setContinueSession(undefined);
    setSentSession(undefined);
  }, [jobReader]);

  const addWorkspace = useCallback(async (kind: "new" | "existing") => {
    const answer = window.prompt(kind === "new"
      ? "新工作区名称（将在电脑默认工作区目录下创建）"
      : "电脑上已有目录的绝对路径（例如 /home/me/project）");
    const value = answer?.trim();
    if (!value) return;
    const origin = navigation.current;
    setWorkspaceBusy(true);
    try {
      const reply = await api.addProject(kind === "new" ? { name: value } : { path: value });
      if (navigation.current !== origin) return;
      void refresh();
      clearSelection();
      setSessionListError(undefined);
      setSessions([]);
      setProject(reply.project);
      projectRef.current = reply.project;
      sessionPinned.current = true;
      setTab("live");
      notify(`工作区已${reply.created ? "创建" : "添加"}：${reply.project}`);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), true);
    } finally { setWorkspaceBusy(false); }
  }, [refresh, notify, clearSelection]);

  // Poll by workspace identity, not the fresh node object returned every 4s.
  const sessionProject = ready && node ? project || node.project || "" : undefined;
  useEffect(() => {
    setSessionsLoaded(false);
    setSessions([]);
    setSessionListError(undefined);
    setJobsLoaded(false);
    setJobs([]);
    setJobsError(undefined);
    if (sessionProject === undefined) return;
    const stopSessions = pollMobileList(8000, signal => api.sessions(sessionProject, 60, signal), list => {
      setSessions(list.filter(item => item.running || item.messages > 0));
      setSessionsLoaded(true);
    }, setSessionListError);
    // A slow task queue should not delay the first transcript or mark the node offline.
    const stopJobs = pollMobileList(4000, signal => api.mobileJobs(sessionProject, signal), list => {
      setJobs(list);
      setJobsLoaded(true);
      const selected = list.find(item => item.id === selectedRef.current);
      if (selected) setJob(current => current?.id === selected.id && current.updated_at <= selected.updated_at
        ? { ...current, ...selected } : current);
    }, setJobsError);
    return () => { stopJobs(); stopSessions(); };
  }, [scope, sessionProject]);

  // Landing on a device with an empty composer hid a day of work behind 设置.
  // The list is newest-first, so the newest session is what "open this device"
  // means; an explicitly chosen session or a running job keeps the live view.
  // A job still loading counts as live: tapping a job used to clear the session
  // pointer, and the auto-pick took the gap to adopt an unrelated session as
  // the conversation the next instruction would be appended to.
  useEffect(() => {
    const next = pickDefaultSession({
      sessions,
      pinned: sessionPinned.current,
      current: continueSession,
      jobSelected: Boolean(selectedId),
    });
    if (next && next.project === sessionProject) setContinueSession(next);
  }, [sessionProject, sessions, continueSession, selectedId]);

  const chooseNode = useCallback((id: string) => {
    if (id === (localStorage.getItem(NODE_KEY) ?? "")) { void refresh(); return; }
    overview.current?.abort();
    prompts.current?.abort();
    clearSelection();
    setNodeScope(id || undefined, accountId);
    setScope(id || undefined);
    if (id) localStorage.setItem(NODE_KEY, id);
    else localStorage.removeItem(NODE_KEY);
    setNode(undefined);
    setConnected(false);
    setConnectionError(undefined);
    setApprovals([]);
    setQuestions([]);
    setQuestionDrafts({});
    setJobs([]);
    setSessions([]);
    sessionPinned.current = false;
    setProject("");
    projectRef.current = "";
  }, [NODE_KEY, accountId, clearSelection, refresh]);

  const discovery = useRef<AbortController | undefined>(undefined);
  const [relayError, setRelayError] = useState<string>();
  const refreshRelayNodes = useCallback(async () => {
    if (!accountId || (discovery.current && !discovery.current.signal.aborted)) return;
    const controller = new AbortController();
    discovery.current = controller;
    try {
      const { status, payload } = await mobileRead(async signal => {
        const response = await fetch(relayAccountPath("/relay/nodes", accountId), { signal, cache: "no-store", redirect: "error" });
        const payload = response.ok ? await response.json() as { ok?: boolean; account_id?: string; e2ee?: number; nodes?: SealedDevice[] } : undefined;
        return { status: response.status, payload };
      }, controller.signal);
      if (controller.signal.aborted) return;
      if (status === 401) { onExpired(); return; }
      if (!payload?.ok || !Array.isArray(payload.nodes)) throw new Error(`设备列表读取失败 (HTTP ${status})`);
      if (!payload.account_id) throw new Error("请先升级中继，无法确认设备归属");
      if (payload.account_id !== accountId) { onExpired(); return; }
      if (payload.e2ee !== 1) throw new Error("请先升级中继，旧版不支持端到端加密");
      const nodes = await unlockDevices(accountId, payload.nodes, controller.signal);
      if (controller.signal.aborted) return;
      setRelayNodes(nodes);
      // A replacement node must never inherit a removed node's selected job.
      const stored = localStorage.getItem(NODE_KEY) ?? "";
      const selected = nodes.find(item => item.id === stored);
      const next = (selected ?? nodes.find(item => item.online && !item.locked))?.id ?? "";
      if (selected?.locked) {
        setNode(undefined);
        setConnected(false);
      }
      if (next !== stored) chooseNode(next);
      setDiscovered(true);
      setRelayError(undefined);
    } catch (error) {
      // A broken relay connection is not evidence of a direct LAN server.
      if (!controller.signal.aborted) setRelayError(error instanceof Error ? error.message : String(error));
    } finally {
      if (discovery.current === controller) discovery.current = undefined;
    }
  }, [NODE_KEY, accountId, chooseNode, onExpired]);

  const removeDevice = useCallback(async (name: string, ids: string[]) => {
    if (!accountId || !window.confirm(`撤销「${name}」的授权？\n这台电脑的 ${ids.length} 个工作区实例及共用令牌的实例将断开，需重新绑定才能接入。不会停止本机任务或删除文件。`)) return;
    try {
      let removed = false;
      for (const id of new Set(ids)) {
        const path = relayAccountPath(`/api/account/devices/${encodeURIComponent(id)}`, accountId);
        const response = await fetch(path, { method: "DELETE", redirect: "error", cache: "no-store" });
        if (response.status === 401) { onExpired(); return; }
        const result = await response.json() as { ok?: boolean; removed?: boolean; error?: string };
        if (!response.ok || !result.ok || typeof result.removed !== "boolean") throw new Error(result.error || "未收到撤销确认，请刷新设备列表");
        // One revocation may already have removed several sibling instances.
        removed ||= result.removed;
      }
      notify(removed ? "电脑授权已撤销" : "设备记录已变更，请核对设备列表", !removed);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), true);
    } finally {
      discovery.current?.abort();
      await refreshRelayNodes();
    }
  }, [accountId, notify, onExpired, refreshRelayNodes]);

  useEffect(() => () => prompts.current?.abort(), [ready, scope]);
  const refreshApprovals = useCallback(async () => {
    if (prompts.current && !prompts.current.signal.aborted) return;
    const controller = new AbortController();
    prompts.current = controller;
    try {
      const [pendingApprovals, pendingQuestions] = await mobileRead(signal => Promise.all([
        api.approvals(undefined, signal), api.questions(undefined, signal),
      ]), controller.signal);
      if (controller.signal.aborted) return;
      setApprovals(pendingApprovals);
      setQuestions(pendingQuestions);
    } catch { /* transient */ }
    finally { if (prompts.current === controller) prompts.current = undefined; }
  }, []);

  // Initial load: relay detection first, because it decides whether a node has
  // to be selected before any other call can succeed.
  useEffect(() => {
    void refreshRelayNodes();
    return () => discovery.current?.abort();
  }, [refreshRelayNodes]);

  useEffect(() => {
    if (!ready) return;
    void refresh();
    void refreshApprovals();
    const id = selectedRef.current;
    if (id) void loadJob(id).catch(() => undefined); // Offline is not a deleted task.
  }, [ready, scope, refresh, loadJob, refreshApprovals]);

  // Keep polling: the stream carries the detail, polling is the safety net for
  // a phone that was asleep, changed networks, or lost a frame.
  useEffect(() => {
    const sync = (): void => {
      if (document.hidden) return;
      if (!discovered || relayMode) void refreshRelayNodes();
      if (!ready) return;
      if (!overview.current) void refresh();
      void refreshApprovals();
      const id = selectedRef.current;
      if (id) void loadJob(id).catch(() => undefined);
    };
    const visible = (): void => { if (!document.hidden) sync(); };
    const timer = setInterval(sync, 4000);
    window.addEventListener("online", sync);
    window.addEventListener("pageshow", sync);
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", sync);
      window.removeEventListener("pageshow", sync);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [discovered, ready, refresh, refreshApprovals, refreshRelayNodes, relayMode, loadJob]);

  // Session detail is not a mesh job. It owns its own bounded, paged reader.
  const follower = useRef<ReturnType<typeof followTranscript> | null>(null);
  const { sessionDetail, sessionError, loadOlder, olderError, loadingOlder } =
    useMobileHistory(scope, ready ? continueSession : undefined, follower);

  // Live stream.
  useEffect(() => {
    if (!ready) return;
    let source: EventSource | PairedEvents | undefined;
    let stopped = false;
    const batch = createLiveEventBatch(() => selectedRef.current,
      records => setEvents(current => mergeEvents(current, records)));
    const streamUrl = scope ? `/api/events?node=${encodeURIComponent(scope)}` : "/api/events";
    const connect = (): void => {
      if (stopped) return;
      source = accountId ? new PairedEvents(accountId, scope!) : new EventSource(streamUrl);
      source.onopen = () => {
        setLive(true);
        const id = selectedRef.current;
        if (!stopped && id) void loadJob(id).catch(() => undefined);
      };
      source.onerror = () => setLive(false);
      source.addEventListener("job-event", message => {
        try {
          const data = JSON.parse((message as MessageEvent).data) as { id: string; seq: number; event: JobStreamRecord["event"] };
          if (!stopped) batch.push(data.id, { seq: data.seq, at: Date.now() / 1000, event: data.event });
        } catch { /* malformed frame */ }
      });
      source.addEventListener("job", message => {
        try {
          const next = jobFromFrame(JSON.parse((message as MessageEvent).data));
          if (!next) return;
          setJobs(current => {
            if (projectRef.current && next.project_id !== projectRef.current) return current;
            const index = current.findIndex(item => item.id === next.id);
            if (index < 0) return [next, ...current];
            const copy = [...current];
            copy[index] = next;
            return copy;
          });
          if (next.id !== selectedRef.current) return;
          setJob(current => ({ ...(current ?? next), ...next }));
          if (!ACTIVE_STATUS.has(next.status)) {
            batch.flush();
            void loadJob(next.id).catch(() => undefined);
          }
        } catch { /* ignore */ }
      });
      source.addEventListener("chat", message => {
        try {
          const payload = JSON.parse((message as MessageEvent).data) as { message: { from: string; text: string } };
          notify(`📨 ${payload.message.from}: ${payload.message.text}`);
        } catch { /* ignore */ }
      });
    };
    connect();
    return () => { stopped = true; batch.clear(); source?.close(); setLive(false); };
    // Reconnection reloads authoritative detail, never a captured event cursor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, scope, accountId, loadJob, notify]);

  const sessionLive = continueSession && sessionDetail?.live?.running ? sessionDetail.live : undefined;
  const { label, attention } = phoneActivity(job, sessionDetail, approvals, questions);
  const liveLabel = ready && connected && !jobError && !sessionError ? label : "";
  const cancelId = job && ACTIVE_STATUS.has(job.status) ? job.id : sessionLive?.jobId;
  const waiting = Boolean(liveLabel && attention);

  // A phone that keeps its thumb still should still see the newest line: the
  // transcript follows the tail unless the reader has scrolled up.
  // Attach when both elements are mounted, and detach when the tab changes.
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!scroller || !content || tab !== "live") {
      if (scroller) scroller.scrollTop = 0;
      return;
    }
    const handle = followTranscript(scroller, content);
    follower.current = handle;
    return () => { handle.dispose(); follower.current = null; };
  }, [scroller, content, tab]);
  const pinToBottom = useCallback(() => { follower.current?.pin(); }, []);
  // Opening a saved session or a running job lands on its newest line, and a
  // task that keeps writing stays there until the reader scrolls away.
  useEffect(() => { pinToBottom(); }, [job?.id, continueSession?.id, pinToBottom]);

  // Keep the WebView awake for the task, not for individual output chunks.
  useEffect(() => {
    reportNativeStatus(liveLabel ? { working: true, label: liveLabel } : { working: false });
  }, [liveLabel]);
  useEffect(() => { if (waiting) setShowOperations(false); }, [waiting]);
  const pendingApprovals = approvals;
  const pendingQuestions = questions;
  const answerQuestion = async (id: string, answer: string): Promise<void> => {
    try {
      await api.answerQuestion(id, answer);
      setQuestions(current => current.filter(item => item.id !== id));
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  };
  const { messages, operations } = useMemo(() => phoneConversation(job
    ? mobileJobTimeline(job, events, sentSteers) : sessionDetail ? sessionTimeline(sessionDetail) : []),
    [job, events, sentSteers, sessionDetail]);

  // A finished task is the one thing a phone should notice without watching.
  const lastStatus = useRef<string | undefined>(undefined);
  useEffect(() => {
    const status = job?.status;
    if (!status || status === lastStatus.current) return;
    const previous = lastStatus.current;
    lastStatus.current = status;
    if (!previous || ACTIVE_STATUS.has(status)) return;
    if (status === "done") notify("✅ 任务已完成");
    else if (status === "failed") notify("❌ 任务失败", true);
    else if (status === "paused") notify("⏸ 任务已暂停，可继续");
    if (document.hidden) {
      navigator.vibrate?.(status === "done" ? 120 : [80, 60, 80]);
      document.title = `${status === "done" ? "✅" : status === "failed" ? "❌" : "⏸"} luban`;
    }
  }, [job?.status, notify]);

  const selectJob = useCallback((id: string) => {
    clearSelection(id);
    void loadJob(id).catch(() => undefined);
    setTab("live");
    pinToBottom();
  }, [clearSelection, loadJob, pinToBottom]);

  // A follow-up instruction belongs to the conversation the reader is looking
  // at: the opened session, or the session of the job that carries the previous
  // turn. Sending used to clear that pointer, so the second instruction started
  // a new session instead of appending to the one on screen.
  const continuation = useMemo<Continuation | undefined>(() => {
    const onScreen = continuationForPrompt({ picked: continueSession, job, sessions });
    if (onScreen) return onScreen;
    // The job just sent may still be in flight (or the node is offline), so its
    // session has to survive until the job detail can name it itself.
    return sentSession && sentSession.jobId === selectedId ? sentSession : undefined;
  }, [continueSession, job, sessions, sentSession, selectedId]);

  const mode = mobileTaskMode(permission, node, job, sessionDetail);
  const allCommands = mode === "personal" && node?.phone_allow_all_commands === true;
  const modeLabel = mode === "chat" ? "仅聊天" : mode !== "personal" ? MODE_LABELS[mode]
    : allCommands ? "允许所有命令"
    : node?.personal_permission === "allow" ? "普通工具自动放行" : node?.personal_permission === "edits" ? "自动编辑" : "按规则确认";
  const waitingForSessions = !selectedId && !continueSession && !sessionPinned.current && !sessionsLoaded;
  const connecting = !discovered ? !relayError : ready && !node && !connectionError;
  const target = mobilePromptTarget(job, sessionLive);
  const steerJobId = target.kind === "steer" ? target.jobId : undefined;
  const waitMessage = target.kind === "wait" ? target.message : undefined;
  const waitingForTarget = !ready || !node || !connected || waitingForSessions || resuming || target.kind === "wait"
    || Boolean(selectedId && (job?.id !== selectedId || jobError))
    || Boolean(continueSession && (!sessionDetail || sessionError));
  const submit = useCallback(async () => {
    if (submittingRef.current || localStorage.getItem(PENDING_KEY)) {
      notify("请先核对上次发送结果，勿重复发送", true);
      return;
    }
    const instruction = draft.trim();
    if (!instruction) return;
    if (waitingForTarget) {
      notify(waitMessage ?? "请等待电脑连接和会话同步（指令已留在输入框）", true);
      return;
    }
    const origin = navigation.current;
    const projectId = continuation?.project || project;
    localStorage.setItem(PENDING_KEY, JSON.stringify({ instruction, node: scope, project: projectId, job: steerJobId }));
    submittingRef.current = true;
    setSubmissionPending(true);
    setBusy(true);
    // The phone may lose only the reply. Bound the wait, never repeat a POST.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60_000);
    try {
      const reply = steerJobId
        ? await api.steer(steerJobId, instruction, "steer", undefined, controller.signal)
        : await api.submit({
          instruction, project_id: projectId, mode, interaction: "on",
          ...(continuation ? { session_id: continuation.id } : {}),
        }, controller.signal);
      if (!reply.job_id) throw new Error("电脑未返回任务编号");
      if (steerJobId && (reply.ok !== true || reply.job_id !== steerJobId || !("input_id" in reply)
          || typeof reply.input_id !== "string" || !reply.input_id.trim() || reply.delivery !== "steer")) {
        throw new Error("电脑未确认补充指令，请先核对原任务记录");
      }
      const stillHere = navigation.current === origin && localStorage.getItem(NODE_KEY) === (scope ?? null);
      if (stillHere && !steerJobId) localStorage.setItem(JOB_KEY, reply.job_id);
      localStorage.removeItem(PENDING_KEY);
      setSubmissionPending(false);
      if (stillHere) setDraft(current => current === draft ? "" : current);
      if ("input_id" in reply) {
        // Reopened sessions have their own paged history. A steer must not
        // replace that view or reset the selected job's live replay cursor.
        if (stillHere && selectedRef.current === reply.job_id) {
          const input = { id: reply.input_id, text: instruction, at: Date.now() / 1000 };
          setSentSteers(current => [...current, input]);
        }
        notify(stillHere ? "补充指令已发送，模型会在下一步看到" : "补充指令已发给原任务");
        return;
      }
      if (!stillHere) {
        notify(`已提交至 ${projectId}，可在任务列表查看 ${reply.job_id}`);
        return;
      }
      selectJob(reply.job_id);
      setSentSession(continuation ? { ...continuation, jobId: reply.job_id } : undefined);
      if (!reply.interactive) notify("服务器未启用交互审批：本任务按自动放行执行");
    } catch (error) {
      // A definite refusal is safe to correct. A lost or malformed response is not.
      if (error instanceof ApiError && [400, 401, 403, 404, 409, 413, 422].includes(error.status)
          && navigation.current === origin && localStorage.getItem(NODE_KEY) === (scope ?? null)) {
        localStorage.removeItem(PENDING_KEY);
        setSubmissionPending(false);
        if (steerJobId && error.status === 409) {
          if (selectedRef.current === steerJobId) void loadJob(steerJobId).catch(() => undefined);
          notify(/^(job is already |Agent is finishing)/u.test(error.message)
            ? "任务正在结束或已结束，补充未发送。已保留输入，可在原会话继续发送。"
            : "当前任务暂时无法接收补充，已保留输入，请稍后重试。", true);
          return;
        }
      }
      notify(controller.signal.aborted ? "发送超时，请先核对任务和对话记录" : error instanceof Error ? error.message : String(error), true);
    } finally {
      clearTimeout(timeout);
      submittingRef.current = false;
      setBusy(false);
    }
  }, [draft, project, mode, scope, waitingForTarget, waitMessage, steerJobId, continuation, selectJob, loadJob, notify]);

  const cancel = useCallback(async () => {
    if (!cancelId || !window.confirm("停止电脑上的当前任务？已完成的修改会保留。")) return;
    try { await api.cancel(cancelId); notify("已请求取消任务"); }
    catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [cancelId, notify]);

  const resume = async (): Promise<void> => {
    if (!selectedId || !job?.session_id || waitingForTarget || submittingRef.current || localStorage.getItem(PENDING_KEY)) return;
    const origin = navigation.current;
    localStorage.setItem(PENDING_KEY, JSON.stringify({ job: selectedId, node: scope }));
    submittingRef.current = true;
    setSubmissionPending(true);
    setResuming(true);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60_000);
    try {
      // Continue the saved checkpoint, never send the instruction as a new job.
      const reply = await api.resume(selectedId, controller.signal);
      if (reply.job_id !== selectedId) throw new Error("电脑未确认原任务编号");
      localStorage.removeItem(PENDING_KEY);
      setSubmissionPending(false);
      if (navigation.current !== origin) return;
      selectJob(selectedId); // The daemon may have dropped its old event buffer.
      notify("已继续原任务");
    } catch (error) {
      if (navigation.current !== origin) return;
      if (error instanceof ApiError && [400, 401, 403, 404, 409, 413, 422].includes(error.status)) {
        localStorage.removeItem(PENDING_KEY);
        setSubmissionPending(false);
      }
      notify(error instanceof ApiError ? error.message : "继续执行结果未知，请先核对原任务状态", true);
      void loadJob(selectedId).catch(() => undefined);
    } finally {
      clearTimeout(timeout);
      submittingRef.current = false;
      setResuming(false);
    }
  };

  const decide = useCallback(async (id: string, decision: "once" | "tool" | "always" | "deny") => {
    try {
      await api.decide(id, decision);
      setApprovals(current => current.filter(item => item.id !== id));
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  }, [notify]);

  const composerRef = useRef<HTMLTextAreaElement>(null);

  const openDevice = useCallback((id: string) => {
    chooseNode(id);
    setTab("live");
    setTimeout(() => composerRef.current?.focus(), 60);
  }, [chooseNode]);

  const logout = useCallback(async () => {
    if (!accountId || !window.confirm("退出会清除此账号在本机的草稿和任务选择，不会撤销电脑授权或停止任务。确认退出？")) return;
    try {
      const response = await fetch(relayAccountPath("/api/auth/logout", accountId), { method: "POST", redirect: "error", cache: "no-store" });
      if (response.status !== 401 && (!response.ok || !(await response.json()).ok)) throw new Error("logout failed");
      if (localStorage.getItem(ACCOUNT_KEY) === accountId) syncMobileAccount();
      onExpired();
    } catch {
      notify("中继未确认退出，请检查网络后重试", true);
    }
  }, [accountId, notify, onExpired]);

  useEffect(() => {
    const element = composerRef.current;
    if (!element || globalThis.CSS?.supports?.("field-sizing", "content")) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(132, element.scrollHeight)}px`;
  }, [draft]);

  /** Switching the session also drops the job, replay and detail of the old one. */
  const chooseSession = (next?: SessionSummary): void => {
    clearSelection();
    sessionPinned.current = true;
    setContinueSession(next);
    setTab("live");
    if (next) { projectRef.current = next.project; setProject(next.project); }
  };

  const dotClass = !connected ? "offline" : live ? "online" : "";
  const title = tab === "live" ? (continueSession?.title || continuation?.title || job?.title || "新会话")
    : { devices: "设备", jobs: "任务", approvals: "待处理", settings: "设置" }[tab];
  const context = [node?.name, continuation?.project || project].filter(Boolean).join(" · ");
  const activeJobs = jobs.filter(item => ACTIVE_STATUS.has(item.status)).length;
  const modelCatalog = node?.models ?? [];
  const relayMachines = useMemo(() => groupRelayMachines(relayNodes), [relayNodes]);
  const routesByMachine = useMemo(() => new Map(relayMachines.map(machine => [machine.machineId,
    machineWorkspaceRoutes(machine).filter(route => !scratchWorkspace(route.path)).map(route =>
      machine.members.some(member => member.id === route.nodeId && member.online) ? route : { ...route, nodeId: machine.id })] as const)), [relayMachines]);
  const activeModel = modelCatalog.find(item => item.id === node?.model_id);
  const effortChoices: Array<ReasoningEffort | null> = [null, ...(activeModel?.reasoning_efforts ?? [])];

  return (
    <div className={`m-app ${tab === "live" ? "m-app-compose" : ""}`}>
      {/* One line of orientation, nothing more: the transcript is the page. */}
      <header className="m-head">
        <button type="button" className="m-head-bar" onClick={() => setTab("devices")} title="切换工作区或会话">
          <span className="m-session-title">{title}</span>
          <span className={`m-dot ${dotClass}`} aria-hidden="true" />
          <span className="m-head-device">{context || (connectionError ? "未连接" : relayMode && discovered && !ready ? "请选择并配对电脑" : "连接中")}</span>
        </button>
        {tab === "live" && <button className="m-session-new" aria-label="新会话" onClick={() => chooseSession()}>
          <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M13 4H7a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-6M10 14l.6-3L18.8 2.8a1.7 1.7 0 0 1 2.4 2.4L13 13.4Z" />
          </svg>
        </button>}
      </header>

      <main className="m-main" ref={setScroller}>
        <div className="m-main-inner" ref={setContent}>
          {connecting && <MobileLoading inline>{discovered ? "正在连接电脑…" : "正在查找设备…"}</MobileLoading>}
          {relayError && <div className="m-banner warn" role="alert">设备列表暂不可用：{relayError}
            <button className="m-btn" onClick={() => void refreshRelayNodes()}>重试</button>
          </div>}
          {sessionListError && (tab === "live" || tab === "settings") && <div className="m-banner warn">
            会话列表读取失败：{sessionListError}（正在重试）
            {waitingForSessions && <button className="m-btn" onClick={() => chooseSession()}>新建会话</button>}
          </div>}
          {tab !== "settings" && discovered && relayMode && relayNodes.length === 0 && !relayError && (
            <div className="m-banner warn">
              这个账号还没有授权的电脑。请在自己的电脑上登录同一账号，确认授权并重启 luban，再在电脑终端运行 luban pair。
              <div className="m-banner-actions"><button className="m-btn" onClick={() => setTab("settings")}>查看添加电脑步骤</button></div>
            </div>
          )}
          {tab !== "devices" && relayMode && !ready && relayNodes.length > 0 && (
            <div className="m-banner warn">请先在「设备」中配对电脑。
              <button className="m-btn" onClick={() => setTab("devices")}>前往配对</button>
            </div>
          )}
          {!connected && connectionError && ready && (
            <div className="m-banner warn">连接失败：{connectionError}<div className="m-banner-actions"><button className="m-btn" onClick={() => void refresh()}>重试</button></div></div>
          )}

          {tab === "live" && (
            <>
              {node && waitingForSessions && !sessionListError && <MobileLoading>正在读取最近会话…</MobileLoading>}
              {selectedId && ready && !job && !jobError && <MobileLoading>正在读取任务进度…</MobileLoading>}
              {selectedId && jobError && <div className="m-banner warn" role="alert">
                任务同步失败：{jobError}（正在重试，不会取消电脑上的任务）
                <div className="m-banner-actions">
                  <button className="m-btn" onClick={() => void loadJob(selectedId).catch(() => undefined)}>重试</button>
                  <button className="m-btn" onClick={() => chooseSession()}>新建会话</button>
                </div>
              </div>}
              {continueSession && <>
                {sessionError && <div className="m-banner warn">会话同步失败：{sessionError}（正在重试）</div>}
                {!sessionDetail && !sessionError && <MobileLoading>正在读取最近消息…</MobileLoading>}
                {sessionDetail && sessionDetail.page.start > 0 && <div className="m-history-more">
                  {olderError && <div className="m-note" role="alert">{olderError}</div>}
                  {loadingOlder ? <MobileLoading inline>正在读取更早的消息…</MobileLoading>
                    : <button className="m-btn" onClick={() => void loadOlder()}>{olderError ? "重试加载" : "加载更早的消息"}</button>}
                </div>}
              </>}
              {node && !selectedId && !continueSession && !waitingForSessions && (
                <div className="m-empty"><h2>想让电脑做什么？</h2></div>
              )}
              <MobileConversation messages={messages} empty={Boolean(continueSession && sessionDetail && !sessionLive)} />
              {job && (job.status === "paused" || job.status === "failed") && job.session_id && (
                <button className="m-btn primary" disabled={waitingForTarget || submissionPending} onClick={() => void resume()}>
                  {resuming ? "正在继续…" : "继续原任务"}
                </button>
              )}
            </>
          )}

          {tab === "devices" && (
            <>
              <p className="m-note">选择电脑下的工作区，点会话直接继续；也可以在工作区里新建会话。</p>
              {discovered && !relayMode && (
                <div className="m-card"><h3>{node?.name || "当前电脑"}</h3>
                  <MobileWorkspaces online={connected} selectedProject={project} selectedSession={continueSession?.id}
                    onOpen={(target, session) => { chooseSession(session); projectRef.current = target; setProject(target); }}
                    onAdd={kind => void addWorkspace(kind)} />
                </div>
              )}
              {relayMachines.map(machine => {
                if (machine.locked && accountId) return <LockedComputer key={machine.machineId} id={machine.machineId}
                  online={machine.online} onRemove={() => void removeDevice(machine.machineName, machine.members.map(item => item.id))}
                  onPair={async secret => {
                    const device = relayNodes.find(item => item.id === machine.id)!;
                    await pairDevice(accountId, device, secret);
                    discovery.current?.abort();
                    await refreshRelayNodes();
                  }} />;
                const routes = routesByMachine.get(machine.machineId) ?? [];
                const machineCurrent = machine.members.some(member => member.id === scope);
                const selectedProject = machineCurrent && routes.some(route => route.project === project) ? project : undefined;
                const instanceNames = machine.members.map(member => member.workspace.split(String.fromCharCode(92)).join("/").split("/").filter(Boolean).at(-1) || member.workspace);
                return <MobileDeviceCard key={machine.machineId} device={{
                  ...machine,
                  instanceCount: machine.members.length,
                  instanceNames,
                  machineName: machine.machineName,
                }} current={machineCurrent}
                  onOpen={() => openDevice(machine.id)}
                  onJobs={() => { chooseNode(machine.id); setTab("jobs"); }}
                  onRemove={() => void removeDevice(machine.machineName, machine.members.map(member => member.device_id || member.id))}>
                  <MobileWorkspaces nodeId={machine.id} deviceKey={machine.machineId} online={machine.online} routes={routes}
                    onlineNodes={machine.members.filter(member => member.online && !member.locked).map(member => member.id)}
                    selectedProject={selectedProject}
                    selectedSession={machineCurrent ? continueSession?.id : undefined}
                    onOpen={(target, session, liveOwner) => {
                      const owner = liveOwner ?? routes.find(route => route.project === target)?.nodeId ?? machine.id;
                      if (owner !== scope) chooseNode(owner);
                      projectRef.current = target;
                      setProject(target);
                      chooseSession(session);
                    }} onAdd={kind => { if (machine.id !== scope) chooseNode(machine.id); void addWorkspace(kind); }} />
                </MobileDeviceCard>;
              })}
            </>
          )}

          {tab === "jobs" && (
            <>
              {node && !jobsLoaded && !jobsError && <MobileLoading>正在读取任务列表…</MobileLoading>}
              {jobsError && <div className="m-banner warn" role="alert">任务列表同步失败：{jobsError}（正在重试）</div>}
              {jobsLoaded && !jobsError && jobs.length === 0 && <div className="m-empty"><h2>还没有任务</h2><p>输入指令后，任务会出现在这里。</p></div>}
              {jobs.map(item => (
                <button className={`m-job ${item.id === selectedId ? "active" : ""}`} key={item.id} onClick={() => selectJob(item.id)}>
                  <div className="m-job-title">{item.title || item.instruction || item.id}</div>
                  <div className="m-job-meta">
                    <span className={`m-chip ${item.status}`}>{STATUS_LABELS[item.status] ?? item.status}</span>
                    <span>{relativeTime(item.created_at)}前</span>
                    <span>{item.project_id}</span>
                    {(item.resume_count ?? 0) > 0 && <span>继续 {item.resume_count} 次</span>}
                  </div>
                </button>
              ))}
            </>
          )}

          {tab === "approvals" && (
            <>
              {pendingApprovals.length + pendingQuestions.length === 0 && <div className="m-empty"><h2>没有待回答的请求</h2><p>Agent 需要你的决定时会在这里询问。</p></div>}
              {pendingQuestions.map(item => <div className="m-approval" key={item.id}>
                <h3>{item.question}</h3>
                <div className="risk">任务 {item.job_id}</div>
                <div className="m-approval-actions">
                  {item.options.map(option => <button className="m-btn" key={option.label}
                    title={option.description} onClick={() => void answerQuestion(item.id, option.label)}>
                    {option.label}{option.description ? ` · ${option.description}` : ""}
                  </button>)}
                </div>
                <div className="m-approval-actions">
                  <input className="m-input" aria-label="自定义回答" placeholder="或输入自己的答案"
                    value={questionDrafts[item.id] ?? ""}
                    onChange={event => setQuestionDrafts(current => ({ ...current, [item.id]: event.target.value }))} />
                  <button className="m-btn primary" disabled={!(questionDrafts[item.id] ?? "").trim()}
                    onClick={() => void answerQuestion(item.id, questionDrafts[item.id] ?? "")}>发送</button>
                </div>
              </div>)}
              {pendingApprovals.map(item => (
                <div className="m-approval" key={item.id}>
                  <h3>{item.tool === "model_consent" ? "确认模型服务地址" : toolLabel(item.tool)}</h3>
                  <div className="risk">风险：{item.risk} · 任务 {item.job_id}</div>
                  {item.once_only && <p style={{ overflowWrap: "anywhere" }}>{item.description}</p>}
                  {item.tool !== "model_consent" && <pre>{JSON.stringify(item.args, null, 2)}</pre>}
                  <div className="m-approval-actions">
                    <button className="m-btn primary" onClick={() => void decide(item.id, "once")}>
                      {item.tool === "model_consent" ? "同意本进程在此工作区使用" : "允许一次"}
                    </button>
                    {!item.once_only && <><button className="m-btn ok" onClick={() => void decide(item.id, "always")}>本会话允许</button>
                    <button className="m-btn" onClick={() => void decide(item.id, "tool")}>该工具都允许</button></>}
                    <button className="m-btn danger" onClick={() => void decide(item.id, "deny")}>拒绝</button>
                  </div>
                </div>
              ))}
            </>
          )}

          {tab === "settings" && (
            <>
              {nativeShell && (
                <div className="m-card">
                  <h3>App</h3>
                  <p className="m-note">连接状态、外观、刷新页面和连接记录在 App 菜单里；右上角 ⋮ 也是同一个菜单。</p>
                  <div className="m-row" style={{ marginBottom: 0 }}>
                    <button type="button" className="m-btn" onClick={() => openNativeMenu()}>打开 App 菜单</button>
                  </div>
                </div>
              )}
              <div className="m-card">
                <h3>派活</h3>
                <MobileCollapse label="会话" ariaLabel="继续会话"
                  summary={continueSession ? `继续：${continueSession.title}` : "新会话"}>
                  <button type="button" className={`m-pick ${continueSession ? "" : "active"}`}
                    onClick={() => chooseSession(undefined)}>
                    <span className="m-pick-title">新会话</span>
                    <span className="m-pick-meta">从空白开始，不带历史</span>
                  </button>
                  {node && !sessionsLoaded && !sessionListError && <MobileLoading inline>正在读取会话…</MobileLoading>}
                  {sessions.slice(0, 8).map(item => (
                    <button key={item.id} type="button"
                      className={`m-pick ${item.id === continueSession?.id ? "active" : ""}`}
                      onClick={() => chooseSession(item)}>
                      <span className="m-pick-title">{item.title}</span>
                      <span className="m-pick-meta">{item.project}{item.updatedAt ? ` · ${relativeTime(Date.parse(item.updatedAt) / 1000)}前` : ""}</span>
                    </button>
                  ))}
                </MobileCollapse>
                <label className="m-field">
                  <span>项目</span>
                  <select value={project} onChange={event => {
                    clearSelection();
                    sessionPinned.current = false;
                    projectRef.current = event.target.value;
                    setProject(event.target.value);
                  }} aria-label="项目">
                    {Object.keys(mobileProjects(node)).length === 0 && <option value="">电脑当前工作区</option>}
                    {Object.entries(mobileProjects(node)).map(([name, path]) => <option key={name} value={name}>{name} · {path}</option>)}
                  </select>
                </label>
                <label className="m-field">
                  <span>权限</span>
                  <select value={permission} onChange={event => setPermission(event.target.value as MobileTaskMode)} aria-label="权限">
                    {(Object.keys(MODE_LABELS) as MobileTaskMode[]).map(key => <option key={key} value={key}>{MODE_LABELS[key]}</option>)}
                  </select>
                </label>
                <p className="m-note">当前：{modeLabel}。{permission === "personal" && (mode === "agent"
                  ? "电脑未共享普通工具权限。" : allCommands ? "新任务可跨目录执行命令，不再逐条确认。请在电脑端撤销。"
                  : mode === "personal" ? "沿用电脑的普通工具规则，保留命令检查。" : "保留当前会话的限制。")}</p>
                <div className="m-workspace-actions">
                  <button type="button" className="m-btn" disabled={workspaceBusy} onClick={() => void addWorkspace("new")}>＋ 新建工作区</button>
                  <button type="button" className="m-btn" disabled={workspaceBusy} onClick={() => void addWorkspace("existing")}>＋ 添加已有目录</button>
                </div>
              </div>
              <div className="m-card">
                <h3>外观</h3>
                <div className="m-choices" role="group" aria-label="主题">
                  {THEME_OPTIONS.map(option => (
                    <button
                      key={option.value}
                      className={`m-choice ${look.mode === option.value ? "active" : ""}`}
                      aria-pressed={look.mode === option.value}
                      disabled={look.locked}
                      onClick={() => chooseAppearance(option.value)}
                    >{option.label}</button>
                  ))}
                </div>
                <p className="m-note" style={{ marginBottom: 0 }}>
                  {look.locked
                    ? `主题由 luban App 控制，当前为${look.theme === "dark" ? "深色" : "浅色"}；可在 App 的「外观设置」里切换。`
                    : look.mode === "system"
                      ? `跟随系统，当前${look.theme === "dark" ? "深色" : "浅色"}。`
                      : `已固定为${look.theme === "dark" ? "深色" : "浅色"}。`}
                </p>
              </div>
              {account && (
                <div className="m-card">
                  <h3>账户</h3>
                  <dl className="m-kv">
                    <dt>邮箱</dt><dd>{account.email}</dd>
                    <dt>实例</dt><dd>{relayNodes.length} 个</dd>
                  </dl>
                  <MobileEnrollment account={account} onExpired={onExpired} />
                </div>
              )}
              <div className="m-card">
                <h3>连接</h3>
                {relayMode && relayNodes.length > 1 && (
                  <label className="m-field">
                    <span>电脑</span>
                    <select value={scope ?? ""} onChange={event => chooseNode(event.target.value)} aria-label="选择 luban 实例">
                      {relayNodes.map(item => (
                        <option key={item.id} value={item.id} disabled={item.locked}>{item.online ? "● " : "○ "}{item.name}</option>
                      ))}
                    </select>
                  </label>
                )}
                <dl className="m-kv">
                  <dt>模式</dt><dd>{relayMode ? `中继 · ${location.host || "公网"}` : "直连（局域网）"}</dd>
                  <dt>节点</dt><dd>{node?.name || "—"}</dd>
                  <dt>工作区</dt><dd>{node?.workspace || "—"}</dd>
                  <dt>模型</dt><dd>{node?.model ? `${node.model}${node.provider ? ` · ${node.provider}` : ""}` : "—"}</dd>
                  <dt>版本</dt><dd>v{node?.version || "—"}</dd>
                  <dt>实时流</dt><dd>{live ? "已连接" : "断开"}</dd>
                </dl>
              </div>
              <div className="m-card">
                <h3>模型</h3>
                {connected && node?.provider === "codex" && <MobileCodexQuota key={scope ?? "direct"} scope={scope} />}
                <p className="m-note">切换的是电脑端下一任务使用的模型；电脑端新增或切换模型后，这里会自动同步。</p>
                {modelCatalog.length === 0
                  ? <p className="m-note" style={{ marginBottom: 0 }}>电脑端还没有报告可用模型，请确认 luban 正在运行。</p>
                  : <MobileCollapse label="可选模型" ariaLabel="可选模型"
                    summary={activeModel ? `${activeModel.name}${activeModel.provider ? ` · ${activeModel.provider}` : ""}` : node?.model}>
                  <div className="m-model-list" role="listbox" aria-label="模型">
                    {modelCatalog.map(item => (
                      <button key={item.id} type="button" role="option" aria-selected={item.id === node?.model_id}
                        className={`m-model ${item.id === node?.model_id ? "active" : ""}`}
                        disabled={modelBusy || item.id === node?.model_id}
                        onClick={() => void switchModel(item.id)}>
                        <span className="m-model-main">
                          <strong>{item.name}</strong>
                          <span>{item.provider}{item.reasoning_effort ? ` · ${item.reasoning_effort}` : ""}</span>
                        </span>
                        {item.id === node?.model_id && <span className="m-chip done">当前</span>}
                      </button>
                    ))}
                  </div>
                  {(activeModel?.reasoning_efforts?.length ?? 0) > 0 && (
                    <>
                      <p className="m-note" style={{ margin: "12px 0 6px" }}>推理强度</p>
                      <div className="m-choices" role="group" aria-label="推理强度">
                        {effortChoices.map(level => (
                          <button key={level ?? "default"} type="button" disabled={modelBusy}
                            className={`m-choice ${(node?.reasoning_effort ?? null) === level ? "active" : ""}`}
                            aria-pressed={(node?.reasoning_effort ?? null) === level}
                            onClick={() => void switchModel(activeModel?.id ?? "", level)}>{level ?? "默认"}</button>
                        ))}
                      </div>
                    </>
                  )}
                  </MobileCollapse>}
                {modelBusy && <p className="m-note" style={{ marginBottom: 0 }}>正在切换模型…</p>}
              </div>
              {relayMode && (
                <div className="m-card">
                  <MobileCollapse label={account ? "账户实例" : "中继节点"}
                    summary={[`${relayNodes.length} 个`, relayNodes.find(item => item.id === scope)?.name].filter(Boolean).join(" · ")}>
                    {relayNodes.length === 0 && <p className="m-note">还没有节点连上中继。</p>}
                    {relayNodes.map(item => (
                      <button key={item.id} className={`m-job ${item.id === scope ? "active" : ""}`} onClick={() => item.locked ? setTab("devices") : chooseNode(item.id)}>
                        <div className="m-job-title">{item.online ? "● " : "○ "}{item.name}</div>
                        <div className="m-job-meta"><span>{item.workspace || "—"}</span><span>v{item.version || "—"}</span></div>
                      </button>
                    ))}
                  </MobileCollapse>
                </div>
              )}
              <div className="m-card">
                <h3>本机页面</h3>
                <p className="m-note">同一个任务队列也可以从电脑浏览器打开。</p>
                <div className="m-row" style={{ marginTop: 10, marginBottom: 0 }}>
                  <a className="m-btn" style={{ textAlign: "center", textDecoration: "none" }} href="/">桌面工作台</a>
                  <a className="m-btn" style={{ textAlign: "center", textDecoration: "none" }} href="/diff">代码变更</a>
                </div>
              </div>
              <div className="m-card">
                <h3>使用提示</h3>
                <p className="m-note">在浏览器菜单里选择「添加到主屏幕」，即可像 App 一样全屏打开，并保留登录状态。</p>
                <div className="m-row" style={{ marginTop: 10, marginBottom: 0 }}>
                  {account
                    ? <button className="m-btn" onClick={() => void logout()}>退出登录</button>
                    : <a className="m-btn" style={{ textAlign: "center", textDecoration: "none" }} href="/logout">退出登录</a>}
                </div>
              </div>
            </>
          )}
        </div>
      </main>

      {/* Docked, not in the transcript: on a phone the top of the session is
          scrolled away within seconds, and the composer is where the thumb is. */}
      {tab === "live" && liveLabel && (
        <div className="m-live-dock">
          <div role="status">{waiting
            ? <button className="m-attention" onClick={() => setTab("approvals")}>{liveLabel} ›</button>
            : <><span className="m-spin" aria-hidden="true" />{liveLabel}</>}</div>
          {cancelId && <button className="m-stop" aria-label="停止任务" onClick={() => void cancel()} />}
        </div>
      )}

      <div className="m-compose" hidden={tab !== "live"}>
        {submissionPending && !busy && !resuming && <p className="m-note" role="alert">
          上次发送结果未知，电脑可能已收到。请先核对任务和对话记录，不会自动重发。
          <button className="m-btn" onClick={() => {
            if (!window.confirm("已核对任务和对话记录，确认允许再次发送？")) return;
            localStorage.removeItem(PENDING_KEY);
            setSubmissionPending(false);
          }}>已核对，解除提交保护</button>
        </p>}
        <div className="m-compose-box">
          <textarea
            ref={composerRef}
            value={draft}
            rows={1}
            aria-label="任务指令"
            placeholder={waitMessage ?? (steerJobId ? "给当前任务补充指令…" : continuation ? "继续当前会话…" : "让电脑帮你做什么？")}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit(); }
            }}
          />
          <button className="m-send" disabled={busy || submissionPending || !draft.trim() || waitingForTarget}
            onClick={() => void submit()} aria-label={busy ? "正在提交" : steerJobId ? "发送补充指令" : "发送"}>
            {busy ? <span className="m-spin" aria-hidden="true" /> : "↑"}
          </button>
        </div>
        <div className="m-compose-summary">
          <button type="button" aria-label="派活设置" onClick={() => setTab("settings")}>{modeLabel} ⌄</button>
          {operations.length > 0 && <button type="button" aria-haspopup="dialog" onClick={() => setShowOperations(true)}>操作记录 ›</button>}
        </div>
      </div>

      {showOperations && operations.length > 0 && <MobileOperations operations={operations}
        renderTool={run => <ToolCard run={run} />} onClose={() => setShowOperations(false)} />}

      <nav className="m-tabs">
        <button className={`m-tab ${tab === "live" ? "active" : ""}`} onClick={() => setTab("live")}>
          <span>会话</span>
        </button>
        <button className={`m-tab ${tab === "devices" ? "active" : ""}`} onClick={() => setTab("devices")}>
          <span>设备</span>
        </button>
        <button className={`m-tab ${tab === "jobs" ? "active" : ""}`} onClick={() => setTab("jobs")}>
          <span>任务</span>
          {activeJobs > 0 && <span className="m-badge">{activeJobs}</span>}
        </button>
        <button className={`m-tab ${tab === "approvals" ? "active" : ""}`} onClick={() => setTab("approvals")}>
          <span>待处理</span>
          {pendingApprovals.length + pendingQuestions.length > 0 && <span className="m-badge">{pendingApprovals.length + pendingQuestions.length}</span>}
        </button>
        <button className={`m-tab ${tab === "settings" ? "active" : ""}`} onClick={() => setTab("settings")}>
          <span>设置</span>
        </button>
      </nav>

      {toasts.length > 0 && (
        <div className="m-toasts">
          {toasts.map(toast => <div className={`m-toast ${toast.error ? "error" : ""}`} key={toast.id} onClick={() => setToasts(current => current.filter(item => item.id !== toast.id))}>{toast.text}</div>)}
        </div>
      )}
    </div>
  );
}
