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
import type { FileEntry, SessionDetail, TimelineItem } from "./types";
import { latestDesktopPlan } from "./desktop-plan";
import { conversationEntries, historyBeforeRun } from "./desktop-conversation";
import { DesktopChanges, currentDesktopEdit } from "./desktop-changes";

import { DesktopThemePicker } from "./desktop-theme-picker";
import { DesktopUpdate } from "./desktop-update";
import { DesktopPlugins } from "./desktop-plugins";
import { clampAgent, clampConsole, clampExplorer, fitLayout, loadLayout, saveLayout, type DesktopLayout } from "./desktop-layout";
import { PaneSplitter } from "./desktop-panes";
import { reloadPaths, newestListing, sameTree } from "./desktop-tree";
import { DesktopFileIcon } from "./desktop-file-icon";
import { DesktopRecent } from "./desktop-recent";
import { FileMenu, joinPath, menuPosition, nameProblem, parentPath, type FileMenuAction, type FileMenuTarget } from "./desktop-file-menu";
import { desktopAction, desktopErrorText, type DesktopBridge } from "./desktop-bridge";
import { closesAfterBlur, closesWithoutWriting, entryName, type FileEdit } from "./desktop-rename";
import { reportPathChange } from "./desktop-path-events";
import { newTaskChord } from "./desktop-shortcuts";
import { copyName, pastePlan, type FileClipboard } from "./desktop-file-actions";
import { openTerminalAt } from "./terminal-open";
import { followEdit, type EditView } from "./desktop-edit-view";
import { openConversationLink } from "./conversation-links";
import { DesktopCodexQuota } from "./desktop-codex-quota";

type ExplorerTab = "files" | "sessions" | "recent";

/**
 * The last segment of a workspace path, which is what the user names the
 * project by. Keeping it a pure function lets the button label be tested
 * without a renderer.
 */
export function folderLabel(path: string | undefined): string {
  const text = (path ?? "").trim();
  if (!text) return "";
  const parts = text.split(/[\\/]+/u).filter(Boolean);
  return parts.at(-1) ?? "";
}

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

