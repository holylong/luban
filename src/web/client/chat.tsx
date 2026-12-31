import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { redactSecrets } from "../../core/redact";
import { Toasts } from "./app";
import { ChatComposer } from "./chat-composer";
import { ChatSidebar, ProjectMenu } from "./chat-sidebar";
import { chatText, chatTurns, type ChatTurn } from "./chat-turns";
import { chatBrand, Icon, IconButton, Menu } from "./chat-ui";
import { openConversationLink } from "./conversation-links";
import { DesktopTitleBar } from "./desktop";
import { PendingShortcut } from "./inspector";
import { Markdown } from "./markdown";
import { useWorkbench, type WorkbenchStore } from "./store";
import { STATUS_LABELS } from "./timeline";
import { ToolCard } from "./tool-card";

const stamp = (seconds: number) => seconds ? new Date(seconds * 1000).toLocaleString("zh-CN", {
  month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
}) : "";

type Notify = WorkbenchStore["notify"];
async function copy(text: string, notify: Notify, message = "已复制") {
  try {
    if (window.lubanDesktop?.copyText) await window.lubanDesktop.copyText(text);
    else await navigator.clipboard.writeText(text);
    notify(message);
  } catch { notify("复制失败，请选中文字后手动复制", true); }
}

function Feedback({ id, notify }: { id: string; notify: Notify }) {
  const key = `luban.rating:${id}`;
  const [vote, setVote] = useState(() => { try { return localStorage.getItem(key); } catch { return null; } });
  return <>{["有帮助", "没帮助"].map(label => <IconButton icon="up" key={label} label={label} aria-pressed={vote === label} onClick={() => {
    const next = vote === label ? null : label;
    try {
      if (next) localStorage.setItem(key, next); else localStorage.removeItem(key);
      setVote(next);
      notify(next ? "评价已保存在本机" : "已撤销评价");
    } catch { notify("无法保存评价", true); }
  }} />)}</>;
}

export function ChatMessage({ turn, trace, notify }: { turn: ChatTurn; trace: boolean; notify: Notify }) {
  const { question, answer, status, duration } = turn;
  const [expanded, setExpanded] = useState(false);
  const open = expanded || trace;
  const pending = Boolean(status && ["queued", "pending", "working"].includes(status));
  const label = status ? STATUS_LABELS[status] : answer ? "已完成" : "提问";
  const showTime = duration !== undefined ? `，用时 ${duration} 秒` : "";
  return <article className="ch-turn">
    <div className="ch-question">{question.text}
      {question.imageNames?.map((name, i) => <small key={i}>{name.split(/[\\/]/).pop()}</small>)}
    </div>
    <div className="ch-meta ch-question-meta"><time>{stamp(question.at)}</time>
      <IconButton icon="copy" label="复制提问" onClick={() => void copy(question.text, notify)} /></div>
    <button type="button" className="ch-progress" aria-expanded={open} disabled={trace} onClick={() => setExpanded(!expanded)}>
      {pending && <i />}{label}{showTime}<Icon name="down" size={14} />
    </button>
    {open && !turn.trace.length && <p className="ch-empty-trace">本轮没有工具调用记录</p>}
    {turn.trace.map(row => {
      if (row.kind === "tool") {
        // Inline edits stay visible even with process details folded.
        const edit = Boolean(row.run.editPreview);
        return open || edit ? <ToolCard key={`${row.id}-${edit}`} run={row.run} defaultOpen={edit} /> : null;
      }
      if (row.kind === "error" && row.text !== answer?.text) return <p role="alert" key={row.id}>{row.text}</p>;
      return open ? <p className="ch-step" key={row.id}>{row.text}</p> : null;
    })}
    {answer && <div className="ch-reply" data-status={status}><Markdown text={answer.text} plainFiles />
      {!pending && <div className="ch-meta">
        <IconButton icon="copy" label="复制回答" onClick={() => void copy(answer.text, notify)} />
        <Feedback id={question.id} notify={notify} />
        <IconButton icon="share" label="复制本轮对话以分享" onClick={() => void copy(chatText([turn]), notify, "已复制本轮问答，可粘贴分享")} />
        <time>{stamp(answer.at)}</time>
      </div>}
    </div>}
  </article>;
}

function Thread({ store, turns, trace }: { store: WorkbenchStore; turns: ChatTurn[]; trace: boolean }) {
  const scroll = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const bottom = () => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; };
  useLayoutEffect(() => { if (!away) bottom(); }, [turns, away]);
  return <div className="ch-stream">
    <div className="ch-scroll" ref={scroll} onClick={e => void openConversationLink(e, store)} onScroll={e => {
      const el = e.currentTarget;
      setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 70);
    }}>
      <div className="ch-messages">
        {store.sessionError && <p role="alert">{store.sessionError}</p>}
        {!turns.length && !store.sessionError && <p className="ch-step">{store.session ? "暂无消息" : "正在加载会话…"}</p>}
        {turns.map(turn => <ChatMessage key={turn.question.id} turn={turn} trace={trace} notify={store.notify} />)}
      </div>
    </div>
    {away && <IconButton icon="bottom" label="回到最新消息" onClick={bottom} />}
  </div>;
}

