import React, { useCallback, useEffect, useRef, useState } from "react";
import { desktopErrorText, type DesktopGitChange, type DesktopGitInfo, type DesktopSearchHit } from "./desktop-bridge";
import type { WorkbenchStore } from "./store";

interface SearchTerms { query: string; glob: string; regex: boolean; caseSensitive: boolean }

export function DesktopSearch({ openFile }: Pick<WorkbenchStore, "openFile">): React.ReactElement {
  const [query, setQuery] = useState("");
  const [glob, setGlob] = useState("");
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [results, setResults] = useState<DesktopSearchHit[]>([]);
  const [status, setStatus] = useState("");
  // Only the newest answer may paint: a slow query must not overwrite the
  // results of a longer one typed after it.
  const request = useRef(0);
  const bridge = window.lubanDesktop;
  const run = useCallback(async (terms: SearchTerms): Promise<void> => {
    const id = ++request.current;
    setStatus("正在搜索…");
    try {
      const reply = await bridge?.searchFiles?.(terms);
      if (id !== request.current || !reply) return;
      setResults(reply.results);
      setStatus(reply.truncated ? `显示前 ${reply.results.length} 条结果` : `${reply.results.length} 条结果`);
    } catch (error) { if (id === request.current) setStatus(desktopErrorText(error)); }
  }, [bridge]);
  // Typing is the search. Waiting for Enter left the panel showing nothing until
  // the button was clicked, and the 搜索 button is now only the "run it now"
  // shortcut for the rare case the debounce is too slow.
  useEffect(() => {
    const terms = { query: query.trim(), glob: glob.trim(), regex, caseSensitive };
    if (!terms.query || !bridge?.searchFiles) {
      request.current++;
      setResults([]);
      setStatus("");
      return;
    }
    const timer = window.setTimeout(() => { void run(terms); }, 250);
    return () => window.clearTimeout(timer);
  }, [query, glob, regex, caseSensitive, bridge, run]);
  const search = (): void => { void run({ query: query.trim(), glob: glob.trim(), regex, caseSensitive }); };
  return <div className="desktop-workspace-tool">
    <form onSubmit={event => { event.preventDefault(); search(); }}>
      <input aria-label="搜索内容" placeholder="搜索项目内容" value={query} onChange={event => setQuery(event.target.value)} />
      <input aria-label="文件过滤" placeholder="文件过滤，例如 *.ts" value={glob} onChange={event => setGlob(event.target.value)} />
      <div className="desktop-workspace-options">
        <label><input type="checkbox" checked={caseSensitive} onChange={event => setCaseSensitive(event.target.checked)} />区分大小写</label>
        <label><input type="checkbox" checked={regex} onChange={event => setRegex(event.target.checked)} />正则</label>
        <button disabled={!query.trim() || !bridge?.searchFiles}>搜索</button>
      </div>
    </form>
    <div className="desktop-muted" role="status">{status}</div>
    {results.map(hit => <button className="desktop-list-row" key={JSON.stringify([hit.path, hit.line])}
      title={`${hit.path}:${hit.line}`} onClick={() => void openFile(hit.path, hit.line)}>
      <span>{hit.text}</span><small>{hit.path}:{hit.line}</small>
    </button>)}
  </div>;
}

/** How far the branch is from its upstream, as the header should read it. */
function driftLabel(info: DesktopGitInfo | undefined): string {
  if (!info) return "";
  if (info.detached) return "游离 HEAD";
  if (!info.branch) return "";
  return [info.branch, info.ahead ? `↑${info.ahead}` : "", info.behind ? `↓${info.behind}` : ""].filter(Boolean).join(" ");
}

