import React, { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon, type Glyph } from "./chat-ui";
import { desktopErrorText, quickMatches } from "./desktop-bridge";
import { DesktopFileIcon } from "./desktop-file-icon";
import { addReference, formatReference, pathReference, referencePaths, ReferenceSources, webReference, type PathKind, type Reference } from "./desktop-references";
import type { WorkbenchStore } from "./store";

const glyphs: Record<Reference["kind"], Glyph> = {
  文件: "file", 文件夹: "folder", 文档: "book", 代码选区: "code", 终端选区: "terminal", 工作区: "panel", 网页: "web",
};

type Page = PathKind | "网页";

function ReferencePicker({ project, pick }: { project: string; pick: (item: Reference) => void }) {
  const sources = useContext(ReferenceSources);
  const [page, setPage] = useState<Page>();
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [files, setFiles] = useState<string[]>();
  const list = window.lubanDesktop?.listFiles;
  useEffect(() => {
    if (!page || page === "网页" || files || !list) return;
    let live = true;
    void list().then(paths => { if (live) setFiles(paths); }, cause => { if (live) setError(desktopErrorText(cause)); });
    return () => { live = false; };
  }, [list, page, files]);
  const paths = useMemo(() => files && page && page !== "网页" ? referencePaths(files, page) : [], [files, page]);
  const matches = quickMatches(paths, query);
  const url = webReference(query);
  const choose = (kind: Reference["kind"]) => {
    switch (kind) {
      case "工作区": return pick({ kind, label: project });
      case "代码选区": case "终端选区": {
        const selected = kind === "代码选区" ? sources?.editor.current?.() : sources?.terminal.current?.();
        if (selected) pick(selected);
        else setError(kind === "代码选区" ? "请先在编辑器里选中代码" : "请先在当前终端里选中文字");
        return;
      }
      default: setPage(kind); setError("");
    }
  };
  const options: Array<[Reference["kind"], string]> = [];
  if (list) options.push(["文件", ""], ["文件夹", ""], ["文档", ""]);
  if (sources) options.push(["代码选区", "含行号"], ["终端选区", "仅选中文字"]);
  options.push(["工作区", project], ["网页", ""]);
  return <>
    {!page ? options.map(([kind, hint]) => <button key={kind} type="button" onClick={() => choose(kind)}>
      <Icon name={glyphs[kind]} /><span>{kind}</span>{hint ? <small>{hint}</small> : <Icon name="right" size={14} />}
    </button>) : <>
      <button type="button" className="ref-back" onClick={() => { setPage(undefined); setQuery(""); setError(""); }}>
        <Icon name="right" size={14} />{page}</button>
      <input autoFocus type={page === "网页" ? "url" : "search"} aria-label={page === "网页" ? "网页地址" : `搜索${page}`}
        placeholder={page === "网页" ? "https://…" : "输入名称或路径…"} value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          if (page === "网页") { if (url) pick(url); }
          else if (matches[0]) pick(pathReference(matches[0], page === "文件夹"));
        }} />
      {page === "网页" ? <button type="button" disabled={!url} onClick={() => { if (url) pick(url); }}>添加网址 · 不自动访问</button>
        : !files ? !error && <p>正在读取项目列表…</p> : !matches.length ? <p>没有匹配项</p> : <>
          <p>仅引用相对路径 · 显示前 {matches.length} 项</p>
          {matches.map(path => <button key={path} type="button" title={path} onClick={() => pick(pathReference(path, page === "文件夹"))}>
            <DesktopFileIcon path={path} directory={page === "文件夹"} /><span>{path}</span></button>)}
        </>}
    </>}
    {error && <p role="alert">{error}</p>}
  </>;
}

/** Keep references separate from the persisted draft and prompt recall. A
 * workspace change remounts the composer; navigation also clears snapshots. */
