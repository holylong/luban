import React, { useEffect, useRef, useState } from "react";
import type { WorkbenchStore } from "./store";
import { desktopErrorText } from "./desktop-bridge";
import { Markdown } from "./markdown";
import { Icon } from "./chat-ui";
import { DesktopTerminal } from "./desktop-terminal";
import { subscribeTerminalOpen } from "./terminal-open";
import { terminalLabel, type TerminalTitle } from "./terminal-title";
import { DEFAULT_CONSOLE_HEIGHT, MIN_CONSOLE_HEIGHT, terminalConsoleHeight } from "./desktop-layout";
import { PaneSplitter } from "./desktop-panes";
import type { MeshJob } from "./types";

/**
 * The task tab's job summary. A record can reach the store before the server
 * fills its logs in, and `logs.slice(-30)` used to blank the whole workbench with
 * "Cannot read properties of undefined (reading 'slice')" — one missing field
 * must not cost the operator the window.
 */
export function TaskInfo({ job, model }: { job: MeshJob; model?: string }): React.ReactElement {
  return <>
    <p><b>{job.title || job.id}</b> · {job.status}</p>
    <p>模型：{model} · 工作区：{job.workspace}</p>
    <p>{job.instruction}</p>
    {(job.logs ?? []).slice(-30).map((log, index) => <pre key={index}>{log.level} · {log.msg}</pre>)}
    {job.error && <p className="desktop-error">{job.error}</p>}
  </>;
}

export function ConsoleOutput({ text, raw = false }: { text: string; raw?: boolean }): React.ReactElement {
  return raw ? <pre>{text}</pre> : <div className="desktop-console-markdown"><Markdown text={text} /></div>;
}

interface TerminalTab extends TerminalTitle { id: number; cdTo?: { dir: string; seq: number } }

