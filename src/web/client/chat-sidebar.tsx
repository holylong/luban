import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { DesktopPlugins } from "./desktop-plugins";
import { DesktopProviderForm } from "./desktop-provider-form";
import { ComputerToggle } from "./computer-control";
import { projectSwitch } from "./desktop";
import { conversationEntries } from "./desktop-conversation";
import { chatBrand, Icon, IconButton, Menu, Dialog } from "./chat-ui";
import type { WorkbenchStore } from "./store";

function age(time: number) {
  const minutes = (Date.now() - time) / 60000;
  if (!time || !Number.isFinite(minutes)) return "";
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${Math.floor(minutes)}分`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}时`;
  return `${Math.floor(minutes / 1440)}天`;
}

function Automations({ project }: { project: string }) {
  const [tasks, setTasks] = useState<Awaited<ReturnType<typeof api.automations>>>();
  const [error, setError] = useState("");
  useEffect(() => {
    void api.automations(project).then(setTasks, cause => setError(String(cause)));
  }, [project]);
  const names: Record<string, string> = { queued: "已排期", running: "执行中", cancelled: "已取消", completed: "已完成", interrupted: "中断", failed: "失败" };
  return <>
    <p>在标准模式中告诉 luban 任务和时间，例如「每周五下午五点提醒我写周报」。</p>
    {error || (!tasks ? "正在加载…" : !tasks.length ? "当前工作区还没有自动化任务" : tasks.map(item => <div className="ch-task" key={item.id}>
      <strong>{item.prompt}</strong><small>{names[item.status] ?? item.status} · {new Date(item.at).toLocaleString("zh-CN")}{item.every ? " · 重复" : ""}</small>
    </div>))}
  </>;
}

export function ProjectMenu({ store, home = false }: { store: WorkbenchStore; home?: boolean }) {
  const bridge = typeof window === "undefined" ? undefined : window.lubanDesktop;
  const openFolder = bridge?.openWorkspace;
  return <Menu label="切换工作区" className={home ? "ch-project-home" : "ch-project"} trigger={<><Icon name="folder" />
    <span>{store.project || "默认工作区"}</span><Icon name="down" size={14} /></>}>
    {close => <>
      {Object.entries(store.node?.projects ?? {}).map(([name, path]) => <button key={name} title={path} onClick={() => {
        close();
        const plan = projectSwitch(store.node, name);
        if (plan.kind === "switch-root" && bridge?.openWorkspacePath) {
          void bridge.openWorkspacePath(plan.path).catch(cause => store.notify(String(cause), true));
        } else store.setProject(name);
      }}><Icon name="folder" /><span>{name}<small>{path}</small></span>{store.project === name && <Icon name="check" />}</button>)}
      {openFolder && <button onClick={() => {
        close();
        void openFolder().catch(cause => store.notify(String(cause), true));
      }}><Icon name="addFolder" />打开其他文件夹…</button>}
    </>}
  </Menu>;
}

function AddProject({ store, close }: { store: WorkbenchStore; close: () => void }) {
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  return <form onSubmit={event => {
    event.preventDefault();
    setPending(true);
    void api.addProject({ path: path.trim() }).then(result => { store.setProject(result.project); close(); }, cause => {
      setError(cause.message); setPending(false);
    });
  }}>
    <label>本机文件夹的绝对路径<input type="text" autoFocus value={path} onChange={event => setPath(event.target.value)} placeholder={store.node?.workspace} /></label>
    {error && <p role="alert">{error}</p>}
    <button className="ch-primary" disabled={pending || !path.trim()}>添加工作区</button>
  </form>;
}

