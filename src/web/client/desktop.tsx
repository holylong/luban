import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Composer, Toasts, TopBar } from "./app";
import { api } from "./api";
import { Approvals, Questions } from "./inspector";
import { DesktopEditor } from "./desktop-editor";
import { DesktopConsole } from "./desktop-console";
import { SessionView } from "./preview";
import { Select } from "./select";
import { useWorkbench, type WorkbenchStore } from "./store";
import { buildTimeline, Transcript } from "./transcript";
import { DesktopTurn } from "./transcript-rows";
import type { FileEntry, SessionDetail, TimelineItem } from "./types";
import { latestDesktopPlan } from "./desktop-plan";
import { conversationFilters, conversationRows, filterConversations, historyBeforeRun, sessionReplacesReplay, type ConversationFilter } from "./desktop-conversation";
import { STATUS_LABELS } from "./timeline";
import { Icon } from "./chat-ui";
import { pathReference, ReferenceSources, type Reference } from "./desktop-references";
import type { PendingRun } from "./workbench-prompts";
import { DesktopChanges, currentDesktopEdit } from "./desktop-changes";

import { DesktopThemePicker } from "./desktop-theme-picker";
import { DesktopProviderForm } from "./desktop-provider-form";
import { DesktopUpdate } from "./desktop-update";
import { DesktopPlugins } from "./desktop-plugins";
import { clampAgent, clampConsole, clampExplorer, fitLayout, loadLayout, saveLayout, type DesktopLayout } from "./desktop-layout";
import { effectiveTurn, restartGate, turnEntries, type TurnEntry } from "./desktop-turn-nav";
import { PaneSplitter } from "./desktop-panes";
import { folderLabel, reloadPaths, newestListing, sameTree } from "./desktop-tree";
import { DesktopFileIcon } from "./desktop-file-icon";
import { FileMenu, joinPath, menuPosition, nameProblem, parentPath, type FileMenuAction, type FileMenuTarget } from "./desktop-file-menu";
import { desktopAction, desktopErrorText, type DesktopBridge, type DesktopMenuItem } from "./desktop-bridge";
import { closesAfterBlur, closesWithoutWriting, entryName, type FileEdit } from "./desktop-rename";
import { reportPathChange } from "./desktop-path-events";
import { newTaskChord } from "./desktop-shortcuts";
import { copyName, pastePlan, type FileClipboard } from "./desktop-file-actions";
import { openTerminalAt } from "./terminal-open";
import { followEdit, type EditView } from "./desktop-edit-view";
import { openConversationLink } from "./conversation-links";
import { DesktopCodexQuota } from "./desktop-codex-quota";

import { DesktopGit, DesktopSearch } from "./desktop-workspace-tools";

type ExplorerTab = "files" | "sessions" | "search" | "git";

export { folderLabel } from "./desktop-tree";

/** One row of the project dropdown. The folder picker and the new-workspace
 *  creator belong to the same list: both hand the app a root to open. */
export interface WorkspaceMenuEntry {
  action: "open" | "create" | "window";
  label: string;
  hint?: string;
}

/** The dropdown offers only what the installed desktop build can do, so an
 *  older preload cannot render a button that would do nothing. */
export function workspaceMenuEntries(bridge?: DesktopBridge): WorkspaceMenuEntry[] {
  const entries: WorkspaceMenuEntry[] = [{ action: "open", label: "打开文件夹…", hint: "Ctrl+O" }];
  if (bridge?.createWorkspace) entries.push({ action: "create", label: "新建工作区…" });
  if (bridge?.openWorkspaceWindow) entries.push({ action: "window", label: "在新窗口打开…" });
  return entries;
}

/**
 * Desktop mode pins the backend to the folder it was launched with, so the
 * project list cannot switch anything there: the folder picker (same path as
 * 文件 → 打开项目文件夹) is the only honest control. The browser workbench keeps
 * the dropdown because its server really does multiplex projects.
 */
export function ProjectSwitcher({ store }: { store: WorkbenchStore }): React.ReactElement {
  const bridge = typeof window === "undefined" ? undefined : window.lubanDesktop;
  const [error, setError] = useState("");
  const [menu, setMenu] = useState<{ left: number; top: number } | undefined>();
  const trigger = useRef<HTMLButtonElement>(null);
  const holder = useRef<HTMLDivElement>(null);
  const path = store.node?.projects?.[store.project];
  // With a folder already open the button is a label as much as a control, so
  // it names the project instead of repeating the instruction on every window.
  const opened = folderLabel(path) || folderLabel(store.project);
  const entries = workspaceMenuEntries(bridge);

  useEffect(() => {
    if (!menu) return;
    const away = (event: MouseEvent): void => {
      if (!holder.current?.contains(event.target as Node)) setMenu(undefined);
    };
    const key = (event: KeyboardEvent): void => { if (event.key === "Escape") setMenu(undefined); };
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("mousedown", away); window.removeEventListener("keydown", key); };
  }, [menu]);

  if (bridge?.openWorkspace) {
    const fire = async (action: WorkspaceMenuEntry["action"]): Promise<void> => {
      setMenu(undefined);
      try {
        const reply = action === "open" ? await bridge.openWorkspace!()
          : action === "create" ? await bridge.createWorkspace!()
            : await bridge.openWorkspaceWindow!();
        if (!reply.canceled) setError("");
      } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    };
    const toggle = (): void => {
      if (menu) { setMenu(undefined); return; }
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      setMenu(menuPosition(rect.left, rect.bottom + 2, entries.length, viewport));
    };
    return (
      <div className="desktop-project" ref={holder}>
        <label htmlFor="desktop-open-workspace">项目</label>
        <button
          id="desktop-open-workspace"
          ref={trigger}
          className={`desktop-open-workspace ${opened ? "opened" : ""}`}
          aria-haspopup="menu"
          aria-expanded={Boolean(menu)}
          aria-label={opened ? `当前项目 ${opened}，打开项目菜单` : "打开项目菜单"}
          title={opened
            ? `${path ?? store.project} · 打开项目菜单（Ctrl+O 直接换文件夹）`
            : "选择文件夹；桌面端会问你在新窗口打开还是替换当前窗口的项目"}
          onClick={toggle}
        ><span className="desktop-open-workspace-name">{opened || "打开文件夹…"}</span><small aria-hidden="true">{menu ? "▴" : "▾"}</small></button>
        {menu && (
          <div className="desktop-menu" role="menu" style={{ left: menu.left, top: menu.top }}>
            {entries.map(entry => <button
              key={entry.action}
              role="menuitem"
              onClick={() => { void fire(entry.action); }}
            ><span>{entry.label}</span>{entry.hint && <small>{entry.hint}</small>}</button>)}
          </div>
        )}
        <span className="desktop-workspace-path" title={path ?? store.project}>{path ?? store.project}</span>
        {error && <span className="desktop-error" role="alert">{error}</span>}
      </div>
    );
  }
  return (
    <div className="desktop-project">
      <label htmlFor="desktop-project">项目</label>
      <Select id="desktop-project" label="项目" value={store.project}
        options={Object.keys(store.node?.projects ?? {}).length === 0
          ? [{ value: "", label: "当前工作区" }]
          : Object.entries(store.node?.projects ?? {}).map(([name, folder]) => ({ value: name, label: `${name} · ${folder}` }))}
        onChange={next => store.setProject(next)} />
    </div>
  );
}

