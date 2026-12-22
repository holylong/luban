import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Markdown } from "./markdown";

const html = (text: string): string => renderToStaticMarkup(<Markdown text={text} />);

it("links bare URLs and code-wrapped file references, but not code blocks", () => {
  const out = html("打开 https://example.com/a?q=1。以及 `src/a.ts:42` 和 [报告](docs/report.pdf)。\n\n```ts\nhttps://example.com/code\n```");
  expect(out).toContain('href="https://example.com/a?q=1"');
  expect(out).toContain('data-file-path="src/a.ts:42"');
  expect(out).toContain('data-file-path="docs/report.pdf"');
  expect(out).not.toContain('href="https://example.com/code"');
});
it("never emits executable or custom-scheme links from model output", () => {
  const out = html("[bad](javascript:alert) [data](data:text/html,evil) [app](vscode://file/a)");
  expect(out).not.toContain("href=");
});

it("gives a bold lead-in its own heading instead of burying it in prose", () => {
  const out = html("先说结论：可以。\n\n**契约**：`POST /match` 返回成员。\n\n**限制**：只支持本机。");
  expect(out).toContain('<h3 class="md-lead">契约</h3>');
  expect(out).toContain('<h3 class="md-lead">限制</h3>');
  // The label is a section header, not emphasis inside the paragraph.
  expect(out).not.toContain("<strong>契约</strong>");
  expect(out).toContain("<p><code class=\"inline\">POST /match</code> 返回成员。</p>");
});

it("moves a label's parenthetical beside the heading", () => {
  const out = html("**契约**（`identity.py`）：`POST /match` 返回成员。");
  expect(out).toContain('<h3 class="md-lead">契约<span class="md-lead-note"> <a href="#" data-file-path="identity.py"><code class="inline">identity.py</code></a></span></h3>');
  expect(out).toContain('<p><code class="inline">POST /match</code> 返回成员。</p>');
});

it("keeps an emphasised sentence as emphasis", () => {
  const out = html("**是的，可以。** 具体来说只需要补一条兜底。");
  expect(out).not.toContain("md-lead");
  expect(out).toContain("<strong>是的，可以。</strong>");
});

it("breaks a one-sentence-per-line answer into separate paragraphs", () => {
  const out = html("修复了 A。\n修复了 B。\n测试全绿，没有新增失败。");
  expect(out.match(/<p>/gu)?.length).toBe(3);
  expect(out).toContain("<p>修复了 B。</p>");
});

it("joins a wrapped sentence without inventing spaces inside Chinese text", () => {
  expect(html("这一行没有说完\n继续写下一行")).toContain("<p>这一行没有说完继续写下一行</p>");
  expect(html("wrapped english line\ncontinues here")).toContain("<p>wrapped english line continues here</p>");
});

it("starts a new block at a label even without a blank line before it", () => {
  const out = html("第一段结论。\n**下一步**：跑全量测试。");
  expect(out).toContain('<h3 class="md-lead">下一步</h3>');
  expect(out).toContain("<p>第一段结论。</p>");
});

it("leaves headings, lists and tables untouched", () => {
  const out = html("## 结论\n\n- 甲\n- 乙\n\n| 项 | 值 |\n| --- | --- |\n| a | 1 |");
  expect(out).toContain("<h2>结论</h2>");
  expect(out).toContain("<li>甲</li>");
  expect(out).toContain("<table>");
  expect(out).not.toContain("md-lead");
});

it("renders remote images as images and unresolved workspace paths as labelled links", () => {
  const out = html("![luban](assets/luban.png) 与 ![bee](https://example.com/b.png)");
  // Without a document base there is nothing to resolve `assets/luban.png`
  // against, so it stays a labelled file link; a remote URL is a real image.
  expect(out).toContain('data-file-path="assets/luban.png"');
  expect(out).toContain("🖼 luban");
  expect(out).toContain('<img class="md-image" src="https://example.com/b.png" alt="bee"');
  expect(out).not.toContain("![");
});

it("keeps image URLs intact and leaves code examples and incomplete markup alone", () => {
  const out = html('`![literal](a.png)` ![unfinished](b.png ![web](https://example.com/a_(b).png?q=%20#x \'说明\') 后文');
  expect(out).toContain('<code class="inline">![literal](a.png)</code> ![unfinished](b.png ');
  expect(out).toContain('src="https://example.com/a_(b).png?q=%20#x" alt="web" title="说明"');
  expect(out).toContain(' 后文</p>');
  expect(out).not.toContain("/api/asset");
});

it("serves preview images through the workspace asset route", () => {
  const out = renderToStaticMarkup(<Markdown text={"![shot](./img/shot.png)"} base="docs" project="proj" />);
  expect(out).toContain('<img class="md-image" src="/api/asset?path=docs%2Fimg%2Fshot.png&amp;project=proj" alt="shot"');
  expect(out).not.toContain("🖼");
  // A path that climbs out of the workspace is not fetchable; keep it as text.
  expect(renderToStaticMarkup(<Markdown text={"![out](../../secret.png)"} base="docs" project="proj" />)).toContain("🖼 out");
});
