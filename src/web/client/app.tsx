import { ComputerToggle } from "./computer-control.js";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { InlinePrompts, Inspector, PendingShortcut } from "./inspector";
import { Sidebar } from "./sidebar";
import { buildTimeline, Transcript } from "./transcript";
import { Select } from "./select";
import { liveProgress, STATUS_LABELS } from "./timeline";
import { useWorkbench, type TaskMode, type WorkbenchStore } from "./store";
import type { NodeInfo } from "./types";
import { readDraft, writeDraft } from "./desktop-resume";
import { withReferences } from "./desktop-references";
import { useComposerReferences } from "./desktop-reference-menu";
import { newTaskChord } from "./desktop-shortcuts";
import { GOAL_COMMAND } from "../../core/goal";
import { imageUploadError, UPLOAD_TYPES } from "../../core/image-input";

export function personalPermissionLabel(node?: NodeInfo): string {
  const label = node?.desktop_permissions?.allow_all_commands ? "允许所有命令"
    : node?.personal_permission === "allow" ? "普通工具自动放行"
    : node?.personal_permission === "edits" ? "自动编辑" : "按规则确认";
  return `默认设置 · ${label}`;
}

function permissionOptions(node?: NodeInfo) {
  const labels = { edits: "Edits · 自动改文件", agent: "Agent · 每次写入确认", read: "Ask · 只读", chat: "聊天 · 仅网页" };
  return Object.entries(node?.personal_permission ? { personal: personalPermissionLabel(node), ...labels } : labels)
    .map(([value, label]) => ({ value, label }));
}

/** Finds the active entry in the catalog. A node may report the selection as a
 *  catalog id, `provider/model`, or the bare model name (a hand-written config or
 *  an older release); matching only the first form left the trigger showing the
 *  placeholder right after a pick the server had saved, which looks like a
 *  combobox that never refreshed. */
export function resolveActiveModel(node: WorkbenchStore["node"]): NodeInfo["models"][number] | undefined {
  const models = node?.models ?? [];
  const id = node?.model_id;
  const bare = node?.model;
  const pair = node?.provider && bare ? `${node.provider}/${bare}` : undefined;
  return models.find(model => model.id === id)
    ?? models.find(model => model.id === pair)
    ?? models.find(model => model.id.split("/").pop() === id)
    ?? models.find(model => model.id.split("/").pop() === bare);
}

/** One-second clock so the live line keeps counting while nothing streams. */
function useTick(active: boolean): number {
  const [tick, bump] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => bump(value => value + 1), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return tick;
}

function ImagePreview({ file, remove }: { file: File; remove: () => void }): React.ReactElement {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);
  return <div className="image-preview" title={file.name}>
    <img src={url} alt={file.name} />
    <button type="button" aria-label={`移除 ${file.name}`} onClick={remove}>×</button>
  </div>;
}

/**
 * `onProjectChange` is the desktop shell's hook: there a window serves exactly
 * one root, so choosing another workspace has to move the window rather than
 * only relabel the server's project. The browser workbench keeps the plain
 * store switch, where one server really does multiplex projects.
 */
interface ComposerProps {
  chat?: {
    placeholder: string;
    toolbar: (actions: { attach: () => void; send: () => void; canSend: boolean; running: boolean; references: React.ReactNode }) => React.ReactNode;
    draftKey: string;
  };
  store: ReturnType<typeof useWorkbench>;
  onProjectChange?: (project: string) => void;
  restart?: { text: string; turn: number; send: (text: string, images?: File[]) => Promise<boolean>; cancel: () => void };
}

export function Composer(props: ComposerProps): React.ReactElement {
  // Draft text, local files and recall history belong to one workspace.
  return <ComposerInput key={props.chat?.draftKey ?? props.store.project} {...props} />;
}