export function DesktopGit({ openFile }: Pick<WorkbenchStore, "openFile">): React.ReactElement {
  const [changes, setChanges] = useState<DesktopGitChange[]>([]);
  const [info, setInfo] = useState<DesktopGitInfo>();
  const [diff, setDiff] = useState<{ path: string; text: string }>();
  const [status, setStatus] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"" | "commit" | "push">("");
  const request = useRef(0);
  const bridge = window.lubanDesktop;
  // A background poll refreshes the rows but keeps its hands off the message
  // line: "已提交：…" must survive the next tick instead of blinking away.
  const refresh = useCallback(async (quiet = false): Promise<void> => {
    try {
      const [list, branch] = await Promise.all([bridge?.gitChanges?.(), bridge?.gitInfo?.()]);
      setChanges(list ?? []);
      if (branch) setInfo(branch);
      if (!quiet) setStatus(list?.length ? "" : "没有工作区改动");
    } catch (error) { setChanges([]); if (!quiet) setStatus(desktopErrorText(error)); }
  }, [bridge]);
  useEffect(() => { void refresh(); }, [refresh]);
  // The working tree changes while luban runs (a build, a formatter, the agent's
  // own edits). Polling keeps the panel honest instead of asking for 刷新.
  useEffect(() => {
    if (!bridge?.gitChanges) return;
    const timer = window.setInterval(() => { if (busy === "") void refresh(true); }, 4000);
    return () => window.clearInterval(timer);
  }, [bridge, busy, refresh]);
  const staged = changes.filter(change => change.index !== " " && change.index !== "?").length;
  async function showDiff(path: string, isStaged: boolean): Promise<void> {
    const id = ++request.current;
    setDiff(undefined);
    try {
      const text = await bridge?.gitDiff?.({ path, staged: isStaged });
      if (id === request.current) setDiff({ path, text: text || "没有文本差异" });
    } catch (error) { if (id === request.current) setStatus(desktopErrorText(error)); }
  }
  async function stage(path: string, isStaged: boolean): Promise<void> {
    try {
      await bridge?.gitStage?.({ path, staged: isStaged });
      setDiff(undefined);
      await refresh();
    } catch (error) { setStatus(desktopErrorText(error)); }
  }
  async function commit(): Promise<void> {
    if (!bridge?.gitCommit) return;
    setBusy("commit");
    try {
      const reply = await bridge.gitCommit({ message });
      setMessage("");
      setDiff(undefined);
      setStatus(`已提交：${reply.output}`);
      await refresh();
    } catch (error) { setStatus(desktopErrorText(error)); }
    finally { setBusy(""); }
  }
  async function push(): Promise<void> {
    if (!bridge?.gitPush) return;
    setBusy("push");
    setStatus("正在推送…");
    try {
      const reply = await bridge.gitPush();
      setInfo(reply.info);
      setStatus(`已推送：${reply.output}`);
    } catch (error) { setStatus(desktopErrorText(error)); }
    finally { setBusy(""); }
  }
  return <div className="desktop-workspace-tool">
    <div className="desktop-section"><span>源代码管理{driftLabel(info) ? ` · ${driftLabel(info)}` : ""}</span><button onClick={() => void refresh()}>刷新</button></div>
    {bridge?.gitCommit && <form className="desktop-git-commit" onSubmit={event => { event.preventDefault(); void commit(); }}>
      <input aria-label="提交信息" placeholder={staged ? `提交信息（已暂存 ${staged} 个文件）` : "先暂存要提交的文件"} value={message}
        onChange={event => setMessage(event.target.value)} />
      <div className="desktop-workspace-options">
        <button disabled={busy !== "" || !message.trim() || staged === 0}>{busy === "commit" ? "提交中…" : "提交"}</button>
        {bridge?.gitPush && <button type="button" disabled={busy !== "" || Boolean(info?.detached)}
          title={info?.upstream ? `推送到 ${info.upstream}` : "推送到 origin 并设置上游分支"}
          onClick={() => void push()}>{busy === "push" ? "推送中…" : info?.ahead ? `推送 ↑${info.ahead}` : "推送"}</button>}
      </div>
    </form>}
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