function Explorer({ store }: { store: WorkbenchStore }): React.ReactElement {
  const [aboutOpen, setAboutOpen] = useState(false);
  const [tab, setTab] = useState<ExplorerTab>("files");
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
    <aside className="desktop-explorer">
      <button className="desktop-brand" onClick={() => setAboutOpen(true)} aria-label="关于 luban">
        <span className="desktop-mark">L</span><b>关于 luban</b>
      </button>
      {aboutOpen && <div className="desktop-about-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setAboutOpen(false); }}>
        <section className="desktop-about" role="dialog" aria-modal="true" aria-labelledby="desktop-about-title">
          <button className="desktop-about-close" onClick={() => setAboutOpen(false)} aria-label="关闭">×</button>
          <span className="desktop-mark">L</span>
          <h2 id="desktop-about-title">luban</h2>
          <p>版本 v{store.node?.version ?? "…"}</p>
        </section>
      </div>}
      <ProjectSwitcher store={store} />
      <DesktopThemePicker notify={store.notify} />
      <div className="desktop-explorer-tabs">
        <button className={tab === "files" ? "active" : ""} onClick={() => setTab("files")}>文件</button>
        {window.lubanDesktop?.recentHistory && <button className={tab === "recent" ? "active" : ""} onClick={() => setTab("recent")}>最近</button>}
        <button className={tab === "sessions" ? "active" : ""} onClick={() => { setTab("sessions"); store.setSideTab("sessions"); }}>会话</button>
      </div>
      {tab === "files" && <>
        <div className="desktop-section">
          <span>EXPLORER</span>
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
      {tab === "recent" && <DesktopRecent store={store} />}
      {tab === "sessions" && <div className="desktop-explorer-scroll">
        <button className="desktop-new" onClick={store.startNew}>＋ 新会话</button>
        {conversationEntries(store.sessions, store.jobs, store.project).map(entry => <button key={entry.id} className={`desktop-list-row${store.activeSessionId === entry.id || store.selectedId === entry.job?.id ? " active" : ""}`} onClick={() => entry.sessionId ? void store.openSession(entry.sessionId) : entry.job && store.selectJob(entry.job.id)}>
          <span>{entry.title}</span><small>{entry.job ? `最近一轮 · ${entry.job.status}` : "历史会话"}</small>
        </button>)}
        {!store.sessions.length && !store.jobs.length && <div className="desktop-muted">还没有会话</div>}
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

/** Saved transcript shown in the agent column, with the composer wired to continue it. */
export function DesktopSessionHistory({ session, concise = false }: { session: SessionDetail; concise?: boolean }): React.ReactElement {
  const count = (Array.isArray(session.messages) ? session.messages : []).filter(message => message.role !== "system").length;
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
  const history = store.session ? historyBeforeRun(store.session, store.job) : undefined;
  const plan = latestDesktopPlan(timeline);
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
  return <div style={{ display: "contents" }} onClick={event => { void openConversationLink(event, store); }}>
    <TopBar store={store} />
    <DesktopCodexQuota provider={store.node?.provider} modelId={store.node?.model_id} />
    {store.session && <div className="desktop-agent-tabs"><span>{store.session.title}</span><button onClick={store.startNew}>＋ 新会话</button></div>}
    {store.approvals.length > 0 && <div className="desktop-approvals"><Approvals store={store} /></div>}
    <DesktopQuestions store={store} />
    {plan.length > 0 && !store.concise && <details className="desktop-task-plan" open><summary>本轮计划</summary><ol>{plan.map((item, index) => <li key={index} className={item.status}><span>{item.status === "completed" ? "✓" : item.status === "in_progress" ? "◉" : "○"}</span>{item.step}</li>)}</ol></details>}
    <Transcript job={store.job} concise={store.concise} events={timeline}
      history={history && <DesktopSessionHistory session={history} concise={store.concise} />}
      onCancel={() => void store.cancel()} onResume={() => void store.resume()} />
    <Composer store={store} onProjectChange={switchProject} />
  </div>;
}

export function DesktopCodeArea({ store, timeline }: { store: WorkbenchStore; timeline: TimelineItem[] }): React.ReactElement {
  const [view, setView] = useState<EditView>({ tab: "code" });
  const tab = view.tab;
  const setTab = (tab: EditView["tab"]): void => setView(current => ({ tab, seen: current.seen }));
  const latest = currentDesktopEdit(timeline);
  useEffect(() => { setView({ tab: "code" }); }, [store.project]);
  useEffect(() => {
    setView(current => followEdit(current, store.job?.id ?? "", store.job?.status, latest ? `${latest.id}:${latest.preview}` : undefined));
  }, [store.project, store.job?.id, store.job?.status, latest?.id, latest?.preview]);
  useEffect(() => { if (store.file?.path) setTab("code"); }, [store.file?.path]);
  return <div className="desktop-code-area">
    <div className="desktop-code-tabs" role="tablist" aria-label="代码工作区">
      <button role="tab" aria-selected={tab === "code"} onClick={() => setTab("code")}>代码</button>
      <button role="tab" aria-selected={tab === "changes"} onClick={() => setTab("changes")}>当前修改</button>
    </div>
    <div className="desktop-code-pane" role="tabpanel" aria-label="代码" hidden={tab !== "code"}>
      <DesktopEditor store={store} activeView={tab === "code"} />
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

/**
 * Bottom strip: the connection light, the update dock, the project and the open
 * file.
 *
 * The dock lives here rather than in the explorer because the status bar spans
 * all three columns: a release waiting to be installed has to be visible from
 * the terminal and the conversation too, not only from the file tree.
 */
export function DesktopStatusBar({ store }: { store: WorkbenchStore }): React.ReactElement {
  return (
    <footer className="desktop-status">
      <span className={`dot ${store.connected ? "online" : "offline"}`} />
      {store.connected ? "本地 Agent 已连接" : "正在连接本地 Agent"}
      <PetToggle />
      <DesktopPlugins />
      <DesktopUpdate />
      <span>{store.project || store.node?.workspace || ""}</span>
      <span>{store.file ? `${store.file.lines ?? 0} 行 · ${store.file.language}` : ""}</span>
    </footer>
  );
}

export function DesktopApp(): React.ReactElement {
  const store = useWorkbench();
  const [layout, setLayout] = useState<DesktopLayout>(() => loadLayout(viewportWidth()));
  useEffect(() => { saveLayout(layout); }, [layout]);
  useEffect(() => {
    const fit = (): void => setLayout(current => fitLayout(current, viewportWidth()));
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  const resize = (key: keyof DesktopLayout, value: number): void => setLayout(current => ({ ...current, [key]: value }));
  useEffect(() => window.lubanDesktop?.onPetJob?.(id => store.selectJob(id)), [store.selectJob]);
  const timeline = useMemo(() => buildTimeline(store.job, store.events), [store.job, store.events]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (newTaskChord(event, event.target)) { event.preventDefault(); store.startNew(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [store]);
  // Dragging writes pixel widths; the CSS variables keep the three columns and
  // the split handles in one grid so the borders line up.
  const paneStyle = {
    "--explorer-width": `${layout.explorer}px`,
    "--agent-width": `${layout.agent}px`,
  } as unknown as React.CSSProperties;

  return <div className="desktop-app" style={paneStyle}>
    <Explorer store={store} />
    <PaneSplitter orientation="vertical" label="调整文件树宽度" value={layout.explorer}
      onResize={next => resize("explorer", clampExplorer(next, viewportWidth(), layout.agent))} />
    <main className="desktop-editor">
      <DesktopCodeArea store={store} timeline={timeline} />
      <DesktopConsole store={store} height={layout.console} onHeight={value => resize("console", clampConsole(value, viewportHeight()))} />
    </main>
    <PaneSplitter orientation="vertical" label="调整 Agent 栏宽度" value={layout.agent} sign={-1}
      onResize={next => resize("agent", clampAgent(next, viewportWidth(), layout.explorer))} />
    <aside className="desktop-agent">
      <AgentPanel store={store} timeline={timeline} />
    </aside>
    <DesktopStatusBar store={store} />
    <Toasts store={store} />
  </div>;
}