interface Command { id: string; command: string; output: string; exit?: string }
export function DesktopConsole({ store, height = DEFAULT_CONSOLE_HEIGHT, onHeight = () => undefined, defaultVisible = false, maximized, onMaximize }: {
  store: WorkbenchStore;
  maximized?: boolean;
  onMaximize?(maximized: boolean): void;
  /** Draggable height, owned by the workbench layout so it survives a reload. */
  height?: number;
  onHeight?(height: number): void;
  /** Start expanded; the panel still collapses to its tab bar on demand. */
  defaultVisible?: boolean;
}): React.ReactElement {
  const [visible, setVisible] = useState(defaultVisible);
  const [tab, setTab] = useState<"console" | "task" | "terminal">("console");
  const [terminals, setTerminals] = useState<{ tabs: TerminalTab[]; active?: number }>({ tabs: [] });
  const nextTerminal = useRef(1);
  const activeTab = useRef<HTMLDivElement>(null);
  const workspace = store.node?.workspace || store.node?.projects?.[store.project] || store.project || "";
  const labels = terminals.tabs.map(item => terminalLabel(item, workspace));
  const [scripts, setScripts] = useState<string[]>([]);
  const [command, setCommand] = useState("");
  const [raw, setRaw] = useState(false);
  const [commands, setCommands] = useState<Command[]>([]);
  const [starting, setStarting] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const output = useRef<HTMLDivElement>(null);
  const pendingEvents = useRef<Map<string, { text: string; exit?: string }>>(new Map());
  const bridge = typeof window === "undefined" ? undefined : window.lubanDesktop;
  useEffect(() => {
    if (visible && tab === "console" && bridge) input.current?.focus();
  }, [visible, tab, bridge]);
  useEffect(() => bridge?.onCommandEvent(event => {
    if (event.terminal) return;
    const prior = pendingEvents.current.get(event.id) ?? { text: "" };
    if (event.kind === "output") prior.text = (prior.text + event.text).slice(-200000);
    else prior.exit = event.text;
    pendingEvents.current.set(event.id, prior);
    if (pendingEvents.current.size > 50) pendingEvents.current.delete(pendingEvents.current.keys().next().value!);
    setCommands(current => current.map(item => item.id === event.id ? { ...item, output: prior.text, exit: prior.exit } : item));
  }), [bridge]);
  useEffect(() => {
    const key = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key === "`") { event.preventDefault(); setVisible(current => !current); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const revealTerminal = (dir = "", create = false): void => {
    const id = nextTerminal.current++;
    const target = { cwd: dir, program: undefined, cdTo: dir ? { dir, seq: id } : undefined };
    setTerminals(current => {
      if (!current.tabs.length || create && current.tabs.length < 8) {
        return { tabs: [...current.tabs, { id, ...target }], active: id };
      }
      if (!dir) return current;
      return { ...current, tabs: current.tabs.map(item => item.id === current.active ? { ...item, ...target } : item) };
    });
    setTab("terminal");
    setVisible(true);
    onHeight(terminalConsoleHeight(height, window.innerHeight));
  };
  useEffect(() => subscribeTerminalOpen(dir => revealTerminal(dir)), [height, onHeight]);
  useEffect(() => {
    activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [visible, tab, terminals.active]);
  useEffect(() => {
    if (maximized && (!visible || tab !== "terminal" || !terminals.active)) onMaximize?.(false);
  }, [visible, tab, terminals.active, maximized, onMaximize]);

  const updateTitle = (id: number, { cwd, program }: TerminalTitle): void => {
    setTerminals(current => {
      const tab = current.tabs.find(item => item.id === id);
      if (!tab || (tab.program === program && (cwd === undefined || cwd === tab.cwd))) return current;
      const next = { ...tab, cwd: cwd ?? tab.cwd, program };
      return { ...current, tabs: current.tabs.map(item => item === tab ? next : item) };
    });
  };
  const closeTerminal = (id: number): void => {
    setTerminals(current => {
      const index = current.tabs.findIndex(item => item.id === id);
      const tabs = current.tabs.filter(item => item.id !== id);
      const active = current.active === id ? (tabs[index] ?? tabs.at(-1))?.id : current.active;
      return { tabs, active };
    });
  };
  useEffect(() => { if (output.current) output.current.scrollTop = output.current.scrollHeight; }, [commands, raw]);
  const loadScripts = async (): Promise<void> => {
    setScripts([]);
    try {
      const file = await bridge?.readFile("package.json");
      const value = file && JSON.parse(file.content)?.scripts;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        setScripts(Object.keys(value).filter(name => /^[a-z0-9][a-z0-9:._-]*$/iu.test(name) && typeof value[name] === "string"));
      }
    } catch { /* This workspace might have no package.json. */ }
  };
  const run = async (text = command): Promise<void> => {
    if (!bridge || !text.trim() || starting) return;
    setStarting(true);
    try {
      const { id } = await bridge.runCommand(text);
      const pending = pendingEvents.current.get(id);
      setCommands(current => [...current.slice(-29), { id, command: text, output: pending?.text ?? "", exit: pending?.exit }]);
      setHistory(current => [text, ...current].slice(0, 100)); setHistoryIndex(-1); setCommand("");
    } catch (cause) { store.notify(desktopErrorText(cause), true); }
    finally { setStarting(false); input.current?.focus(); }
  };
  return <section className={`desktop-console${tab === "terminal" ? " terminal" : ""}${visible ? "" : " collapsed"}`} style={{ height: visible ? height : undefined }}>
    {visible && !maximized && <PaneSplitter orientation="horizontal" label="调整控制台高度" value={height} sign={-1}
      onResize={next => onHeight(Math.max(MIN_CONSOLE_HEIGHT, next))} />}
    <div className="desktop-console-tabs">
      <button className={tab === "console" ? "active" : ""} onClick={() => { setTab("console"); setVisible(true); input.current?.focus(); }}>控制台</button>
      <button className={tab === "terminal" ? "active" : ""} onClick={() => revealTerminal()}>终端</button>
      <button className={tab === "task" ? "active" : ""} onClick={() => { setTab("task"); setVisible(true); void loadScripts(); }}>任务信息</button>
      <span className="spacer" />
      {visible && tab === "console" && commands.some(item => item.exit) && <button onClick={() => { setCommands(current => current.filter(item => !item.exit)); }}>清除已结束</button>}
      {visible && tab === "terminal" && terminals.active && onMaximize && <button className="desktop-zoom" aria-pressed={maximized}
        title={maximized ? "还原布局" : "放大终端"} aria-label={maximized ? "还原布局" : "放大终端"}
        onClick={() => onMaximize(!maximized)}><Icon name={maximized ? "restore" : "expand"} size={14} />
        <span>{maximized ? "还原布局" : "放大终端"}</span></button>}
      <button aria-label={visible ? "折叠控制台" : "展开控制台"} onClick={() => setVisible(current => !current)}>{visible ? "⌄" : "⌃"}</button>
    </div>
    {visible && tab === "terminal" && <div className="desktop-terminal-tabs" aria-label="终端会话">
      <div className="desktop-terminal-list">{terminals.tabs.map((item, index) => {
        const active = item.id === terminals.active;
        const { name, title } = labels[index]!;
        const duplicate = labels.some((other, i) => i !== index && other.name === name);
        return <div key={item.id} ref={active ? activeTab : undefined} className={`desktop-terminal-tab${active ? " active" : ""}`}>
          <button type="button" className="desktop-terminal-label" aria-pressed={active} title={title}
            onClick={() => setTerminals(current => ({ ...current, active: item.id }))}>
            <span>{name}</span>{duplicate && <small>· {index + 1}</small>}
          </button>
          {active && <button type="button" className="desktop-terminal-close" title={`关闭 ${title}`}
            aria-label={`关闭终端 ${name}`} onClick={() => closeTerminal(item.id)}>×</button>}
        </div>;
      })}</div>
      <button type="button" title="新建终端" aria-label="新建终端"
        disabled={!bridge || terminals.tabs.length >= 8} onClick={() => revealTerminal("", true)}>＋</button>
    </div>}
    {terminals.tabs.map(item => {
      const active = visible && tab === "terminal" && item.id === terminals.active;
      return <div key={item.id} className="desktop-console-pane" hidden={!active}>
        <DesktopTerminal cdTo={item.cdTo} active={active} maximized={maximized} onTitle={title => updateTitle(item.id, title)} />
      </div>;
    })}
    {visible && <>
      {tab === "console" ? <>
      <div className="desktop-console-format" role="group" aria-label="输出格式"><button aria-pressed={!raw} onClick={() => setRaw(false)}>Markdown</button><button aria-pressed={raw} onClick={() => setRaw(true)}>原始输出</button></div>
      {!bridge && <div className="desktop-console-notice" role="status">命令执行不可用：未检测到桌面连接。浏览器预览不能执行本机命令；请使用 luban 桌面版，若已在桌面版中请重启应用。</div>}
      <div className="desktop-console-output" ref={output}>{!commands.length && <p className="muted">一次性执行命令（不是沙箱）；需要交互、颜色或 cd 请切到「终端」。输出上限 1 MB，超过后自动停止。</p>}{commands.map(item => <div key={item.id}><div className="desktop-command-title"><b>$ {item.command}</b>{!item.exit && <button onClick={() => void bridge?.stopCommand(item.id).catch(cause => store.notify(desktopErrorText(cause), true))}>停止</button>}</div><ConsoleOutput text={item.output} raw={raw} />{item.exit && <small>{item.exit}</small>}</div>)}</div>
      <form className="desktop-command-input" onSubmit={event => { event.preventDefault(); void run(); }}><label htmlFor="desktop-command">命令 $</label><input id="desktop-command" ref={input} aria-label="控制台命令" autoComplete="off" spellCheck={false} placeholder={bridge ? "输入命令，按 Enter 运行（例如 git status）" : "需要 luban 桌面版连接"} value={command} disabled={!bridge} onChange={event => setCommand(event.target.value)} onKeyDown={event => {
        if (event.key === "ArrowUp" && history.length) { event.preventDefault(); const index = Math.min(historyIndex + 1, history.length - 1); setHistoryIndex(index); setCommand(history[index]!); }
        if (event.key === "ArrowDown") { event.preventDefault(); const index = Math.max(historyIndex - 1, -1); setHistoryIndex(index); setCommand(index < 0 ? "" : history[index]!); }
      }} /><button disabled={!bridge || starting || !command.trim()}>运行</button></form>
    </> : <div className="desktop-console-output" hidden={tab !== "task"}>{scripts.length > 0 && <div className="desktop-project-scripts">
        <b>项目脚本</b>
        {scripts.map(name => <button key={name} type="button" disabled={starting} onClick={() => {
          setTab("console");
          void run(`npm run ${name}`);
        }}>{name}</button>)}
      </div>}{store.job ? <TaskInfo job={store.job} model={store.node?.model} /> : <p>在右侧提交任务后，这里显示运行状态与日志。</p>}</div>}
    </>}
  </section>;
}