function Explorer({ store, tab, hidden }: { store: WorkbenchStore; tab: ExplorerTab; hidden: boolean }): React.ReactElement {
  const sources = React.useContext(ReferenceSources);
  const [folders, setFolders] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState<string>();
  const [error, setError] = useState("");
  // Right-click menu, and the inline row that names a new or renamed entry.
  const [menu, setMenu] = useState<{ x: number; y: number; target?: FileMenuTarget } | undefined>();
  const [edit, setEdit] = useState<FileEdit | undefined>();
  // 复制 / 剪切 lives in the tree, not the OS clipboard: a paste duplicates or
  // moves workspace files, and the menu only offers it once it holds something.
  const [clipboard, setClipboard] = useState<FileClipboard>();
  const bridge = typeof window === "undefined" ? undefined : window.lubanDesktop;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const polling = useRef(false);
  // Late answers used to overwrite fresh ones: a poll issued before "新建文件"
  // could land after the refresh and paint the folder without the new file, so
  // the tree contradicted the disk until the next tick. Every load stamps the
  // folders it read with its own sequence number.
  const listingSeq = useRef(0);
  const appliedSeq = useRef<Record<string, number>>({});

  // One listing per folder is cached for rendering, so every reload has to name
  // the folders it refreshes: refreshing only the root kept stale subfolders on
  // screen, which is why a new file needed an app restart to appear.
  const load = useCallback(async (paths: string[], quiet = false): Promise<void> => {
    if (!store.project || !paths.length) return;
    const seq = ++listingSeq.current;
    if (!quiet) setLoading(paths[0]);
    try {
      const results = await Promise.allSettled(paths.map(async path => [path, (await api.workspace(store.project, path)).tree] as const));
      const trees = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
      const accepted: Array<readonly [string, FileEntry[]]> = [];
      for (const [path, tree] of trees) {
        if (!newestListing(appliedSeq.current, path, seq)) continue;
        appliedSeq.current[path] = seq;
        accepted.push([path, tree] as const);
      }
      if (accepted.length) setFolders(current => {
        let next: Record<string, FileEntry[]> | undefined;
        for (const [path, tree] of accepted) {
          if (sameTree((next ?? current)[path], tree)) continue;
          next = { ...(next ?? current), [path]: tree };
        }
        return next ?? current;
      });
      const failed = results.find(result => result.status === "rejected");
      if (failed) { if (!quiet) setError(failed.status === "rejected" ? failed.reason instanceof Error ? failed.reason.message : String(failed.reason) : ""); }
      else setError("");
    } finally { if (!quiet) setLoading(undefined); }
  }, [store.project]);

  useEffect(() => {
    setFolders({});
    setExpanded({});
    expandedRef.current = {};
    appliedSeq.current = {};
    if (store.project) void load([""]);
  }, [store.project, load]);

  // The folder can change on disk while luban runs (a build writes dist/, a
  // formatter adds a file). Poll the root and every expanded folder so the tree
  // stays live without an fs watcher in the sandboxed renderer.
  useEffect(() => {
    if (!store.project || typeof window === "undefined") return;
    const tick = (): void => {
      if (polling.current || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
      polling.current = true;
      void load(reloadPaths(expandedRef.current), true).finally(() => { polling.current = false; });
    };
    const timer = window.setInterval(tick, 2500);
    return () => window.clearInterval(timer);
  }, [store.project, load]);

  // Escape closes the naming row even after focus left it: clicking the
  // transcript, the explorer background or the terminal blurs the input, and a
  // key handler on the input alone then has nothing to receive the key.
  useEffect(() => {
    if (!edit || typeof window === "undefined") return;
    const key = (event: KeyboardEvent): void => { if (event.key === "Escape") setEdit(undefined); };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [edit]);

  const refreshAfter = (dir: string): void => {
    void load([...new Set([dir, ...reloadPaths(expandedRef.current)])]);
  };

  const commitEdit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!edit) return;
    const problem = nameProblem(edit.value);
    if (problem) { store.notify(problem, true); return; }
    const name = edit.value.trim();
    // An unchanged name is a cancel, not a failure: the service answers
    // `from === to` with "already exists", which used to leave the row open
    // with no way out.
    if (closesWithoutWriting(edit, name)) { setEdit(undefined); return; }
    try {
      if (edit.mode === "rename" && edit.path) {
        const to = joinPath(edit.dir, name);
        await desktopAction(bridge?.renameEntry, "重命名")({ from: edit.path, to });
        // The editor follows the file to its new name; without this the tab
        // stayed on the old path and could neither save nor re-read.
        reportPathChange({ kind: "rename", from: edit.path, to });
        store.notify(`已重命名：${name}`);
      } else {
        await desktopAction(bridge?.createEntry, edit.mode === "new-folder" ? "新建文件夹" : "新建文件")({ path: joinPath(edit.dir, name), kind: edit.mode === "new-folder" ? "dir" : "file" });
        store.notify(`${edit.mode === "new-folder" ? "已新建文件夹" : "已新建文件"}：${name}`);
      }
      const dir = edit.dir;
      setEdit(undefined);
      refreshAfter(dir);
    } catch (cause) { store.notify(desktopErrorText(cause, name), true); }
  };

  /** The folder a paste on `target` lands in: the folder itself, the folder a
   *  file lives in, or the workspace root for a right-click on empty space. */
  const pasteDir = (target?: FileMenuTarget): string =>
    !target ? "" : target.type === "dir" ? target.path : parentPath(target.path);
  const takenIn = (dir: string): string[] => (folders[dir] ?? []).map(entry => entry.name);

  const runMenu = async (action: FileMenuAction, target?: FileMenuTarget): Promise<void> => {
    const path = target?.path ?? "";
    try {
      if (action === "open") {
        if (!target) return;
        toggle({ path: target.path, name: entryName(target.path), type: target.type });
        return;
      }
      if (action === "reveal") { await desktopAction(bridge?.revealPath, "在文件管理器中显示")(path); return; }
      if (action === "reference" && target) { sources?.insert.current?.(pathReference(path, target.type === "dir")); return; }
      if (action === "terminal") { openTerminalAt(pasteDir(target)); return; }
      if (action === "refresh") { void load(reloadPaths(expandedRef.current)); return; }
      if (action === "copy-path") {
        const result = await desktopAction(bridge?.copyPath, "复制路径")(path);
        store.notify(result?.path ? `已复制路径：${result.path}` : "已复制路径");
        return;
      }
      if (action === "copy-relative" || action === "copy-name") {
        // The workspace-relative path is exactly what the tree shows, so this is
        // the text to paste into a terminal or an import statement.
        const text = action === "copy-relative" ? path : entryName(path);
        await desktopAction(bridge?.copyText, "复制")(text);
        store.notify(`已复制：${text}`);
        return;
      }
      if (action === "cut" || action === "copy") {
        if (!target) return;
        setClipboard({ paths: [target.path], mode: action === "copy" ? "copy" : "cut" });
        store.notify(action === "copy"
          ? `已复制「${entryName(target.path)}」，在文件夹上右键即可粘贴`
          : `已剪切「${entryName(target.path)}」，在文件夹上右键即可移动`);
        return;
      }
      if (action === "duplicate" && target) {
        const dir = parentPath(target.path);
        const to = joinPath(dir, copyName(entryName(target.path), takenIn(dir)));
        await desktopAction(bridge?.copyEntry, "创建副本")({ from: target.path, to });
        store.notify(`已创建副本：${to}`);
        refreshAfter(dir);
        return;
      }
      if (action === "paste") {
        if (!clipboard) return;
        const dir = pasteDir(target);
        const { steps, blocked } = pastePlan(clipboard, dir, takenIn(dir));
        // One IPC each: a failing entry must not cancel the others silently.
        const moves: Array<{ from: string; to: string }> = [];
        for (const step of steps) {
          if (step.move) {
            const moved = await desktopAction(bridge?.moveEntry, "移动")({ from: step.from, into: dir });
            // The service answers with the entry's new workspace path; fall back
            // to the folder it was pasted into when an older build omits it.
            moves.push({ from: step.from, to: moved?.to ?? joinPath(dir, entryName(step.from)) });
          } else await desktopAction(bridge?.copyEntry, "粘贴")({ from: step.from, to: step.to });
        }
        for (const move of moves) reportPathChange({ kind: "rename", from: move.from, to: move.to });
        if (blocked.length) store.notify(`${blocked.join("、")} 在目标文件夹里已存在，未覆盖`, true);
        if (!steps.length) return;
        if (clipboard.mode === "cut") setClipboard(undefined);
        store.notify(clipboard.mode === "cut"
          ? `已移动 ${steps.length} 项到${dir ? ` ${dir}` : "项目根目录"}`
          : `已粘贴 ${steps.length} 项到${dir ? ` ${dir}` : "项目根目录"}`);
        if (dir) setExpanded(current => ({ ...current, [dir]: true }));
        const sources = clipboard.mode === "cut" ? clipboard.paths.map(sourcePath => parentPath(sourcePath)) : [];
        void load([...new Set([dir, ...sources, ...reloadPaths(expandedRef.current)])]);
        return;
      }
      if (action === "new-file" || action === "new-folder") {
        const dir = pasteDir(target);
        if (dir) {
          setExpanded(current => ({ ...current, [dir]: true }));
          void load([dir]);
        }
        setEdit({ mode: action, dir, value: "" });
        return;
      }
      if (action === "rename" && target) {
        setEdit({ mode: "rename", dir: parentPath(target.path), path: target.path, value: entryName(target.path) });
        return;
      }
      if (action === "trash" && target) {
        const result = await desktopAction(bridge?.trashEntry, "移到废纸篓")(target.path);
        if (result?.ok) {
          reportPathChange({ kind: "remove", path: target.path });
          store.notify(`已移到废纸篓：${target.path}`);
          refreshAfter(parentPath(target.path));
        }
        return;
      }
    } catch (cause) { store.notify(desktopErrorText(cause, path), true); }
  };

  const nameRow = (depth: number): React.ReactElement => (
    <form className="desktop-file-edit" style={{ paddingLeft: 12 + depth * 16 }} onSubmit={event => void commitEdit(event)}>
      <input
        autoFocus
        aria-label="文件名"
        value={edit?.value ?? ""}
        placeholder={edit?.mode === "new-folder" ? "文件夹名" : edit?.mode === "rename" ? "新名字" : "文件名"}
        onChange={event => setEdit(current => current ? { ...current, value: event.target.value } : current)}
        // Losing focus to a real element closes the row; a click on empty space
        // or an alt-tab (`relatedTarget === null`) keeps what was typed, because
        // closing there silently threw the name away.
        onBlur={event => {
          if (closesAfterBlur(event.relatedTarget, event.currentTarget.form)) setEdit(undefined);
        }}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); setEdit(undefined); } }}
      />
    </form>
  );

  const toggle = (entry: FileEntry): void => {
    if (entry.type === "file") { void store.openFile(entry.path); return; }
    const next = !expanded[entry.path];
    setExpanded(current => ({ ...current, [entry.path]: next }));
    // Re-read on every expand: an expanded folder is where a new file lands.
    if (next) void load([entry.path]);
  };

  const draw = (entries: FileEntry[], depth = 0): React.ReactNode => entries.map(entry => {
    const renaming = edit?.mode === "rename" && edit.path === entry.path;
    const creatingHere = edit && edit.mode !== "rename" && edit.dir === entry.path;
    return (
      <React.Fragment key={entry.path}>
        {renaming ? nameRow(depth) : (
          <button
            className={`desktop-file${store.file?.path === entry.path ? " active" : ""}`}
            style={{ paddingLeft: 12 + depth * 16 }}
            onClick={() => toggle(entry)}
            onContextMenu={event => {
              event.preventDefault();
              setMenu({ x: event.clientX, y: event.clientY, target: { path: entry.path, type: entry.type } });
            }}
            title={entry.path}
          >
            <span className="desktop-chevron">{entry.type === "dir" ? expanded[entry.path] ? "⌄" : "›" : ""}</span>
            <DesktopFileIcon path={entry.name} directory={entry.type === "dir"} expanded={Boolean(expanded[entry.path])} />
            <span className="desktop-file-name">{entry.name}</span>
          </button>
        )}
        {entry.type === "dir" && expanded[entry.path] ? <>
          {creatingHere ? nameRow(depth + 1) : null}
          {folders[entry.path] ? draw(folders[entry.path], depth + 1) : null}
        </> : null}
      </React.Fragment>
    );
  });

  return (
    <aside className="desktop-explorer" hidden={hidden} aria-label="工作区侧栏">
      <ProjectSwitcher store={store} />
      <DesktopThemePicker notify={store.notify} />
      <DesktopProviderForm store={store} />
      {tab === "search" && <DesktopSearch key={store.project} openFile={store.openFile} />}
      {tab === "git" && <DesktopGit key={store.project} openFile={store.openFile} />}
      {tab === "files" && <>
        <div className="desktop-section">
          <span>项目文件</span>
          <button title="刷新文件树（含已展开的目录）" aria-label="刷新文件树" onClick={() => void load(reloadPaths(expandedRef.current))}>↻</button>
        </div>
        <div
          className="desktop-explorer-scroll"
          onContextMenu={event => {
            if ((event.target as HTMLElement).closest(".desktop-file, .desktop-file-edit")) return;
            event.preventDefault();
            setMenu({ x: event.clientX, y: event.clientY });
          }}
        >
          {error && <div className="desktop-error">{error}</div>}
          {loading === "" && !folders[""] ? <div className="desktop-muted">读取项目文件…</div> : null}
          {folders[""]?.length === 0 && <div className="desktop-muted">项目文件夹为空</div>}
          {edit && edit.mode !== "rename" && edit.dir === "" ? nameRow(0) : null}
          {draw(folders[""] ?? [])}
        </div>
      </>}
      {tab === "sessions" && <div className="desktop-explorer-scroll">
        <button className="desktop-new" onClick={() => { sources?.reveal(); store.startNew(); }}>＋ 新会话</button>
        <ConversationList key={store.project} store={store} />
      </div>}
      {menu && <FileMenu
        x={menu.x}
        y={menu.y}
        target={menu.target}
        bridge={bridge}
        canPaste={Boolean(clipboard)}
        onAction={(action, target) => void runMenu(action, target)}
        onClose={() => setMenu(undefined)}
      />}
    </aside>
  );
}