export function ChatSidebar({ store, collapse, start, selected, workbench }: {
  store: WorkbenchStore; collapse: () => void; start: () => void; selected: () => void; workbench: () => void;
}) {
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("全部会话");
  const [dialog, setDialog] = useState<"自动化任务" | "添加工作区" | "设置">();
  const close = () => setDialog(undefined);
  const entries = useMemo(() => {
    const times = new Map(store.sessions.map(s => [s.id, Date.parse(s.updatedAt)]));
    return conversationEntries(store.sessions, store.jobs, store.project).map(item => ({ ...item,
      time: Math.max(times.get(item.id) || 0, (item.job?.updated_at || 0) * 1000),
      active: Boolean(item.job && ["pending", "queued", "working"].includes(item.job.status)),
      waiting: store.pending.some(p => p.conversationId === item.id),
    })).filter(item => (filter === "全部会话" || (filter === "进行中" ? item.active : item.waiting))
      && (!search || `${item.title} ${item.job?.instruction ?? ""}`.toLowerCase().includes(query.trim().toLowerCase())))
      .sort((a, b) => b.time - a.time);
  }, [store.sessions, store.jobs, store.project, store.pending, filter, search, query]);
  const brand = chatBrand(typeof window !== "undefined" && window.lubanDesktop?.isDsh);
  return <aside className="ch-sidebar" aria-label="会话侧栏">
    <div className="ch-brand"><img src={brand.icon} alt="" /><div><b>{brand.name}</b>
      {store.node?.version && <code>v{store.node.version}</code>}</div><IconButton icon="panel" label="收起侧栏" onClick={collapse} /></div>
    <button className="ch-new" onClick={start}><Icon name="new" />新会话</button>
    <nav aria-label="应用"><DesktopPlugins icon={<Icon name="plugin" />} />
      <button onClick={() => setDialog("自动化任务")}><Icon name="clock" />自动化任务</button>
      <Menu className="ch-more" label="更多" trigger={<><Icon name="grid" />更多</>}>{dismiss => <>
        <button onClick={workbench}><Icon name="details" />打开工作台</button>
        <button onClick={() => { setDialog("设置"); dismiss(); }}><Icon name="filter" />设置</button>
        <button onClick={() => { void store.refreshSessions(); dismiss(); }}><Icon name="refresh" />刷新会话</button>
      </>}</Menu>
    </nav>
    <div className="ch-section">工作区<span />
      <IconButton icon="search" label="搜索会话" aria-pressed={search} onClick={() => setSearch(!search)} />
      <Menu label="筛选会话" trigger={<Icon name="filter" />}>{dismiss => ["全部会话", "进行中", "待处理"].map(item =>
        <button key={item} onClick={() => { setFilter(item); dismiss(); }}><span>{item}</span>{filter === item && <Icon name="check" />}</button>)}</Menu>
      <IconButton icon="addFolder" label="添加工作区" onClick={() => {
        const bridge = window.lubanDesktop;
        if (bridge?.openWorkspace) void bridge.openWorkspace().catch(cause => store.notify(String(cause), true));
        else setDialog("添加工作区");
      }} />
    </div>
    {search && <input autoFocus type="search" placeholder="搜索会话" aria-label="搜索会话标题" value={query}
      onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Escape") setSearch(false); }} />}
    <ProjectMenu store={store} />
    {filter !== "全部会话" && <button className="ch-filter" onClick={() => setFilter("全部会话")}>{filter} ×</button>}
    <div className="ch-history" aria-label="历史会话">
      {entries.map(item => <button key={item.id} title={item.title} aria-current={(store.activeSessionId || store.selectedId) === item.id} onClick={() => {
        if (item.sessionId) store.openSession(item.sessionId); else store.selectJob(item.id);
        selected();
      }}><span>{item.title || "未命名会话"}</span>
        <small className={item.waiting || item.active ? "is-live" : ""}>{item.waiting ? "待处理" : item.active ? "进行中" : age(item.time)}</small>
      </button>)}
      {!entries.length && <small>{search || filter !== "全部会话" ? "没有匹配的会话" : "暂无会话"}</small>}
    </div>
    <button className="ch-profile" onClick={() => setDialog("设置")} title="设置"><i><Icon name="user" /></i><span>{store.node?.name || "本机"}</span></button>
    {dialog && <Dialog title={dialog} close={close}>
      {dialog === "自动化任务" ? <Automations project={store.project} /> : dialog === "添加工作区" ? <AddProject store={store} close={close} /> : <>
        <p>{store.node?.name} · {store.connected ? "已连接" : "未连接"}</p>
        <p>工作区：{store.node?.projects[store.project]}</p><ComputerToggle notify={store.notify} />
        <p>模型：{store.node?.model}</p><DesktopProviderForm store={store} />
      </>}
    </Dialog>}
  </aside>;
}
