import React, { useRef, useState } from "react";
import { desktopErrorText, type MarkdownExportFormat } from "./desktop-bridge";
import { Markdown } from "./markdown";
import { previewSource } from "./desktop-markdown";

const imageType = /^image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)$/i;
const imageBudget = 12 * 1024 * 1024;

/** Snapshot the preview immediately; resolve only its own workspace assets. */
async function exportMarkup(article: HTMLElement): Promise<string> {
  const snapshot = article.cloneNode(true) as HTMLElement;
  const cache = new Map<string, string>();
  let remaining = imageBudget;
  for (const image of snapshot.querySelectorAll("img")) {
    const source = image.getAttribute("src") ?? "";
    if (source.startsWith("data:")) continue; // Main process validates the MIME and encoding.
    image.removeAttribute("src");
    if (!source.startsWith("/api/asset?")) continue;
    try {
      let data = cache.get(source);
      if (!data && remaining > 0) {
        const response = await fetch(source, { signal: AbortSignal.timeout(5000), redirect: "error" });
        const size = Number(response.headers.get("content-length"));
        if (!response.ok || size > remaining || !imageType.test(response.headers.get("content-type") ?? "")) {
          await response.body?.cancel();
          continue;
        }
        const blob = await response.blob();
        if (blob.size > remaining) continue;
        data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        cache.set(source, data);
      }
      if (data && data.length <= remaining) {
        remaining -= data.length;
        image.setAttribute("src", data);
      }
    } catch { /* Unavailable images keep their alternative text. */ }
  }
  return snapshot.innerHTML;
}

/** Directory of a document, the base that `![](./shot.png)` resolves against. */
function directoryOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut > 0 ? path.slice(0, cut) : "";
}

/**
 * Read-only rendering of the editor buffer. It takes the live content rather
 * than the saved file, so unsaved edits show up as you type — the whole point
 * of previewing inside the editor instead of opening the file elsewhere.
 *
 * `scrollRef`/`onScroll` expose the scrolling container so the editor can carry
 * its reading position across the preview toggle: the rendered page is a
 * different height than the raw text, so the editor maps a ratio, not an offset.
 *
 * `project` scopes the image requests: the preview hands relative `![](...)`
 * paths to the workspace asset route, which needs to know which workspace.
 */
export function MarkdownDocument({ path, content, project, scrollRef, onScroll }: {
  path: string;
  content: string;
  project?: string;
  scrollRef?: React.Ref<HTMLDivElement>;
  onScroll?: (event: React.UIEvent<HTMLDivElement>) => void;
}): React.ReactElement {
  const article = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const exportMarkdown = typeof window === "undefined" ? undefined : window.lubanDesktop?.exportMarkdown;
  async function save(format: MarkdownExportFormat): Promise<void> {
    if (!article.current || !exportMarkdown || busy) return;
    setBusy(true);
    setStatus("");
    try {
      const result = await exportMarkdown({ format, name: path, html: await exportMarkup(article.current) });
      if (!result.canceled) setStatus(`已导出：${result.name}`);
    } catch (cause) {
      setStatus(`导出失败：${desktopErrorText(cause)}`);
    } finally { setBusy(false); }
  }
  return <>
    {exportMarkdown && <div className="desktop-editor-head">
      <label>导出 Markdown <select aria-label="导出 Markdown 格式" value="" disabled={busy || !content.trim()} onChange={event => void save(event.target.value as MarkdownExportFormat)}>
        <option value="" disabled>选择格式</option>
        <option value="pdf">PDF</option><option value="html">HTML</option>
        <option value="docx">DOCX（LibreOffice）</option><option value="doc">DOC（LibreOffice）</option>
      </select></label>
      <span role="status">{busy ? "导出中…" : status}</span>
    </div>}
    <div className="desktop-markdown-doc" role="document" aria-label={`预览 ${path}`} ref={scrollRef} onScroll={onScroll}>
      <article className="desktop-markdown-page" ref={article}>
        {content.trim()
          ? <Markdown text={previewSource(content)} base={directoryOf(path)} project={project ?? ""} />
          : <p className="desktop-markdown-empty">这个文件还是空的。切回编辑输入内容，预览会跟着更新。</p>}
      </article>
    </div>
  </>;
}
