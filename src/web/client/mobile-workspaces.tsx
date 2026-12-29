import React, { useEffect, useRef, useState } from "react";
import type { NodeInfo, SessionSummary } from "./types";
import { mobileProjects, scratchWorkspace } from "./mobile-project";
import type { MachineWorkspaceRoute } from "./mobile-machines";
import { MobileCollapse } from "./mobile-collapse";
import { MobileLoading } from "./mobile-loading";
import { relayAccountPath } from "./api";
import { pollMobileList } from "./mobile-read";

const NO_ROUTES: MachineWorkspaceRoute[] = [];

export async function deleteMobileSession(node: string | undefined, session: SessionSummary,
  confirm: (message: string) => boolean = window.confirm.bind(window), fetcher: typeof fetch = fetch): Promise<boolean> {
  if (session.running || !confirm(`删除会话「${session.title || "未命名会话"}」？\n将删除会话及历史记录，无法恢复；不会删除工作区文件。`)) return false;
  const query = new URLSearchParams({ project: session.project, ...(node ? { node } : {}) });
  const response = await fetcher(relayAccountPath(`/api/sessions/${encodeURIComponent(session.id)}/delete?${query}`), { method: "POST", redirect: "error" });
  const body = await response.json();
  if (!response.ok || body?.ok === false) throw new Error(body?.error || `HTTP ${response.status}`);
  return true;
}

export interface WorkspaceEntry {
  project: string;
  path: string;
  source?: string;
  sessions: SessionSummary[];
  error?: string;
}

type WorkspaceRun = { project: string; id: string; owner?: string };
type WorkspaceSnapshot = { node?: string; complete: boolean; runs: WorkspaceRun[] };

function workspaceReader(signal: AbortSignal, fetcher: typeof fetch) {
  return async <T,>(path: string, params: Record<string, string>, node?: string): Promise<T> => {
    const query = new URLSearchParams({ ...params, ...(node ? { node } : {}) });
    const response = await fetcher(relayAccountPath(`${path}?${query}`), { signal, cache: "no-store", redirect: "error" });
    const body = await response.json();
    if (!response.ok || body?.ok === false) throw new Error(body?.error || `HTTP ${response.status}`);
    return body as T;
  };
}

/** Get all live turns, including ones outside the history page or owned by a sibling. */
export async function loadWorkspaceRuns(nodes: (string | undefined)[], signal: AbortSignal, fetcher: typeof fetch = fetch) {
  const read = workspaceReader(signal, fetcher);
  return Promise.all(nodes.map(async (node): Promise<WorkspaceSnapshot> => {
    try {
      const snapshot = await read<{ running: { project: string; id: string; shared?: boolean }[] } | unknown[]>(
        "/api/sessions", { view: "running", limit: "1" }, node);
      if (!Array.isArray(snapshot)) {
        const runs = snapshot.running.map(({ project, id, shared }) => ({ project, id, owner: shared ? undefined : node }));
        return { node, complete: true, runs };
      }
      // Older servers return a plain session page for any view. The regular
      // project reads cover terminal turns; add desktop jobs separately.
      const jobs = await read<{ project_id: string; session_id?: string; status: string; accepts_input?: boolean }[]>(
        "/api/jobs", { summary: "1" }, node);
      const runs = jobs.flatMap(job => job.status === "working" && job.session_id && job.project_id
        ? [{ project: job.project_id, id: job.session_id, owner: job.accepts_input ? node : undefined }] : []);
      return { node, complete: false, runs };
    } catch (error) {
      if (signal.aborted) throw error;
      return { node, complete: false, runs: [] };
    }
  }));
}

/**
 * What actually decides whether the device card reloads.
 *
 * The relay poll hands the card a fresh route array every few seconds, and a
 * route's owning node can move between instances of the same computer. Neither
 * changes which workspaces exist, so neither may reset the open session list.
 */
export function workspaceLoadKey(nodeId: string | undefined, retry: number, routes: MachineWorkspaceRoute[], deviceKey = nodeId): string {
  const workspaces = routes.map(route => `${route.project}\0${route.path}`).sort().join("\n");
  return `${deviceKey ?? ""}\0${retry}\0${workspaces}`;
}

/** An explicit node on every request: browsing another device must never change
 * the console's global API scope, even when several cards load concurrently. */