function pendingLabel(run: PendingRun): string {
  const count = (label: string, n: number) => n > 1 ? `${label} ${n}` : n ? label : "";
  return [count("待选择", run.questions), count("待审批", run.approvals)].filter(Boolean).join(" · ");
}

export function ConversationList({ store }: { store: WorkbenchStore }): React.ReactElement {
  const sources = React.useContext(ReferenceSources);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ConversationFilter>("全部会话");
  const rows = useMemo(() => conversationRows(store.sessions, store.jobs, store.project, store.pending),
    [store.sessions, store.jobs, store.project, store.pending]);
  const entries = filterConversations(rows, filter, query);
  const active = store.activeSessionId || store.selectedId;
  return <>
    <div className="desktop-session-tools">
      <label><Icon name="search" size={14} /><input type="search" aria-label="搜索当前项目会话" placeholder="搜索会话" value={query}
        onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Escape") setQuery(""); }} /></label>
      <div role="group" aria-label="筛选会话">{conversationFilters.map(name => <button key={name} aria-pressed={name === filter}
        onClick={() => setFilter(name)}>{name === "全部会话" ? "全部" : name}</button>)}</div>
    </div>
    {!entries.length && <div className="desktop-muted">{!rows.length ? "还没有会话" : "没有匹配的会话"}</div>}
    {entries.map(entry => {
      const { waiting, job } = entry;
      const state = waiting ? "waiting" : entry.active ? "running" : job?.status;
      const status = waiting ? pendingLabel(waiting) : job ? STATUS_LABELS[job.status] : "历史会话";
      const open = (): void => {
        sources?.reveal();
        if (waiting) store.selectJob(waiting.jobId);
        else if (entry.sessionId) store.openSession(entry.sessionId);
        else if (job) store.selectJob(job.id);
      };
      return <button key={entry.id} className={`desktop-list-row desktop-conversation${entry.id === active ? " active" : ""}`}
        title={`${entry.title} · ${status}`} aria-current={entry.id === active ? "true" : undefined} onClick={open}>
        <span>{entry.title || "未命名会话"}</span>
        {state && <i className={`desktop-run-dot ${state}`} aria-hidden="true" />}
        {waiting ? <small className="desktop-waiting">{status}</small> : <small className="desktop-run-status">{status}</small>}
      </button>;
    })}
  </>;
}

