import React from "react";
import { Markdown } from "./markdown";
import { previewSource } from "./desktop-markdown";

/**
 * Read-only rendering of the editor buffer. It takes the live content rather
 * than the saved file, so unsaved edits show up as you type — the whole point
 * of previewing inside the editor instead of opening the file elsewhere.
 *
 * `scrollRef`/`onScroll` expose the scrolling container so the editor can carry
 * its reading position across the preview toggle: the rendered page is a
 * different height than the raw text, so the editor maps a ratio, not an offset.
 */
export function MarkdownDocument({ path, content, scrollRef, onScroll }: {
  path: string;
  content: string;
  scrollRef?: React.Ref<HTMLDivElement>;
  onScroll?: (event: React.UIEvent<HTMLDivElement>) => void;
}): React.ReactElement {
  return <div className="desktop-markdown-doc" role="document" aria-label={`预览 ${path}`} ref={scrollRef} onScroll={onScroll}>
    <article className="desktop-markdown-page">
      {content.trim()
        ? <Markdown text={previewSource(content)} />
        : <p className="desktop-markdown-empty">这个文件还是空的。切回编辑输入内容，预览会跟着更新。</p>}
    </article>
  </div>;
}