export async function loadDeviceWorkspaces(node: string | undefined, signal: AbortSignal,
  fetcher: typeof fetch = fetch, routeOverrides: MachineWorkspaceRoute[] = [],
  onEntry?: (entry: WorkspaceEntry) => void): Promise<WorkspaceEntry[]> {
  const read = workspaceReader(signal, fetcher);
  // The per-workspace relay nodes each carry an overlapping project snapshot.
  // Their parent device card passes an explicit union with exact owners.
  const projects = routeOverrides.length
    ? routeOverrides.map(route => [route.project, route.path, route.nodeId] as const)
    : Object.entries(mobileProjects(await read<NodeInfo>("/api/node", {}, node))).filter(([, path]) => !scratchWorkspace(path))
      .map(([project, path]) => [project, path, node] as const);
  const readEntry = async ([project, path, owner]: (typeof projects)[number]): Promise<WorkspaceEntry> => {
    try {
      const sessions = await read<SessionSummary[]>("/api/sessions", { project, limit: "200" }, owner);
      // Drafts that never got a first message (the desktop app writes one on
      // every open, so nearly every workspace collects them) are not something
      // anyone picks from a phone: they have no content and no title. The
      // desktop session list hides them for the same reason.
      const started = sessions.filter(session => session.running || session.messages > 0);
      return { project, path, source: owner, sessions: started.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
    } catch (error) {
      if (signal.aborted) throw error;
      return { project, path, sessions: [], error: error instanceof Error ? error.message : String(error) };
    }
  };
  // Leave connections for the open task and composer. Don't wait for every
  // workspace to answer before making the first available ones usable.
  const entries: WorkspaceEntry[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, projects.length) }, async () => {
    while (next < projects.length) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const index = next++;
      entries[index] = await readEntry(projects[index]);
      if (!signal.aborted) onEntry?.(entries[index]);
    }
  }));
  return entries;
}

/** Only changes in active agents should move existing cards, not a heartbeat. */
export function splitWorkspaces(entries: WorkspaceEntry[], selectedProject?: string, snapshots: WorkspaceSnapshot[] = []) {
  const complete = new Set(snapshots.filter(item => item.complete).map(item => item.node));
  const projects = new Map<string, Map<string, string | undefined>>();
  for (const { project, id, owner } of snapshots.flatMap(item => item.runs)) {
    if (!project || !id) continue;
    const owners = projects.get(project) ?? new Map<string, string | undefined>();
    owners.set(id, owners.get(id) ?? owner);
    projects.set(project, owners);
  }
  const ordered = entries.map(entry => {
    const owners = projects.get(entry.project) ?? new Map<string, string | undefined>();
    // A completed turn may still have running:true in the slower history list.
    const useHistory = !complete.has(entry.source);
    const sessions = entry.sessions.map(session => {
      if (useHistory && session.running && session.id && !owners.has(session.id)) owners.set(session.id, entry.source);
      const running = owners.has(session.id);
      return running === Boolean(session.running) ? session : { ...session, running };
    });
    return { ...entry, sessions, owners, agents: owners.size };
  }).sort((a, b) => b.agents - a.agents || a.project.localeCompare(b.project));
  // Show even a first turn that hasn't appeared in the history page yet.
  const current = (entry: typeof ordered[number]): boolean => entry.agents > 0 || entry.sessions.length > 0
    || Boolean(entry.error) || entry.project === selectedProject;
  return { active: ordered.filter(current), idle: ordered.filter(entry => !current(entry)) };
}

interface MobileWorkspacesProps {
  nodeId?: string;
  /** Stable physical identity rather than the currently live relay instance. */
  deviceKey?: string;
  online: boolean;
  onlineNodes?: string[];
  routes?: MachineWorkspaceRoute[];
  selectedProject?: string;
  selectedSession?: string;
  onOpen(project: string, session?: SessionSummary, liveOwner?: string): void;
  onAdd(kind: "new" | "existing"): void;
}

export function MobileWorkspaces(props: MobileWorkspacesProps): React.ReactElement {
  const count = props.routes?.length;
  return <section className="m-workspaces" aria-label="工作区与会话">
    <MobileCollapse label="工作区与会话" summary={!props.online ? "离线" : [count ? `${count} 个` : undefined, props.selectedProject].filter(Boolean).join(" · ")}>
      <MobileWorkspaceList {...props} />
    </MobileCollapse>
  </section>;
}