/** Saved transcript shown in the agent column, with the composer wired to continue it. */
export function DesktopSessionHistory({ session, concise = false }: { session: SessionDetail; concise?: boolean }): React.ReactElement | null {
  const count = (Array.isArray(session.messages) ? session.messages : []).filter(message => message.role !== "system").length;
  if (!count) return null;
  return <div className="desktop-session-panel">
    <div className="desktop-session-note">下面的输入框会继续这段会话：已带上此前 {count} 条消息与工具结果，不另开新会话。</div>
    {/* The saved transcript obeys 极简模式 too, so turning it on mid-run hides
        the older tool rows immediately instead of only the new ones. */}
    <SessionView session={session} concise={concise} />
  </div>;
}

/**
 * Right column. Picking a saved session puts its transcript here and points the
 * shared composer at it, so the click continues the conversation instead of
 * opening a read-only page in the code area.
 */
export function DesktopQuestions({ store }: { store: WorkbenchStore }): React.ReactElement | null {
  const dialog = React.useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (store.questions.length && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [store.questions.length]);
  if (!store.questions.length) return null;
  return <dialog ref={dialog} className="desktop-question-dialog" aria-label="Agent 等待你的选择"
    onCancel={event => event.preventDefault()}>
    <Questions store={store} />
    <p className="desktop-muted">选择一个选项或输入自己的答案，Agent 将收到回答并继续。</p>
    <button className="action" onClick={() => void store.cancel()}>取消当前任务</button>
  </dialog>;
}