function ComposerInput({ store, onProjectChange, restart, chat }: ComposerProps): React.ReactElement {
  const draft = chat?.draftKey ?? store.project;
  const [value, setValue] = useState(() => readDraft(draft));
  const [images, setImages] = useState<File[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const saved = useRef(value);
  useEffect(() => {
    if (saved.current === value) return;
    writeDraft(draft, value);
    saved.current = value;
  }, [draft, value]);
  const [history, setHistory] = useState<string[]>([]);
  const [cursor, setCursor] = useState(-1);
  const area = useRef<HTMLTextAreaElement>(null);
  const references = useComposerReferences(store, area, setValue, restart?.turn);
  const running = Boolean(store.job && ["queued", "pending", "working"].includes(store.job.status));
  // A partial store (tests, an older serialized state) may lack the supplement list.
  const steers = store.steers ?? [];
  const tick = useTick(running && !chat);
  const live = useMemo(() => running && !chat ? liveProgress(store.events) : null, [store.events, running, chat, tick]);
  const activeModel = useMemo(() => resolveActiveModel(store.node), [store.node]);
  // Never leave the trigger showing the placeholder for a model the node says it
  // runs: when the catalog has no entry for the reported id, offer it as one
  // option so the label still resolves and the list shows the truth.
  const modelOptions = useMemo(() => {
    const options = (store.node?.models ?? []).map(model => ({ value: model.id, label: `${model.name} · ${model.provider}` }));
    const reportedModel = store.node?.model_id;
    if (reportedModel && store.node?.model && !options.some(option => option.value === reportedModel)) {
      options.unshift({ value: reportedModel, label: `${store.node.model} · ${store.node.provider}` });
    }
    return options;
  }, [store.node]);
  const modelReason = !store.connected
    ? store.connectionError ? `模型列表连接失败：${store.connectionError}` : "正在连接服务以加载模型列表…"
    : !store.node?.models.length ? "未配置可用模型，请先在 luban 配置中添加模型"
      : store.busy ? "正在提交任务，完成后可切换模型" : "";

  // Prefer native sizing so typing doesn't force a synchronous layout. Older
  // browsers need one measurement after React applies the new draft.
  useLayoutEffect(() => {
    const element = area.current;
    if (!element || globalThis.CSS?.supports?.("field-sizing", "content")) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(190, element.scrollHeight)}px`;
  }, [value]);

  const restartText = restart?.text;
  const restartTurn = restart?.turn;
  const wasRestarting = useRef(false);
  useEffect(() => {
    if (restartText === undefined) {
      if (wasRestarting.current) { setValue(""); setImages([]); }
      wasRestarting.current = false;
      return;
    }
    wasRestarting.current = true;
    setValue(restartText);
    setImages([]);
    setCursor(-1);
    area.current?.focus();
  }, [restartText, restartTurn]);

  const attach = (files: FileList): void => {
    const next = [...images, ...files];
    const error = imageUploadError(next);
    if (error) { store.notify(error, true); return; }
    setImages(next);
    area.current?.focus();
  };
  const goal = GOAL_COMMAND.test(value.trimStart());
  // Drafting is fine during a switch; sending must wait for an identified target.
  const awaitingTarget = !store.job && Boolean(store.selectedId || (store.activeSessionId && !store.session));
  const canSend = Boolean(value.trim() || images.length) && !awaitingTarget && !store.busy && !submitting && (!chat || Boolean(store.connected && store.project));
  const send = async (): Promise<void> => {
    if (!canSend) return;
    const prompt = value.trim();
    const text = images.length && (!prompt || prompt === "/goal")
      ? `${goal ? "/goal " : ""}请分析所附图片。` : prompt;
    const message = withReferences(text, references.items);
    if (references.items.length && running && !goal && message.length > 8000) {
      store.notify("补充指令连同引用不能超过 8000 字符，请缩短内容", true);
      return;
    }
    setSubmitting(true);
    try {
      const sendTurn = restart?.send ?? store.submit;
      if (!await sendTurn(message, images)) return;
      references.sent();
      // A first send can change the thread key and unmount this draft.
      if (chat && readDraft(draft) === value) writeDraft(draft, "");
      setHistory(current => [text, ...current].slice(0, 50));
      setCursor(-1);
      setValue(current => current === value ? "" : current);
      setImages(current => current.filter(image => !images.includes(image)));
    } finally { setSubmitting(false); }
  };

  const recall = (direction: 1 | -1): void => {
    if (!history.length) return;
    const next = Math.min(history.length - 1, Math.max(-1, cursor + direction));
    setCursor(next);
    setValue(next < 0 ? "" : history[next]!);
  };

  return (
    <div className="composer-wrap">
      {restart && <div className="desktop-agent-tabs">
        <span>从第 {restart.turn} 条重新提问 · 原会话会保留</span>
        <button type="button" disabled={store.busy} onClick={() => {
          setValue("");
          restart.cancel();
        }}>取消</button>
      </div>}
      <div className="composer"
        onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
        onDrop={event => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          attach(event.dataTransfer.files);
        }}>
        <input hidden type="file" ref={picker} accept={UPLOAD_TYPES.join(",")} multiple onChange={event => {
          if (event.target.files?.length) attach(event.target.files);
          event.target.value = "";
        }} />
        {images.length > 0 && <div className="composer-images">
          {images.map((file, index) => <ImagePreview key={index} file={file}
            remove={() => setImages(current => current.filter((_, position) => position !== index))} />)}
        </div>}
        {references.panel}
        <textarea
          ref={area}
          rows={1}
          value={value}
          aria-label="消息"
          readOnly={Boolean(chat && submitting)}
          placeholder={chat?.placeholder ?? (running ? "输入文字或粘贴图片，发送后作为补充指令交给正在执行的任务…"
            : store.activeSessionId ? "继续这段会话，直接说下一步或粘贴图片…" : "描述任务，或粘贴图片…")}
          onChange={event => { setValue(event.target.value); references.change(event); }}
          onPaste={event => {
            if (!event.clipboardData.files.length) return;
            event.preventDefault();
            attach(event.clipboardData.files);
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (references.key(event)) return;
            if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); return; }
            if (event.key === "ArrowUp" && !value && history.length) { event.preventDefault(); recall(1); }
            if (event.key === "ArrowDown" && cursor >= 0) { event.preventDefault(); recall(-1); }
          }}
        />
        {chat ? chat.toolbar({ attach: () => picker.current?.click(), send: () => void send(), running, canSend, references: references.button }) : <div className="composer-row">
          <div className="composer-settings">
            <Select label="模型" title={modelReason || "选择模型（下一轮生效）"} placeholder="选择模型"
              value={activeModel?.id ?? store.node?.model_id ?? ""} disabled={Boolean(modelReason)} searchable
              options={modelOptions}
              onChange={next => void store.setModel(next)} />
            {Boolean(activeModel?.reasoning_efforts?.length) && <Select label="推理强度" title="推理强度"
              value={activeModel?.reasoning_effort ?? ""} disabled={!store.connected || store.busy}
              options={[{ value: "", label: "Default" }, ...(activeModel?.reasoning_efforts ?? []).map(effort => ({ value: String(effort), label: String(effort) }))]}
              onChange={next => void store.setModel(activeModel!.id, (next || null) as import("./types").ReasoningEffort | null)} />}
            <Select label="权限模式" title="权限模式" value={store.mode}
              options={permissionOptions(store.node)}
              onChange={next => store.setMode(next as TaskMode)} />
            <Select label="工作区" title="工作区" value={store.project}
              options={Object.keys(store.node?.projects ?? {}).length === 0
                ? [{ value: "", label: "default workspace" }]
                : Object.entries(store.node?.projects ?? {}).map(([name, path]) => ({ value: name, label: `${name} · ${path.split(/[\\/]/u).pop()}` }))}
              onChange={next => { if (onProjectChange) onProjectChange(next); else store.setProject(next); }} />
          </div>
          {references.button}
          <button type="button" className="composer-action" title="添加图片，也可粘贴或拖入。最多 8 张，合计 8 MB"
            onClick={() => picker.current?.click()}>＋ 图片</button>
          <button type="button" className="composer-action" aria-pressed={goal} title="目标模式 · 持续执行到验收通过或遇到阻塞"
            onClick={() => {
              setValue(goal ? value.trimStart().replace(GOAL_COMMAND, "") : `/goal ${value}`);
              area.current?.focus();
            }}>目标</button>
          {store.activeSessionId && <button className="session-chip" title="下一条消息将续写这段会话；点此改为新任务" onClick={store.leaveSession}>继续会话 ×</button>}
          {steers.length > 0 && (
            <span className="session-chip steer-chip" title={`本轮已接收的补充：${steers.map(item => item.text).join(" | ")}（模型下一步即可看到）`}>
              补充 {steers.length} 条
            </span>
          )}
          {store.queued.length > 0 && (
            <button className="session-chip queue-chip" title={`排队中：${store.queued.join(" | ")}（点击清空）`} onClick={store.clearQueue}>
              队列 {store.queued.length} 条 ×
            </button>
          )}
          <span className="hint">Enter 执行 · Shift+Enter 换行 · ↑ 历史</span>
          {running && <button className="stop" onClick={() => void store.cancel()}>停止任务</button>}
          <button className="send" onClick={() => void send()} disabled={!canSend} title="提交">↑</button>
        </div>}
      </div>
      {images.length > 0 && activeModel?.vision === false && <div className="queue-note" role="status">
        当前模型未声明图片支持，可切换到视觉模型。
      </div>}
      {modelReason && <div className="queue-note" role="status" title={modelReason}><span className="note-text">{modelReason}</span></div>}
      {running && !chat && (
        // One fixed row. The phase used to be one concatenated string ending in
        // the streamed reasoning tail, so every longer sentence wrapped and the
        // composer above it jumped up and down while the model was thinking.
        // Phase, tail and elapsed time are now separate slots: only the tail
        // clips with an ellipsis, the row height never changes.
        <div
          className={`queue-note live-note${live?.stalled ? " stalled" : ""}`}
          role="status"
          title={live
            ? `${live.label}${live.detail ? ` · ${live.detail}` : ""} · ${live.stalled ? `已 ${live.silentSeconds}s 无输出` : `本步 ${live.seconds}s`}`
            : "当前任务执行中"}
        >
          <span className={`dot ${live?.stalled ? "stalled" : "working"}`} />
          {live ? (
            <>
              <span className="live-label">{live.label}</span>
              {live.detail && <span className="live-detail">{live.detail}</span>}
              <span className="live-meta">{live.stalled ? `已 ${live.silentSeconds}s 无输出` : `本步 ${live.seconds}s`}</span>
            </>
          ) : <span className="live-detail">当前任务执行中</span>}
          {store.queued.length > 0 && (
            <span className="live-meta queue" title={`${store.queued.length} 条已排队等待本轮结束，本轮结束或停止后自动继续`}>
              队列 {store.queued.length} 条
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 极简模式 switch. It writes the same `config.json` flag the terminal's
 * `/concise` writes, so both surfaces agree after a restart.
 */
export function toggleConcise(store: Pick<WorkbenchStore, "concise" | "setConcise">): Promise<void> {
  return store.setConcise(!store.concise);
}

export function ConciseToggle({ store }: { store: ReturnType<typeof useWorkbench> }): React.ReactElement {
  const [pending, setPending] = useState(false);
  return (
    <button
      className={`pill toggle concise-toggle ${store.concise ? "on" : ""}`}
      disabled={pending}
      title={store.concise
        ? "极简模式已开启：工具调用与过程说明只在状态行闪过，对话只留你的问题和最终结论。点击关闭（等同 /concise off）"
        : "极简模式：隐藏工具调用与过程说明，只保留你的问题和最终结论（等同终端的 /concise）"}
      onClick={() => { setPending(true); void toggleConcise(store).finally(() => setPending(false)); }}
    >
      {store.concise ? "极简 · 开" : "极简 · 关"}
    </button>
  );
}

export function TopBar({ store }: { store: ReturnType<typeof useWorkbench> }): React.ReactElement {
  const status = store.job?.status;
  const tone = status === "failed" || status === "cancelled" ? "bad" : status === "done" ? "ok" : status === "paused" ? "warn" : "";
  return (
    <header className="top">
      <a className="pill" href="./">返回对话</a>
      <span className="title">{store.job ? (store.job.title || store.job.id) : "New agent task"}</span>
      <div className="pills">
        <ConciseToggle store={store} />
        <ComputerToggle notify={store.notify} />
        {status && <span className={`pill ${tone}`}>{STATUS_LABELS[status] ?? status}</span>}
        {store.job?.interactive && <span className="pill warn" title="工具审批会在此页面等待你的决定">交互审批</span>}
        <span className="pill">{store.mode}</span>
        <span className="pill">{store.node?.model ?? "model"}</span>
        <span className={`pill ${store.live ? "ok" : store.connected ? "warn" : "bad"}`} title={store.live ? "事件流已连接" : "事件流断开，使用轮询"}>
          {store.live ? "live" : store.connected ? "polling" : "offline"}
        </span>
      </div>
    </header>
  );
}

export function Toasts({ store }: { store: ReturnType<typeof useWorkbench> }): React.ReactElement {
  return (
    <div className="toast">
      {store.toasts.map(toast => (
        <div key={toast.id} className={`toast-item ${toast.error ? "error" : ""}`} onClick={() => store.dismiss(toast.id)}>{toast.text}</div>
      ))}
    </div>
  );
}

export function App(): React.ReactElement {
  const store = useWorkbench();
  const timeline = useMemo(() => buildTimeline(store.job, store.events), [store.job, store.events]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (newTaskChord(event, event.target)) { event.preventDefault(); store.startNew(); }
      if (event.key === "Escape" && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [store]);

  return (
    <div className="app">
      <Sidebar store={store} />
      <main className="workspace">
        <TopBar store={store} />
        <Transcript job={store.job} concise={store.concise} events={timeline} onCancel={() => void store.cancel()} onResume={() => void store.resume()} />
        <div className="workspace-input">
          <PendingShortcut store={store} />
          <InlinePrompts store={store} />
          <Composer store={store} />
        </div>
      </main>
      <Inspector store={store} />
      <Toasts store={store} />
    </div>
  );
}