function MobileWorkspaceList({ nodeId, deviceKey = nodeId, online, onlineNodes, routes, selectedProject,
  selectedSession, onOpen, onAdd }: MobileWorkspacesProps): React.ReactElement {
  const routeList = routes ?? NO_ROUTES;
  // The device tab rebuilds its route array on every relay poll. Keying the
  // effect on that identity restarted the load, blanked the list and folded the
  // section the user had just opened, which read as data flickering. Only a
  // different workspace set (a real device or route change) resets the view.
  const routeRef = useRef(routeList);
  routeRef.current = routeList;
  const nodeRef = useRef(onlineNodes);
  nodeRef.current = onlineNodes;
  const [runs, setRuns] = useState<WorkspaceSnapshot[]>([]);
  // Do not hold a compact live update behind a slow history page, or keep
  // polling once this device is collapsed, offline or in the background.
  useEffect(() => {
    setRuns([]);
    if (!online) return;
    return pollMobileList(4000, signal => loadWorkspaceRuns(nodeRef.current ?? [nodeId], signal),
      setRuns, error => { if (error) setRuns([]); });
  }, [deviceKey, nodeId, online]);

  const [entries, setEntries] = useState<WorkspaceEntry[]>();
  const loadKey = useRef<string | undefined>(undefined);
  const openSections = useRef<Record<string, boolean>>({});
  const [error, setError] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [retry, setRetry] = useState(0);
  const [deleting, setDeleting] = useState<string>();
  const remove = async (session: SessionSummary): Promise<void> => {
    if (deleting) return;
    setDeleting(`${session.project}\\0${session.id}`);
    setDeleteError("");
    try {
      const owner = routeList.find(route => route.project === session.project)?.nodeId ?? nodeId;
      if (await deleteMobileSession(owner, session)) {
        setEntries(previous => previous?.map(entry => ({ ...entry, sessions: entry.sessions.filter(item => item.id !== session.id || item.project !== session.project) })));
      }
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : String(cause));
    } finally { setDeleting(undefined); }
  };
  const inventoryKey = workspaceLoadKey(nodeId, retry, routeList, deviceKey);
  useEffect(() => {
    const key = inventoryKey;
    if (loadKey.current !== key) {
      loadKey.current = key;
      setEntries(undefined);
    }
    setError("");
    setDeleteError("");
    if (!online) { setEntries(undefined); return; }
    let controller: AbortController | undefined;
    let stopped = false;
    let initial = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async (): Promise<void> => {
      if (document.hidden || stopped || controller) return;
      clearTimeout(timer);
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 15000);
      try {
        const next = await loadDeviceWorkspaces(nodeId, controller.signal, fetch, routeRef.current, initial ? entry => {
          setEntries(previous => [...(previous ?? []).filter(item => item.project !== entry.project), entry]);
        } : undefined);
        if (!controller.signal.aborted) { setEntries(next); setError(""); initial = false; }
      } catch (cause) {
        if (stopped) return;
        setError(controller.signal.aborted ? "读取超时，请重试" : cause instanceof Error ? cause.message : String(cause));
      } finally {
        clearTimeout(timeout);
        controller = undefined;
        if (!stopped) timer = setTimeout(() => void poll(), 8000);
      }
    };
    void poll();
    document.addEventListener("visibilitychange", poll);
    return () => {
      stopped = true;
      controller?.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [nodeId, online, inventoryKey]);

  const { active, idle } = splitWorkspaces(entries ?? [], selectedProject, runs);
  const card = (entry: typeof active[number]): React.ReactElement => <div className="m-workspace" key={entry.project}>
    <div className="m-workspaces-heading"><strong>{entry.project}</strong>
      <button className="m-btn" onClick={() => onOpen(entry.project)}>＋ 新会话</button>
    </div>
    {entry.agents > 0 && <span className="m-chip working">{entry.agents} 个 Agent 正在工作</span>}
    <div className="m-device-path">{entry.path}</div>
    <MobileCollapse label="会话" summary={entry.error ? "读取失败" : `${entry.sessions.length} 个`} ariaLabel={`${entry.project} 的会话`}
      defaultOpen={openSections.current[entry.project] ?? false}
      onToggle={open => { openSections.current[entry.project] = open; }}>
      {entry.error ? <p role="alert" className="m-note">会话读取失败：{entry.error} <button className="m-btn" onClick={() => setRetry(value => value + 1)}>重试</button></p>
        : entry.sessions.length === 0 ? <p className="m-note">{entry.agents > 0
          ? "正在工作的会话还没有同步到历史记录。" : "还没有会话，点「新会话」开始。"}</p>
        : <div className="m-workspace-sessions">{entry.sessions.map(session => <div className="m-session-row" key={session.id}><button type="button"
          className={`m-pick ${selectedProject === entry.project && selectedSession === session.id ? "active" : ""}`}
          onClick={() => onOpen(entry.project, session, entry.owners.get(session.id))}>
          <span className="m-pick-title">{session.title || "未命名会话"}</span>
          {session.running && <span className="m-pick-meta working">正在工作</span>}
        </button><button className="m-btn" aria-label={`删除会话 ${session.title || session.id}`} disabled={session.running || Boolean(deleting)} onClick={() => void remove(session)}>删除</button></div>)}</div>}
      {entry.sessions.length >= 200 && <p className="m-note">显示最近 200 个会话</p>}
    </MobileCollapse>
  </div>;

  return <div className="m-workspaces">
    <div className="m-workspaces-heading"><strong>工作区与会话</strong>
      <button className="m-btn" disabled={!online} onClick={() => onAdd("new")}>＋ 新建工作区</button>
    </div>
    {!online ? <p className="m-note">电脑离线，连接后可查看工作区和会话。</p> : <>
      {error && <div role="alert" className="m-note">读取失败：{error} <button className="m-btn" onClick={() => setRetry(value => value + 1)}>重试</button></div>}
      {deleteError && <div role="alert" className="m-note">删除失败：{deleteError}</div>}
      {(!entries || entries.length < routeList.length) && !error && <MobileLoading inline>正在读取工作区和会话…</MobileLoading>}
      {entries?.length === 0 && <p className="m-note">还没有工作区，可以新建或添加电脑上的已有目录。</p>}
      {active.map(card)}
      {idle.length > 0 && <MobileCollapse label="其他工作区" summary={`${idle.length} 个 · 还没有会话`} ariaLabel="其他工作区">
        {idle.map(card)}
      </MobileCollapse>}
      <MobileCollapse label="更多工作区操作"><button className="m-btn" onClick={() => onAdd("existing")}>＋ 添加已有目录</button></MobileCollapse>
    </>}
  </div>;
}