/**
 * What the composer's 工作区 choice means for this window.
 *
 * A desktop window serves exactly one root: the tree is listed from it, the
 * editor reads through it and the agent works inside it. Picking a workspace
 * therefore has to move the window, otherwise the tree moves to the new project
 * while every file the editor opens still resolves inside the old folder — the
 * symptom being a file tree that updates but an editor that stays empty.
 */
export type ProjectSwitch = { kind: "unknown" } | { kind: "same-root" } | { kind: "switch-root"; path: string };

const sameFolder = (a: string, b: string): boolean =>
  a.replace(/[\\/]+$/u, "") === b.replace(/[\\/]+$/u, "");

export function projectSwitch(
  node: { projects?: Record<string, string>; workspace?: string } | undefined,
  project: string,
): ProjectSwitch {
  const path = node?.projects?.[project];
  if (!path) return { kind: "unknown" };
  const root = node?.workspace;
  if (root && sameFolder(root, path)) return { kind: "same-root" };
  return { kind: "switch-root", path };
}

/** How the renderer acts on a switch: reload the window, or just relabel. */
export function workspaceSwitchAction(plan: ProjectSwitch, canReload: boolean): "notify" | "reload" | "project" {
  if (plan.kind === "unknown") return "notify";
  if (plan.kind === "switch-root") return canReload ? "reload" : "project";
  return "project";
}

export function AgentPanel({ store, timeline }: { store: WorkbenchStore; timeline: TimelineItem[] }): React.ReactElement {
  // Ignore a superseded replay without navigating away or resetting the draft.
  // Progress frames must not rebuild a long saved prefix on every delta.
  const replay = sessionReplacesReplay(store.session, store.job, store.events) ? undefined : store.job;
  const history = useMemo(() => store.session ? historyBeforeRun(store.session, replay, store.events) : undefined,
    [store.session, replay?.id, replay?.session_id, replay?.created_at, replay?.instruction]);
  const sessionId = store.activeSessionId;
  const title = store.session?.title || store.sessions?.find(row => row.id === sessionId)?.title || store.job?.title;
  const historyPanel = useMemo(() => {
    if (history) return <DesktopSessionHistory session={history} concise={store.concise} />;
    if (!sessionId) return undefined;
    if (!store.sessionError) return <div className="desktop-muted" role="status">正在读取历史消息…</div>;
    return <button className="desktop-earlier" onClick={() => store.openSession(sessionId)} title={store.sessionError}>未能读取历史消息，点击重试</button>;
  }, [history, store.concise, sessionId, store.sessionError, store.openSession]);
  const panel = useRef<HTMLDivElement>(null);
  const [selectedTurn, setSelectedTurn] = useState<string>();
  const [restartPoint, setRestartPoint] = useState<{ session: SessionDetail; target: TurnEntry; turn: number }>();
  const threadKey = store.selectedId || sessionId;
  React.useLayoutEffect(() => {
    setSelectedTurn(undefined);
    setRestartPoint(undefined);
  }, [store.project, threadKey]);
  const turns = useMemo(() => turnEntries(history, replay, timeline, Boolean(history && history !== store.session)),
    [history, replay, timeline, store.session]);
  // What the nav bar acts on. A conversation opens with nothing picked, so the
  // newest restartable question is the default target: 从这里重问 used to sit
  // disabled until the operator found the ↑/↓ buttons, and a disabled button
  // swallows the click that was supposed to explain what to do.
  const picked = effectiveTurn(turns, selectedTurn);
  const selected = picked.turn;
  const gateFor = (turn?: TurnEntry): ReturnType<typeof restartGate> => restartGate({
    connected: store.connected,
    busy: store.busy,
    queued: store.queued?.length ?? 0,
    session: store.session,
    job: store.job,
    turn,
  });
  const gate = gateFor(selected);
  // A navigation click can reveal a previously unmounted batch. Only scroll
  // once React has actually inserted the target, never on a streaming update.
  React.useLayoutEffect(() => {
    for (const row of panel.current?.querySelectorAll<HTMLElement>("[data-user-turn]") ?? []) {
      if (row.dataset.userTurn === picked.turn?.key) row.dataset.turnSelected = "true";
      else delete row.dataset.turnSelected;
    }
  }, [picked.turn?.key, turns.length, threadKey, store.concise]);
  React.useLayoutEffect(() => {
    if (selectedTurn) panel.current?.querySelector('[data-turn-selected="true"]')?.scrollIntoView({ block: "center" });
  }, [selectedTurn]);
  const show = (key: string): void => setSelectedTurn(key);
  const move = (direction: -1 | 1): void => {
    const next = turns[picked.position < 0 ? (direction < 0 ? turns.length - 1 : 0) : picked.position + direction];
    if (next) show(next.key);
  };
  const startRestart = (): void => {
    if (restartPoint) {
      store.notify(`正在改写第 ${restartPoint.turn} 条：改好后按 Enter 发送，或点上面的「取消」放弃`);
      return;
    }
    if (!selected || !store.session) { store.notify(gate.ok ? "这段会话里还没有可以重问的问题" : gate.reason, true); return; }
    if (!gate.ok) { store.notify(gate.reason, true); return; }
    setRestartPoint({ session: store.session, target: selected, turn: picked.position + 1 });
    store.notify(`从第 ${picked.position + 1} 条重新提问：在下面的输入框里改写这句话再发送，原会话保留`);
  };

  const plan = replay ? latestDesktopPlan(timeline) : [];
  const bridge = typeof window === "undefined" ? undefined : window.lubanDesktop;
  const switchProject = (next: string): void => {
    const target = projectSwitch(store.node, next);
    const action = workspaceSwitchAction(target, Boolean(bridge?.openWorkspacePath));
    if (action === "notify") { store.notify("这个工作区没有登记的文件夹：请用左侧「项目」菜单打开它", true); return; }
    if (action === "reload" && target.kind === "switch-root") {
      void bridge!.openWorkspacePath!(target.path).catch(cause => store.notify(desktopErrorText(cause, target.path), true));
      return;
    }
    store.setProject(next);
  };
  return <div ref={panel} style={{ display: "contents" }} onClick={event => {
    void openConversationLink(event, store);
    // Clicking a question in the transcript picks it as the restart point. The
    // nav arrows used to be the only way to choose one, which nobody discovers;
    // a text selection in progress is left alone.
    if (typeof window !== "undefined" && window.getSelection()?.toString()) return;
    const row = (event.target as HTMLElement | null)?.closest?.("[data-user-turn]") as HTMLElement | null;
    const key = row?.dataset.userTurn;
    if (key && turns.some(turn => turn.key === key)) show(key);
  }}>
    <TopBar store={store} />
    <DesktopCodexQuota provider={store.node?.provider} modelId={store.node?.model_id} />
    {threadKey && <div className="desktop-agent-tabs"><span>{title || "正在打开会话…"}</span><button onClick={store.startNew}>＋ 新会话</button></div>}
    {turns.length > 0 && <div className="desktop-agent-tabs desktop-turn-nav" aria-label="问题导航">
      <button type="button" onClick={() => move(-1)} disabled={picked.position === 0}>↑ 上一条</button>
      <button type="button" onClick={() => move(1)} disabled={picked.position === turns.length - 1}>↓ 下一条</button>
      <span aria-live="polite" className="desktop-turn-count">{selected ? `第 ${picked.position + 1} / ${turns.length} 条` : `共 ${turns.length} 条`}</span>
      {/* Never `disabled`: a dead button is exactly what made this look broken.
          A blocked restart answers the click with the reason instead. */}
      <button type="button" className={`desktop-turn-restart${gate.ok && !restartPoint ? "" : " blocked"}`}
        aria-disabled={!gate.ok || Boolean(restartPoint)}
        title={restartPoint ? `正在改写第 ${restartPoint.turn} 条，改好后按 Enter 发送` : gate.ok ? `从第 ${picked.position + 1} 条重新提问，原会话保留` : gate.reason}
        onClick={startRestart}>从这里重问</button>
    </div>}
    {store.approvals.length > 0 && <div className="desktop-approvals"><Approvals store={store} /></div>}
    <DesktopQuestions store={store} />
    {plan.length > 0 && !store.concise && <details className="desktop-task-plan" open><summary>本轮计划</summary><ol>{plan.map((item, index) => <li key={index} className={item.status}><span>{item.status === "completed" ? "✓" : item.status === "in_progress" ? "◉" : "○"}</span>{item.step}</li>)}</ol></details>}
    <DesktopTurn.Provider key={threadKey} value={selectedTurn ?? ""}>
      <Transcript job={replay} concise={store.concise} events={timeline}
        history={historyPanel}
        onCancel={() => void store.cancel()} onResume={() => void store.resume()} />
    </DesktopTurn.Provider>
    <Composer store={store} onProjectChange={switchProject} restart={restartPoint && {
      text: restartPoint.target.text,
      turn: restartPoint.turn,
      cancel: () => setRestartPoint(undefined),
      send: async (text, images) => {
        const check = gateFor(restartPoint.target);
        if (!check.ok) {
          store.notify(check.reason, true);
          return false;
        }
        // The session snapshot is re-read inside restartAt: the operator typed a
        // new question in between, and the server refuses a stale snapshot.
        const sent = await store.restartAt(text, restartPoint.session, restartPoint.target.index, restartPoint.target.text, images);
        if (sent) setRestartPoint(undefined);
        return sent;
      },
    }} />
  </div>;
}

