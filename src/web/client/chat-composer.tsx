import { useState } from "react";
import { Composer, personalPermissionLabel, resolveActiveModel } from "./app";
import { InlinePrompts } from "./inspector";
import { Icon, IconButton, Menu } from "./chat-ui";
import type { TaskMode, WorkbenchStore } from "./store";
import { taskMode } from "./workbench-sessions";

const standardPermissions = {
  edits: ["工作区内修改", "自动应用文件修改，执行命令等操作按权限设置确认。"],
  agent: ["修改前确认", "写入文件前请求确认，适合需要逐步检查的任务。"],
  read: ["只读工作区", "可查看本地文件和代码，不写文件、不运行命令。"],
};
const modes = {
  standard: ["标准模式", "处理代码、文件和资料，适合大多数任务。按需使用检索、编辑和终端等工具。"],
  chat: ["聊天模式", "适合日常问答、写作和翻译。可按需阅读网页链接，不读写工作区文件，也不运行命令。"],
  ptc: ["PTC 模式", "在标准模式基础上批量调用工具，对多份结果进行筛选、去重、统计和汇总。"],
  minimal: ["极简模式", "只使用终端和图片工具，保留上下文压缩，适合测试和对比模型的基础表现。"],
  creator: ["创造模式", "通过对话定制 luban。编写工作区技能、组合工具和提示词，把常用工作流程做成可复用的插件。"],
};

function Choices({ entries, value, select }: { entries: Record<string, string[]>; value: string; select: (key: string) => void }) {
  return <>{Object.entries(entries).map(([key, [name, detail]]) => <button key={key} type="button" aria-pressed={key === value} onClick={() => select(key)}>
    <span>{name}<small>{detail}</small></span>{key === value && <Icon name="check" />}
  </button>)}</>;
}

function ModelMenu({ store }: { store: WorkbenchStore }) {
  const [query, setQuery] = useState("");
  const current = resolveActiveModel(store.node);
  const models = store.node?.models ?? [];
  const matches = models.filter(m => `${m.name} ${m.id} ${m.provider}`.toLowerCase().includes(query.toLowerCase().trim()));
  const effort = current?.reasoning_effort;
  return <Menu label="选择模型和推理强度" className="ch-model" disabled={!models.length || store.busy || !store.connected}
    onOpen={() => setQuery("")} trigger={<><span>{current?.name || store.node?.model || "选择模型"}</span>
      {effort && <em>{effort}</em>}<Icon name="down" size={14} /></>}>
    {close => <>
      {Boolean(current?.reasoning_efforts?.length) && <div className="ch-effort"><small>推理强度</small>
        {[null, ...current!.reasoning_efforts!].map(level => <button key={level ?? "default"} aria-pressed={(effort ?? null) === level}
          onClick={() => { void store.setModel(current!.id, level); close(); }}>{level ?? "默认"}</button>)}
      </div>}
      {models.length > 6 && <input type="search" aria-label="搜索模型" placeholder="搜索模型或服务商" value={query} onChange={e => setQuery(e.target.value)} />}
      {matches.map(model => <button key={model.id} onClick={() => { void store.setModel(model.id); close(); }}>
        <span>{model.name}<small>{model.provider}</small></span>{model.id === current?.id && <Icon name="check" />}
      </button>)}
      {!matches.length && <p>没有匹配的模型</p>}
    </>}
  </Menu>;
}

const tipKey = "luban.chat.mode-tip";
function needsHint() {
  try { return !localStorage.getItem(tipKey); } catch { return false; }
}

export function ChatComposer({ store, rounds, steps }: { store: WorkbenchStore; rounds: number; steps: number }) {
  const [tip, setTip] = useState(needsHint);
  const [permission, setPermission] = useState<TaskMode>();
  const permissions: Record<string, string[]> = store.node?.personal_permission ? {
    personal: [personalPermissionLabel(store.node), store.node.desktop_permissions?.allow_all_commands
      ? "所有 Shell 命令直接执行，其他工具沿用默认设置。" : "沿用默认设置，单次确认项仍会询问。"],
    ...standardPermissions,
  } : standardPermissions;
  const hideTip = () => { setTip(false); try { localStorage.setItem(tipKey, "1"); } catch { /* optional */ } };
  const mode = store.mode === "chat" ? "chat" : store.preset ?? "standard";
  const busy = store.busy || Boolean(store.job && ["queued", "pending", "working"].includes(store.job.status));
  const draftKey = JSON.stringify(["chat", store.project, store.activeSessionId || store.selectedId || ""]);
  return <footer className="ch-foot">
    <InlinePrompts store={store} />
    {store.job?.status === "paused" && <button className="ch-resume" onClick={() => void store.resume()}><Icon name="refresh" />继续执行</button>}
    {store.queued.length > 0 && <button onClick={store.clearQueue} title={store.queued.join("\n")}>已排队 {store.queued.length} 条 · 清空</button>}
    {store.steers.length > 0 && <small>已补充：{store.steers.at(-1)?.text}</small>}
    <Composer store={store} chat={{ draftKey,
      placeholder: busy ? "补充一条消息…" : mode === "chat" ? "给 luban 发送消息" : "发消息或创建任务",
      toolbar: ({ attach, running, canSend, send, references }) => <div className="ch-toolbar">
        <button className="ch-add" aria-label="添加图片" title="添加图片，也可粘贴或拖入" onClick={attach}><Icon name="plus" size={18} /></button>
        {references}
        <Menu className="ch-permission" label="工作区权限" disabled={busy || mode === "chat"} onOpen={hideTip}
          trigger={<><Icon name="shield" /><span>{store.mode === "chat" ? "不访问工作区" : permissions[store.mode][0]}</span><Icon name="down" size={14} /></>}>
          {close => <Choices entries={permissions} value={store.mode} select={key => { store.setMode(key as TaskMode); close(); }} />}
        </Menu>
        <div className="ch-mode">
          {tip && !store.activeSessionId && !store.selectedId && !busy && mode === "standard" && <aside className="ch-tip">
            <IconButton icon="close" label="关闭模式提示" onClick={hideTip} />
            <strong><Icon name="mode" />开始对话前可以切换模式</strong>
            执行任务可选用「标准模式」，聊天、写作和日常问答可用「聊天模式」。
          </aside>}
          <Menu label="切换会话模式" disabled={busy} onOpen={hideTip}
            trigger={<><Icon name={mode === "chat" ? "chat" : "mode"} />{modes[mode][0]}<Icon name="down" size={14} /></>}>
            {close => <Choices entries={modes} value={mode} select={key => {
              if (mode !== key) {
                if (key === "chat") {
                  setPermission(store.mode);
                  store.setMode("chat");
                } else if (store.mode === "chat") store.setMode(taskMode(permission, Boolean(store.node?.personal_permission)));
                store.setPreset(key === "ptc" || key === "minimal" || key === "creator" ? key : undefined);
              }
              close();
            }} />}
          </Menu>
        </div>
        <ModelMenu store={store} />
        {running && <button className="ch-stop" title="停止生成" aria-label="停止生成" onClick={() => void store.cancel()}><i /></button>}
        {(!running || canSend) && <button className="ch-send" aria-label="发送" title="发送 · Enter，换行 · Shift+Enter" disabled={!canSend} onClick={send}><Icon name="send" size={21} /></button>}
      </div>,
    }} />
    <div className="ch-usage">{rounds > 0 && <><Icon name="gauge" size={14} />{rounds} 轮{steps > 0 && ` ${steps} 步`}</>}</div>
  </footer>;
}