function download(title: string, turns: ChatTurn[]) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([redactSecrets(chatText(turns))], { type: "text/markdown;charset=utf-8" }));
  link.download = `luban-export-${redactSecrets(title).replace(/[\\/:*?"<>|]/g, "-").slice(0, 80)}.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

const narrow = () => window.matchMedia("(max-width: 800px)").matches;

export function ChatApp({ workbench }: { workbench: () => void }) {
  const store = useWorkbench(true);
  const [sidebar, setSidebar] = useState(() => !narrow());
  const [trace, setTrace] = useState(false);
  const [details, setDetails] = useState(false);
  const bridge = window.lubanDesktop;
  const id = store.activeSessionId || store.selectedId;
  const turns = useMemo(() => chatTurns(store.session, store.jobs, store.job, store.events), [store.session, store.jobs, store.job, store.events]);
  const steps = turns.reduce((sum, turn) => sum + turn.trace.filter(row => row.kind === "tool").length + Number(Boolean(turn.answer)), 0);
  const title = store.sessions.find(item => item.id === store.activeSessionId)?.title || store.session?.title || store.job?.title || (id ? "会话" : "新会话");
  const selected = () => { if (narrow()) setSidebar(false); setTrace(false); setDetails(false); };
  const start = () => {
    store.startNew(); selected();
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".ch-foot textarea")?.focus());
  };
  useEffect(() => bridge?.onPetJob?.(store.selectJob), [bridge, store.selectJob]);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 800px)");
    const resize = () => setSidebar(!media.matches);
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open],.ch-popup")) {
        if (media.matches) setSidebar(false);
        setDetails(false);
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "o") {
        event.preventDefault(); start();
      }
    };
    media.addEventListener("change", resize);
    window.addEventListener("keydown", key);
    return () => { media.removeEventListener("change", resize); window.removeEventListener("keydown", key); };
  }, [store.startNew]);
  useEffect(() => { document.title = `${title} · luban`; }, [title]);
  const jump = (index: number) => document.querySelectorAll(".ch-turn")[index]?.scrollIntoView({ block: "start" });
  return <div className="chat-shell">
    {bridge?.windowAction && <DesktopTitleBar bridge={bridge} notify={store.notify} />}
    <div className="ch-layout">
      {sidebar && <><button aria-label="关闭侧栏" className="ch-scrim" onClick={() => setSidebar(false)} />
        <ChatSidebar store={store} collapse={() => setSidebar(false)} selected={selected} start={start} workbench={workbench} /></>}
      <main className={`ch-main${id ? "" : " ch-home"}`}>
        <header className="ch-top">
          <div className="ch-title">
            {!sidebar && <><IconButton icon="panel" label="展开侧栏" onClick={() => setSidebar(true)} /><IconButton icon="new" label="新会话" onClick={start} /></>}
            <strong>{id && title}</strong>
            <PendingShortcut store={store} />
            {id && <Menu label="对话目录" trigger={<Icon name="list" />}>{close => turns.map(({ question }, index) =>
              <button key={question.id} onClick={() => { jump(index); close(); }}>{index + 1}. <span>{question.text}</span></button>)}</Menu>}
            <Menu label="更多操作" trigger={<Icon name="more" />}>{close => <>
              <button onClick={() => { start(); close(); }}><Icon name="new" />新会话</button>
              {turns.length > 0 && <><button onClick={() => { void copy(chatText(turns), store.notify); close(); }}><Icon name="copy" />复制对话</button>
                <button onClick={() => { download(title, turns); close(); }}><Icon name="download" />导出 Markdown</button></>}
              <button onClick={workbench}><Icon name="details" />打开工作台</button>
            </>}</Menu>
            <IconButton icon="details" label="会话详情" aria-pressed={details} onClick={() => setDetails(!details)} />
          </div>
          {id && <nav className="ch-tabs" aria-label="消息视图">
            <button aria-pressed={!trace} onClick={() => setTrace(false)}>对话</button>
            <button aria-pressed={trace} onClick={() => setTrace(true)}>轨迹</button>
          </nav>}
        </header>
        {id ? <Thread key={store.selectedId || id} store={store} turns={turns} trace={trace} /> : <div className="ch-hero">
          <h1><img src={chatBrand(bridge?.isDsh).icon} alt="" />有什么可以帮你？</h1><ProjectMenu store={store} home />
        </div>}
        <ChatComposer store={store} rounds={turns.length} steps={steps} />
      </main>
      {details && <aside className="ch-details"><header><strong>会话详情</strong><IconButton icon="close" label="关闭详情" onClick={() => setDetails(false)} /></header>
        <small>工作区</small>{store.node?.projects[store.project]}
        <small>模型</small>{store.session?.model || store.node?.model}
        <small>服务连接</small>{store.live ? "实时连接" : store.connected ? "轮询中" : "未连接"}
        <small>对话目录 · {turns.length} 轮</small>{turns.map(({ question }, i) => <button key={question.id} onClick={() => { jump(i); if (narrow()) setDetails(false); }}>{i + 1}. {question.text}</button>)}
      </aside>}
    </div>
    <Toasts store={store} />
  </div>;
}