export function DesktopCodeArea({ store, timeline, hidden }: { store: WorkbenchStore; timeline: TimelineItem[]; hidden?: boolean }): React.ReactElement {
  const [view, setView] = useState<EditView>({ tab: "code" });
  const tab = view.tab;
  const setTab = (tab: EditView["tab"]): void => setView(current => ({ tab, seen: current.seen }));
  const latest = currentDesktopEdit(timeline);
  useEffect(() => { setView({ tab: "code" }); }, [store.project]);
  useEffect(() => {
    setView(current => followEdit(current, store.job?.id ?? "", store.job?.status, latest ? `${latest.id}:${latest.preview}` : undefined));
  }, [store.project, store.job?.id, store.job?.status, latest?.id, latest?.preview]);
  useEffect(() => { if (store.file?.path) setTab("code"); }, [store.fileRequest]);
  return <div className="desktop-code-area">
    <div className="desktop-code-tabs" role="tablist" aria-label="代码工作区">
      <button role="tab" aria-selected={tab === "code"} onClick={() => setTab("code")}>代码</button>
      <button role="tab" aria-selected={tab === "changes"} onClick={() => setTab("changes")}>当前修改</button>
    </div>
    <div className="desktop-code-pane" role="tabpanel" aria-label="代码" hidden={tab !== "code"}>
      <DesktopEditor store={store} activeView={!hidden && tab === "code"} />
    </div>
    <div className="desktop-code-pane" role="tabpanel" aria-label="修改对比" hidden={tab !== "changes"}>
      <DesktopChanges timeline={timeline} />
      {!latest && <div className="desktop-muted">暂无当前修改，完整编辑记录请在 Agent 中查看</div>}
    </div>
  </div>;
}

const viewportWidth = (): number => typeof window === "undefined" ? 1440 : window.innerWidth;
const viewportHeight = (): number => typeof window === "undefined" ? 900 : window.innerHeight;

/**
 * The Creator window is a floating always-on-top overlay: handy while working,
 * in the way in every other moment. This is the visible switch that hides and
 * restores it; the tray and View menu mirror the same state.
 */
export function PetToggle(): React.ReactElement | null {
  const bridge = typeof window === "undefined" ? undefined : window.lubanDesktop;
  const [visible, setVisible] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (!bridge?.petVisible) return;
    void bridge.petVisible().then(setVisible).catch(() => setVisible(undefined));
    return bridge.onPetVisibility?.(setVisible);
  }, [bridge]);
  if (!bridge?.togglePet) return null;
  return <button
    className={`desktop-pet-toggle${visible ? " on" : ""}`}
    aria-pressed={visible === true}
    title={visible ? "隐藏 Creator 悬浮窗（也可从托盘菜单恢复）" : "显示 Creator 悬浮窗"}
    onClick={() => void bridge.togglePet!().then(setVisible).catch(() => setVisible(undefined))}
  >{visible ? "◍ Creator · 显示中" : "◌ Creator · 已隐藏"}</button>;
}

/** One click to the oldest background request even with both panes collapsed.
 * Never open an unrelated dialog over the conversation being read. */
function DesktopPending({ store }: { store: WorkbenchStore }): React.ReactElement | null {
  const background = store.pending?.filter(run => run.jobId !== store.selectedId);
  const first = background?.[0];
  if (!first) return null;
  const summary = background.map(run => `${pendingLabel(run)}：${run.title}`).join("\n");
  return <button type="button" className="desktop-pending" title={summary} aria-live="polite"
    aria-label={`前往${pendingLabel(first)}的会话：${first.title}`} onClick={() => store.selectJob(first.jobId)}>
    <strong>{pendingLabel(first)}</strong><span>{first.title}</span>
    {background.length > 1 && <b>+{background.length - 1}</b>}<span aria-hidden="true">›</span>
  </button>;
}

