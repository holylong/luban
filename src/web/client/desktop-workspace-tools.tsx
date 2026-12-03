import React, { useEffect, useRef, useState } from "react";
import { desktopErrorText, type DesktopGitChange, type DesktopSearchHit } from "./desktop-bridge";
import type { WorkbenchStore } from "./store";

export function DesktopSearch({ openFile }: Pick<WorkbenchStore, "openFile">): React.ReactElement {
  const [query, setQuery] = useState("");
  const [glob, setGlob] = useState("");
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [results, setResults] = useState<DesktopSearchHit[]>([]);
  const [status, setStatus] = useState("");
  const request = useRef(0);
  async function search(): Promise<void> {
    const id = ++request.current;
    setStatus("正在搜索…");
    setResults([]);
    try {
      const reply = await window.lubanDesktop?.searchFiles?.({ query, glob, regex, caseSensitive });
      if (id !== request.current || !reply) return;
      setResults(reply.results);
      setStatus(reply.truncated ? "显示前 200 条结果" : `${reply.results.length} 条结果`);
    } catch (error) { if (id === request.current) setStatus(desktopErrorText(error)); }
  }
  return <div className="desktop-workspace-tool">
    <form onSubmit={event => { event.preventDefault(); void search(); }}>
      <input aria-label="搜索内容" placeholder="搜索项目内容" value={query} onChange={event => setQuery(event.target.value)} />
      <input aria-label="文件过滤" placeholder="文件过滤，例如 *.ts" value={glob} onChange={event => setGlob(event.target.value)} />
      <div className="desktop-workspace-options">
        <label><input type="checkbox" checked={caseSensitive} onChange={event => setCaseSensitive(event.target.checked)} />区分大小写</label>
        <label><input type="checkbox" checked={regex} onChange={event => setRegex(event.target.checked)} />正则</label>
        <button disabled={!query.trim() || !window.lubanDesktop?.searchFiles}>搜索</button>
      </div>
    </form>
    <div className="desktop-muted" role="status">{status}</div>
    {results.map(hit => <button className="desktop-list-row" key={JSON.stringify([hit.path, hit.line])}
      title={`${hit.path}:${hit.line}`} onClick={() => void openFile(hit.path, hit.line)}>
      <span>{hit.text}</span><small>{hit.path}:{hit.line}</small>
    </button>)}
  </div>;
}

export function DesktopGit({ openFile }: Pick<WorkbenchStore, "openFile">): React.ReactElement {
  const [changes, setChanges] = useState<DesktopGitChange[]>([]);
  const [diff, setDiff] = useState<{ path: string; text: string }>();
  const [status, setStatus] = useState("");
  const request = useRef(0);
  const bridge = window.lubanDesktop;
  async function refresh(): Promise<void> {
    try {
      const reply = await bridge?.gitChanges?.();
      setChanges(reply ?? []);
      setStatus(reply?.length ? "" : "没有工作区改动");
    } catch (error) { setChanges([]); setStatus(desktopErrorText(error)); }
  }
  useEffect(() => { void refresh(); }, [bridge]);
  async function showDiff(path: string, staged: boolean): Promise<void> {
    const id = ++request.current;
    setDiff(undefined);
    try {
      const text = await bridge?.gitDiff?.({ path, staged });
      if (id === request.current) setDiff({ path, text: text || "没有文本差异" });
    } catch (error) { if (id === request.current) setStatus(desktopErrorText(error)); }
  }
  async function stage(path: string, staged: boolean): Promise<void> {
    try {
      await bridge?.gitStage?.({ path, staged });
      setDiff(undefined);
      await refresh();
    } catch (error) { setStatus(desktopErrorText(error)); }
  }
  return <div className="desktop-workspace-tool">
    <div className="desktop-section"><span>源代码管理</span><button onClick={() => void refresh()}>刷新</button></div>
    {status && <div className="desktop-muted" role="status">{status}</div>}
    {changes.map(change => <div className="desktop-git-row" key={change.path}>
      <span title={change.path}>{change.path}</span>
      {bridge?.gitStage && (change.worktree !== " " || change.index === "?") && <button onClick={() => void stage(change.path, true)}>暂存</button>}
      {bridge?.gitStage && change.index !== " " && change.index !== "?" && <button onClick={() => void stage(change.path, false)}>取消暂存</button>}
      {change.index === "?" ? <button onClick={() => void openFile(change.path)}>打开</button> : <>
        {change.index !== " " && <button onClick={() => void showDiff(change.path, true)}>已暂存</button>}
        {change.worktree !== " " && <button onClick={() => void showDiff(change.path, false)}>未暂存</button>}
      </>}
    </div>)}
    {diff && <dialog open className="desktop-git-diff" aria-label={diff.path}>
      <header><b>{diff.path}</b><button onClick={() => setDiff(undefined)}>关闭</button></header>
      <pre>{diff.text}</pre>
    </dialog>}
  </div>;
}