export function useComposerReferences(store: WorkbenchStore, area: React.RefObject<HTMLTextAreaElement | null>,
  setValue: React.Dispatch<React.SetStateAction<string>>, restartTurn?: number) {
  const sources = useContext(ReferenceSources);
  const enabled = store.mode !== "chat" && Boolean(store.project && (sources || (typeof window !== "undefined" && window.lubanDesktop?.listFiles)));
  const [items, setItems] = useState<Reference[]>([]);
  const [open, setOpen] = useState<"picker" | Reference>();
  const hash = useRef<number | undefined>(undefined);
  const popup = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(undefined); hash.current = undefined; };
  useLayoutEffect(() => { setItems([]); close(); }, [enabled, store.selectedId, store.activeSessionId, restartTurn]);
  const insert = (item: Reference) => {
    if (!enabled) { store.notify("请先切换到可访问工作区的模式", true); return; }
    const next = addReference(items, item);
    if (typeof next === "string") { store.notify(next, true); return; }
    const index = hash.current;
    if (index !== undefined) setValue(text => text[index] === "#" ? text.slice(0, index) + text.slice(index + 1) : text);
    setItems(next);
    close();
    sources?.reveal();
    requestAnimationFrame(() => {
      area.current?.focus();
      if (index !== undefined) area.current?.setSelectionRange(index, index);
    });
  };
  React.useImperativeHandle(sources?.insert, () => insert);
  useLayoutEffect(() => {
    const panel = popup.current;
    const composer = panel?.parentElement;
    if (!open || !panel || !composer) return;
    const place = () => {
      const box = composer.getBoundingClientRect();
      panel.style.maxHeight = `${Math.max(90, Math.min(340, box.top - 14))}px`;
    };
    const outside = (event: Event) => {
      const node = event.target as Node;
      if (!panel.contains(node) && !trigger.current?.contains(node)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault(); event.stopPropagation(); close(); area.current?.focus();
      }
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(composer);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", place);
    };
  }, [open, area]);

  const button = enabled && <button ref={trigger} type="button" className="composer-action reference-trigger" title="引用上下文 · #"
    aria-label="引用上下文" aria-expanded={open === "picker"} onClick={() => { if (open) close(); else setOpen("picker"); }}>
    #<span> 引用</span></button>;
  const panel = enabled && <>
    {items.length > 0 && <div className="reference-chips" aria-label="已添加的引用">{items.map((item, i) => <span key={i}>
      <button type="button" title={`预览 ${item.label}`} onClick={() => setOpen(item)}>
        <Icon name={glyphs[item.kind]} size={14} /><span>{item.label}</span></button>
      <button type="button" aria-label={`移除 ${item.label}`} onClick={() => { close(); setItems(items.filter(other => other !== item)); }}><Icon name="close" size={12} /></button>
    </span>)}</div>}
    {open && <div className="reference-menu" ref={popup} role="group" aria-label={open === "picker" ? "选择引用" : "预览引用"}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>("input,button:enabled")];
        const i = controls.indexOf(event.target as HTMLElement);
        controls[(i + (event.key === "ArrowDown" ? 1 : -1) + controls.length) % controls.length]?.focus();
      }}>
      {open === "picker" ? <ReferencePicker project={store.project} pick={insert} /> : <>
        <button type="button" onClick={close}>将随消息发送<Icon name="close" size={14} /></button><pre>{formatReference(open)}</pre>
      </>}
    </div>}
  </>;
  return { items, panel, button, sent: () => { setItems(current => current.filter(item => !items.includes(item))); close(); },
    change(event: React.ChangeEvent<HTMLTextAreaElement>) {
      const input = event.nativeEvent as InputEvent;
      const index = event.currentTarget.selectionStart - 1;
      const text = event.currentTarget.value;
      if (enabled && !input.isComposing && input.inputType === "insertText" && input.data === "#" && !/[\w#]/u.test(text[index - 1] ?? "")) {
        hash.current = index; setOpen("picker");
      } else if (open) close();
    },
    key(event: React.KeyboardEvent<HTMLTextAreaElement>) {
      if (!open || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key) || event.shiftKey) return false;
      event.preventDefault();
      popup.current?.querySelector<HTMLButtonElement>("button")?.focus();
      return true;
    },
  };
}