/**
 * Bottom strip: the connection light, the update dock, the project and the open
 * file.
 *
 * The dock lives here rather than in the explorer because the status bar spans
 * all three columns: a release waiting to be installed has to be visible from
 * the terminal and the conversation too, not only from the file tree.
 */
export function DesktopStatusBar({ store }: { store: WorkbenchStore }): React.ReactElement {
  const cache = (store.events ?? []).reduce((total, { event }) => {
    if (event.kind === "usage" && event.input > 0) {
      total.input += event.input;
      if (event.cached !== undefined) {
        total.cached += event.cached;
        total.reportedInput += event.input;
      }
    }
    return total;
  }, { input: 0, cached: 0, reportedInput: 0 });
  return (
    <footer className="desktop-status">
      <span className={`dot ${store.connected ? "online" : "offline"}`} />
      {store.connected ? "本地 Agent 已连接" : "正在连接本地 Agent"}
      <PetToggle />
      <DesktopPlugins />
      <DesktopUpdate />
      <DesktopPending store={store} />
      {/* The right end carries what is on screen — the cache hit rate of this
          conversation, its root folder and the open file. The connection light
          and the docks belong to luban itself and stay on the left, where they
          are in reach no matter how long the path is. */}
      <div className="desktop-status-right">
        {cache.input > 0 && <span className="desktop-cache-rate"
          title={cache.reportedInput > 0 ? `已上报缓存命中 ${cache.cached.toLocaleString()} / 输入 ${cache.reportedInput.toLocaleString()} token（总输入 ${cache.input.toLocaleString()}）` : "模型未上报缓存命中数据"}>
          缓存命中{cache.reportedInput > 0 && cache.reportedInput < cache.input ? "（部分）" : ""} {cache.reportedInput > 0 ? `${(cache.cached / cache.reportedInput * 100).toFixed(1)}%` : "—"}
        </span>}
        <span className="desktop-status-project" title={store.project || store.node?.workspace || ""}>{store.project || store.node?.workspace || ""}</span>
        <span className="desktop-status-file">{store.file ? `${store.file.lines ?? 0} 行 · ${store.file.language}` : ""}</span>
      </div>
    </footer>
  );
}

export function DesktopTitleBar({ bridge, notify }: { bridge: DesktopBridge; notify: WorkbenchStore["notify"] }): React.ReactElement {
  const [menus, setMenus] = useState<Awaited<ReturnType<NonNullable<DesktopBridge["windowMenu"]>>>>([]);
  const mac = bridge.windowPlatform === "darwin";
  const report = (error: unknown) => notify(desktopErrorText(error, "窗口"), true);
  useEffect(() => {
    if (!mac) void bridge.windowMenu?.().then(setMenus).catch(() => {});
  }, [bridge, mac]);
  const control = (action: "minimize" | "maximize" | "close", label: string) =>
    <button type="button" className={action} aria-label={label} title={label}
      onClick={() => void bridge.windowAction?.(action).catch(report)}><span aria-hidden="true" /></button>;
  return <header className={`desktop-titlebar${mac ? " mac" : ""}`}
    onDoubleClick={event => {
      if (event.target === event.currentTarget) void bridge.windowAction?.("maximize").catch(report);
    }}>
    {!mac && menus.map(menu => <details key={menu.index} name="desktop-window-menu"
      onToggle={event => {
        if (event.target !== event.currentTarget) return;
        if (!event.currentTarget.open) {
          for (const submenu of event.currentTarget.querySelectorAll<HTMLDetailsElement>(".desktop-title-submenu")) submenu.open = false;
          return;
        }
        void bridge.windowMenu?.().then(setMenus).catch(report);
      }}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        event.currentTarget.querySelector("summary")?.focus();
        event.currentTarget.open = false;
      }}>
      <summary>{menu.label}</summary>
      <TitleMenuPanel items={menu.items}
        onSelect={path => void bridge.selectWindowMenu?.(menu.index, path).catch(report)} />
    </details>)}
    <div className="desktop-window-controls">
      {mac && control("close", "关闭")}
      {control("minimize", "最小化")}
      {control("maximize", "最大化或还原")}
      {!mac && control("close", "关闭")}
    </div>
  </header>;
}

/**
 * One desktop menu panel, rendered from the native menu template. Recent
 * entries arrive as a name plus the folder it lives in: the full path used to
 * be the label, so a fixed-width panel cut every row at the same folder and the
 * list read as the same line repeated.
 */
export function TitleMenuPanel({ items, onSelect }: {
  items: DesktopMenuItem[];
  onSelect: (path: number[]) => void;
}): React.ReactElement {
  const fullPath = (item: DesktopMenuItem): string => item.detail ? `${item.detail}/${item.label}` : item.label;
  const renderAction = (entry: DesktopMenuItem): React.ReactElement =>
    <button type="button" key={entry.path.join(".")} title={fullPath(entry)}
      disabled={entry.enabled === false} onClick={event => {
        const rootMenu = event.currentTarget.closest<HTMLDetailsElement>('[name="desktop-window-menu"]');
        if (rootMenu) rootMenu.open = false;
        onSelect(entry.path);
      }}>
      <span className="desktop-title-entry-name">{entry.label}</span>
      {entry.detail && <span className="desktop-title-entry-detail">{entry.detail}</span>}
    </button>;
  return <div className="desktop-title-menu">
    {items.map(item => {
      if (item.separator) return <hr key={item.path.join(".")} />;
      if (!item.children) return renderAction(item);
      return <details className="desktop-title-submenu" name="desktop-file-submenu" key={item.path.join(".")}
        onKeyDown={event => {
          if (event.key !== "Escape" || !event.currentTarget.open) return;
          event.stopPropagation();
          event.currentTarget.querySelector("summary")?.focus();
          event.currentTarget.open = false;
        }}>
        <summary>{item.label}<span aria-hidden="true">›</span></summary>
        <div className="desktop-title-menu desktop-title-submenu-panel">{item.children.map(renderAction)}</div>
      </details>;
    })}
  </div>;
}

