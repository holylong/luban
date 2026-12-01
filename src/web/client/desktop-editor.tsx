import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { acceptSaved, desktopErrorText, quickMatches, type EditorDocument } from "./desktop-bridge";
import { editorChord, typingTarget } from "./desktop-shortcuts";
import { movedPath, watchPathChanges } from "./desktop-path-events";
import { HighlightedCode, editorLanguage, highlightable } from "./desktop-syntax";
import { startFileSync } from "./desktop-file-sync";
import { DesktopMediaView } from "./desktop-media-view";
import { documentPreviewKind, mediaKind, type DocumentPreviewKind, type MediaKind } from "./desktop-media";
import { DesktopDocumentView } from "./desktop-document-view";
import { MarkdownDocument } from "./desktop-markdown-view";
import { isMarkdownPath, isPreviewShortcut, previewAction } from "./desktop-markdown";
import { ratioOffset, scrollRatio } from "./desktop-scroll-memory";
import { CsvDocument } from "./desktop-csv-view";
import { csvPreviewAction, isTablePath } from "./desktop-csv";
import type { DocumentPreview } from "./desktop-preview";
import type { WorkbenchStore } from "./store";

export function DesktopEditor({ store, activeView = true }: { store: WorkbenchStore; activeView?: boolean }): React.ReactElement {
  const bridge = window.lubanDesktop;
  const [documents, setDocuments] = useState<EditorDocument[]>([]);
  const [active, setActive] = useState("");
  const [saving, setSaving] = useState(false);
  const [quick, setQuick] = useState(false);
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [error, setError] = useState("");
  // Audio, video and images are binary: they play in a read-only preview instead
  // of failing the text reader.
  const [preview, setPreview] = useState<{ path: string; kind: MediaKind } | null>(null);
  // Slide decks and draw.io diagrams are parsed in the main process.
  const [parsed, setParsed] = useState<{ path: string; kind: DocumentPreviewKind; model?: DocumentPreview; error?: string } | null>(null);
  // Markdown buffers can be read as rendered documents. The flag resets per
  // tab: coming back to a .ts file must never show a stale preview.
  const [previewing, setPreviewing] = useState(false);
  const [position, setPosition] = useState({ line: 1, column: 1 });
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLPreElement>(null);
  const layer = useRef<HTMLPreElement>(null);
  const opening = useRef(0);
  const documentsRef = useRef(documents);
  documentsRef.current = documents;
  const activeRef = useRef(active);
  activeRef.current = active;
  const savingRef = useRef(false);
  const document = documents.find(item => item.path === active);
  const diskIssue = document?.diskError || (document?.conflict ? "文件已被后台修改，当前未保存内容已保留。请复制草稿后读取磁盘版本，再合并修改；不会覆盖后台更改。" : "");
  useEffect(() => {
    if (!bridge) return;
    return startFileSync({ readFile: path => bridge.readFile(path), documents: () => documentsRef.current,
      saving: () => savingRef.current, update: setDocuments, target: window });
  }, [bridge]);
  // A rename or move inside the tree retargets the open buffers: keeping them
  // pinned to the old path made both Ctrl+S and 「重新读取磁盘」 fail with
  // "已不存在", and the only way out was discarding the draft. A trashed file
  // keeps its unsaved text but says out loud that it is no longer on disk.
  useEffect(() => watchPathChanges(change => {
    setDocuments(current => current.flatMap(item => {
      const mapped = movedPath(item.path, change);
      if (mapped === undefined) {
        return item.content !== item.saved ? [{ ...item, diskError: `${item.path} 已被删除或移到废纸篓；未保存的更改只在这个编辑器里` }] : [];
      }
      return mapped === item.path ? [item] : [{ ...item, path: mapped }];
    }));
    setActive(current => {
      const mapped = movedPath(current, change);
      if (mapped !== undefined) return mapped;
      const survivors = documentsRef.current
        .map(item => movedPath(item.path, change))
        .filter((path): path is string => Boolean(path));
      return survivors.at(-1) ?? "";
    });
  }), []);
  const markdown = isMarkdownPath(active);
  // CSV/TSV share the toggle and the chord with Markdown: same idea (read the
  // live buffer in a rendered form), different renderer.
  const tabular = isTablePath(active);
  const toggle = previewAction(active, previewing) ?? csvPreviewAction(active, previewing);
  // Switching tabs remounts the textarea (key={active}), which clears the DOM
  // cursor but not the footer: a 500-line file's "Ln 400" used to stay on a
  // 10-line file. The scroll offset is per tab, so it is remembered and replayed.
  const scrollMemory = useRef<Record<string, { top: number; left: number }>>({});
  // The preview lays the same text out at a different height, so an absolute
  // offset would land somewhere unrelated. The ratio of the scroll box is what
  // survives the switch, in both directions.
  const viewRatio = useRef<Record<string, number>>({});
  const previewBox = useRef<HTMLDivElement | null>(null);
  const lastView = useRef({ previewing: false, active: "" });
  useEffect(() => { setPreviewing(false); setPosition({ line: 1, column: 1 }); }, [active]);
  useLayoutEffect(() => {
    const input = area.current;
    const saved = scrollMemory.current[active];
    if (!input || !saved) return;
    input.scrollTop = saved.top;
    input.scrollLeft = saved.left;
    if (gutter.current) gutter.current.scrollTop = saved.top;
    if (layer.current) layer.current.style.transform = `translate(${-saved.left}px, ${-saved.top}px)`;
  }, [active]);
  // Editor ⇄ 预览 keeps the reading position: whichever scroll box just appeared
  // is put at the ratio recorded on the one that went away. A tab switch is not
  // a view switch — its own absolute offset is applied above and must not be
  // re-aimed by a ratio remembered from an earlier preview of that tab.
  useLayoutEffect(() => {
    const changedView = lastView.current.previewing !== previewing;
    const changedTab = lastView.current.active !== active;
    lastView.current = { previewing, active };
    if (!changedView || changedTab) return;
    const box = previewing ? previewBox.current : area.current;
    const ratio = viewRatio.current[active];
    if (!box || ratio === undefined) return;
    box.scrollTop = ratioOffset(ratio, box);
    if (!previewing) {
      if (gutter.current) gutter.current.scrollTop = box.scrollTop;
      if (layer.current) layer.current.style.transform = `translate(${-box.scrollLeft}px, ${-box.scrollTop}px)`;
    }
  }, [previewing, active]);
  const language = editorLanguage(active);
  const highlight = document ? highlightable(document.content) : false;
  const dirty = documents.some(item => item.content !== item.saved);
  const notify = store.notify;

  const openParsed = async (path: string, kind: DocumentPreviewKind): Promise<void> => {
    if (!bridge?.readPreview) { setParsed({ path, kind, error: "请重启桌面客户端以启用这个预览" }); return; }
    try {
      const model = await bridge.readPreview(path);
      setParsed(current => current?.path === path ? { path, kind, model } : current);
    } catch (cause) {
      setParsed(current => current?.path === path ? { path, kind, error: desktopErrorText(cause, path) } : current);
    }
  };
  const open = async (path: string): Promise<void> => {
    if (!bridge) return;
    // Parsed previews win: a .drawio.png is a diagram with a PNG preview, not
    // a plain image, and .drawio.svg is a diagram too.
    const parsedKind = documentPreviewKind(path);
    if (parsedKind) { setPreview(null); setParsed({ path, kind: parsedKind }); setError(""); void openParsed(path, parsedKind); return; }
    const kind = mediaKind(path);
    if (kind) { setPreview({ path, kind }); setParsed(null); setError(""); return; }
    setPreview(null);
    setParsed(null);
    const request = ++opening.current;
    if (documents.some(item => item.path === path)) { setActive(path); return; }
    try {
      const file = await bridge.readFile(path);
      setDocuments(current => current.some(item => item.path === path) ? current : [...current, { ...file, saved: file.content }]);
      if (request === opening.current) { setActive(path); setError(""); }
    } catch (cause) { setError(desktopErrorText(cause, path)); }
  };
  // Keyed on the request counter, not the path: reopening the file whose tab was
  // just closed is a new request for an unchanged path, and a path-only
  // dependency swallowed it — the file stayed shut until some other file was
  // opened first. `open` still refuses to reload a buffer that is already there,
  // so requesting an open file only refocuses its tab and never clobbers edits.
  useEffect(() => { if (store.file?.path) void open(store.file.path); }, [store.fileRequest]);
  useLayoutEffect(() => { bridge?.setDirty(dirty); }, [bridge, dirty]);

  const save = async (): Promise<void> => {
    if (!document || !bridge || savingRef.current || document.conflict || document.diskError) return;
    const snapshot = document;
    savingRef.current = true;
    setSaving(true);
    try {
      const result = await bridge.saveFile(snapshot);
      setDocuments(current => current.map(item => item.path === snapshot.path ? acceptSaved(item, result) : item));
      setError(""); notify(`已保存 ${snapshot.path}`);
    } catch (cause) { setError(desktopErrorText(cause, snapshot.path)); }
    finally { savingRef.current = false; setSaving(false); }
  };
  const showQuick = (): void => {
    setQuick(true); setQuery("");
    void bridge?.listFiles().then(setFiles).catch(cause => setError(desktopErrorText(cause)));
  };
  // Every way into and out of the preview goes through here, so the reading
  // position is recorded before the view that produced it unmounts.
  const switchView = (next: boolean): void => {
    const box = previewing ? previewBox.current : area.current;
    if (active && box) viewRatio.current[active] = scrollRatio(box);
    setPreviewing(next);
  };
  const recordPreviewScroll = (event: React.UIEvent<HTMLDivElement>): void => {
    if (active) viewRatio.current[active] = scrollRatio(event.currentTarget);
  };
  // Registered once and dispatched through a ref: the listener used to be
  // re-bound on every render and read that render's closure, so Ctrl+W could
  // close a document the user had already switched away from. The chord stays
  // out of text inputs (Ctrl+W is delete-word in readline and in most command
  // boxes) — only save always wins.
  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => {});
  keyHandler.current = event => {
    if (!activeView) return;
    const typing = typingTarget(event.target);
    if (isPreviewShortcut(event) && (markdown || tabular) && !typing) { event.preventDefault(); switchView(!previewing); return; }
    const chord = editorChord(event, { typing, hasDocument: Boolean(document) });
    if (chord === "save") { event.preventDefault(); void save(); }
    else if (chord === "quick-open") { event.preventDefault(); showQuick(); }
    else if (chord === "close-tab" && document) { event.preventDefault(); close(document); }
  };
  useEffect(() => {
    const key = (event: KeyboardEvent): void => keyHandler.current(event);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const close = (item: EditorDocument): void => {
    if (item.saved !== item.content && !window.confirm(`放弃 ${item.path} 的未保存更改？`)) return;
    const next = documents.filter(entry => entry.path !== item.path);
    setDocuments(next);
    if (active === item.path) setActive(next.at(-1)?.path ?? "");
  };
  const change = (content: string): void => setDocuments(current => current.map(item => item.path === active ? { ...item, content } : item));
  const locate = (): void => {
    const input = area.current;
    if (!input) return;
    const before = input.value.slice(0, input.selectionStart).split("\n");
    setPosition({ line: before.length, column: before.at(-1)!.length + 1 });
  };
  const matches = quickMatches(files, query);

  return <>
    <div className="desktop-editor-head"><span className="desktop-editor-title">{(preview?.path ?? parsed?.path ?? active) || "代码工作台"}</span><button onClick={showQuick} disabled={!bridge}>快速打开 ⌘/Ctrl P</button><button onClick={() => void save()} disabled={!document || saving || Boolean(diskIssue) || document.saved === document.content}>{saving ? "保存中…" : "保存"}</button>{toggle && <button className={previewing ? "desktop-preview-toggle on" : "desktop-preview-toggle"} aria-pressed={previewing} title={toggle.title} onClick={() => switchView(!previewing)}>{toggle.label}</button>}</div>
    <div className="desktop-document-tabs" role="tablist" aria-label="打开的文件">{documents.map(item => <div key={item.path} className={active === item.path ? "active" : ""}><button role="tab" aria-selected={active === item.path} title={item.path} onClick={() => { setActive(item.path); setPreview(null); setParsed(null); setPreviewing(false); }}>{item.content !== item.saved ? "● " : ""}{item.path.split("/").at(-1)}</button><button aria-label={`关闭 ${item.path}`} onClick={() => close(item)}>×</button></div>)}</div>
    {(error || diskIssue) && <div className="desktop-error" role="alert">{diskIssue || error}{document && <button onClick={async () => {
      if (!window.confirm("重新读取磁盘版本会放弃当前文件未保存内容，继续？")) return;
      try { const file = await bridge!.readFile(active); setDocuments(current => current.map(item => item.path === file.path ? { ...file, saved: file.content } : item)); setError(""); } catch (cause) { setError(desktopErrorText(cause, active)); }
    }}>重新读取磁盘</button>}</div>}
    {preview ? <DesktopMediaView key={preview.path} path={preview.path} kind={preview.kind} onClose={() => setPreview(null)} />
      : parsed ? <DesktopDocumentView key={parsed.path} path={parsed.path} kind={parsed.kind} model={parsed.model} error={parsed.error} onClose={() => setParsed(null)} />
        : document && previewing && tabular ? <CsvDocument key={`table ${active}`} path={active} content={document.content} scrollRef={previewBox} onScroll={recordPreviewScroll} />
          : document && previewing && markdown ? <MarkdownDocument key={`preview ${active}`} path={active} content={document.content} project={store.project} scrollRef={previewBox} onScroll={recordPreviewScroll} />
          : document ? <>
      <div className="desktop-code-editor" key={active}><pre className="desktop-line-numbers" ref={gutter} aria-hidden="true">{document.content.split("\n").map((_, index) => index + 1).join("\n")}</pre><div className="desktop-code-surface">
        {highlight && <pre className="desktop-code-highlight" ref={layer} aria-hidden="true"><HighlightedCode content={document.content} language={language} /></pre>}
        <textarea ref={area} className={highlight ? "highlighted" : undefined} aria-label={`编辑 ${active}`} value={document.content} spellCheck={false} autoCapitalize="off" autoCorrect="off" wrap="off" onChange={event => change(event.target.value)} onSelect={locate} onScroll={event => {
          const input = event.currentTarget;
          scrollMemory.current[active] = { top: input.scrollTop, left: input.scrollLeft };
          viewRatio.current[active] = scrollRatio(input);
          if (gutter.current) gutter.current.scrollTop = input.scrollTop;
          if (layer.current) layer.current.style.transform = `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`;
        }} onKeyDown={event => {
        if (event.key === "Tab") {
          event.preventDefault();
          const input = event.currentTarget;
          const start = input.selectionStart;
          input.setRangeText("  ", start, input.selectionEnd, "end");
          change(input.value); locate();
        }
      }} /></div></div>
      <div className="desktop-editor-info">{previewing && (markdown || tabular) ? <span>预览 · 未保存的更改也会显示</span> : <span>Ln {position.line}, Col {position.column}</span>}<span>UTF-8 · {active.split(".").at(-1)} · {document.content === document.saved ? "已保存" : "未保存"}</span><button onClick={() => { void store.submit(`请检查文件 ${active} 的代码，先解释问题和建议，不要修改文件。${document.content !== document.saved ? "注意：编辑器中存在尚未保存的更改，请先提醒我保存。" : ""}`); }}>让助手检查文件</button></div>
    </> : <div className="desktop-welcome"><span className="desktop-mark">L</span><h1>luban 工作台</h1><p>左侧浏览文件，中间编辑代码，右侧与助手协作。</p><button onClick={showQuick} disabled={!bridge}>打开文件 · ⌘/Ctrl P</button><p>⌘/Ctrl S 保存 · ⌘/Ctrl K 新任务 · ⌘/Ctrl ` 控制台</p>{!bridge && <p>代码编辑和命令执行仅在 Electron 桌面客户端可用。</p>}</div>}
    {quick && <div className="desktop-quick-backdrop" onClick={() => setQuick(false)}><section className="desktop-quick" role="dialog" aria-label="快速打开文件" onClick={event => event.stopPropagation()}><input autoFocus aria-label="搜索项目文件" placeholder="输入文件名或路径…（最多索引 5000 个文件）" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Escape") setQuick(false); if (event.key === "Enter" && matches[0]) { void open(matches[0]); setQuick(false); } }} /><div>{matches.map(path => <button key={path} onClick={() => { void open(path); setQuick(false); }}>{path}</button>)}{!matches.length && <p>没有匹配文件</p>}</div></section></div>}
  </>;
}