export function DesktopApp(): React.ReactElement {
  const store = useWorkbench();
  const openRecentFile = useRef(store.openFile);
  openRecentFile.current = store.openFile;
  useEffect(() => window.lubanDesktop?.onOpenRecentFile?.(path => { void openRecentFile.current(path); }), []);
  useEffect(() => {
    if (!store.project || !window.lubanDesktop) return;
    const path = sessionStorage.getItem("luban.openRecent");
    if (path) {
      sessionStorage.removeItem("luban.openRecent");
      void openRecentFile.current(path);
    }
  }, [store.project]);
  const [explorerTab, setExplorerTab] = useState<ExplorerTab>("files");
  const [explorerVisible, setExplorerVisible] = useState(true);
  const [agentVisible, setAgentVisible] = useState(true);
  // Zoom changes only visibility. Keep the live editor, shell and split sizes.
  const [terminalZoom, setTerminalZoom] = useState(false);
  const editor = useRef<(() => Reference | undefined) | null>(null);
  const terminal = useRef<(() => Reference | undefined) | null>(null);
  const insert = useRef<((item: Reference) => void) | null>(null);
  const sources = useMemo(() => ({ editor, terminal, insert,
    reveal() { setTerminalZoom(false); setAgentVisible(true); } }), []);
  const showSidebar = explorerVisible && !terminalZoom;
  const paneNotice = store.approvals.length > 0 || store.questions.length > 0;
  const showAgent = (agentVisible && !terminalZoom) || paneNotice;
  const showExplorer = (tab: ExplorerTab): void => {
    setTerminalZoom(false);
    setExplorerVisible(!showSidebar || explorerTab !== tab);
    setExplorerTab(tab);
    if (tab === "sessions") store.setSideTab("sessions");
  };
  const [layout, setLayout] = useState<DesktopLayout>(() => loadLayout(viewportWidth() - 48));
  useEffect(() => { saveLayout(layout); }, [layout]);
  useEffect(() => {
    const fit = (): void => setLayout(current => fitLayout(current, viewportWidth() - 48));
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  const resize = (key: keyof DesktopLayout, value: number): void => setLayout(current => ({ ...current, [key]: value }));
  useEffect(() => window.lubanDesktop?.onPetJob?.(id => store.selectJob(id)), [store.selectJob]);
  const timeline = useMemo(() => {
    if (sessionReplacesReplay(store.session, store.job, store.events)) return [];
    const rows = buildTimeline(store.job, store.events);
    // A partial store (tests, an older serialized state) may lack the supplement list.
    const steers = store.steers ?? [];
    if (!steers.length) return rows;
    // A supplement shows the moment the server accepts it. Its own `input` event
    // then replaces the row, so the text stays where the model was told it.
    const at = Date.now() / 1000;
    return [...rows, ...steers.map(item => ({ kind: "user" as const, id: `steer-${item.id}`, text: item.text, at, steer: true }))];
  }, [store.session, store.job, store.events, store.steers]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (newTaskChord(event, event.target)) { event.preventDefault(); sources.reveal(); store.startNew(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [store, sources]);
  // Dragging writes pixel widths; the CSS variables keep the three columns and
  // the split handles in one grid so the borders line up.
  const paneStyle = {
    "--explorer-width": showSidebar ? `${layout.explorer}px` : "0px",
    "--explorer-handle": showSidebar ? "7px" : "0px",
    "--agent-width": showAgent ? `${layout.agent}px` : "0px",
    "--agent-handle": showAgent ? "7px" : "0px",
  } as unknown as React.CSSProperties;

  const bridge = window.lubanDesktop;
  return <ReferenceSources.Provider value={sources}><div className={`desktop-app${bridge?.windowAction ? " desktop-frameless" : ""}`} style={paneStyle}>
    {bridge?.windowAction && <DesktopTitleBar bridge={bridge} notify={store.notify} />}
    <nav className="desktop-activity" aria-label="工作区视图">
      {/* The preload's beforeunload guard already asks about unsaved documents. */}
      <button type="button" title="返回对话页" onClick={() => window.location.assign("?desktop=1")}><Icon name="chat" />对话</button>
      <button type="button" aria-pressed={showSidebar && explorerTab === "files"} onClick={() => showExplorer("files")}><Icon name="folder" />文件</button>
      <button type="button" aria-pressed={showSidebar && explorerTab === "sessions"} onClick={() => showExplorer("sessions")}>
        <Icon name="clock" />会话{store.pending.length > 0 && <span className="desktop-wait-count" aria-label={`${store.pending.length} 个任务等待处理`}>{store.pending.length}</span>}
      </button>
      {bridge?.searchFiles && <button type="button" aria-pressed={showSidebar && explorerTab === "search"} onClick={() => showExplorer("search")}><Icon name="search" />搜索</button>}
      {bridge?.gitChanges && <button type="button" aria-pressed={showSidebar && explorerTab === "git"} onClick={() => showExplorer("git")}><Icon name="branch" />Git</button>}
      <button type="button" onClick={() => openTerminalAt("")}><Icon name="terminal" />终端</button>
      <button type="button" aria-pressed={showAgent} disabled={paneNotice} title={paneNotice ? "AI 助手正在等待你的回复" : "显示或隐藏 AI 助手"}
        onClick={() => { setTerminalZoom(false); setAgentVisible(!showAgent); }}><Icon name="assistant" />AI</button>
    </nav>
    <Explorer store={store} tab={explorerTab} hidden={!showSidebar} />
    {showSidebar && <div className="desktop-explorer-handle">
      <PaneSplitter orientation="vertical" label="调整侧栏宽度" value={layout.explorer}
        onResize={next => resize("explorer", clampExplorer(next, viewportWidth() - 48, layout.agent))} />
    </div>}
    <main className={`desktop-editor${terminalZoom ? " terminal-zoom" : ""}`}>
      <DesktopCodeArea store={store} timeline={timeline} hidden={terminalZoom} />
      <DesktopConsole store={store} height={layout.console} onHeight={value => resize("console", clampConsole(value, viewportHeight()))}
        maximized={terminalZoom} onMaximize={setTerminalZoom} />
    </main>
    {showAgent && <div className="desktop-agent-handle">
      <PaneSplitter orientation="vertical" label="调整 AI 面板宽度" value={layout.agent} sign={-1}
        onResize={next => resize("agent", clampAgent(next, viewportWidth() - 48, layout.explorer))} />
    </div>}
    <aside className="desktop-agent" hidden={!showAgent} aria-label="AI 助手">
      <AgentPanel store={store} timeline={timeline} />
    </aside>
    <DesktopStatusBar store={store} />
    <Toasts store={store} />
  </div></ReferenceSources.Provider>;
}
