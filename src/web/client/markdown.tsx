import React from "react";
import { isFileLink, isWebLink } from "./conversation-links";
import { previewImageUrl, resolveImageSource } from "./desktop-markdown";

function linkNode(value: string, label: React.ReactNode, key: string): React.ReactNode {
  if (isWebLink(value)) return <a key={key} href={value} target="_blank" rel="noreferrer noopener">{label}</a>;
  if (isFileLink(value) || /^file:\/\//iu.test(value)) return <a key={key} href="#" data-file-path={value}>{label}</a>;
  return <React.Fragment key={key}>{label}</React.Fragment>;
}

/* A compact code tokenizer. Dependency-free on purpose: the bundle ships
   inside the npm package and the package runtime has no frontend deps. */
const KEYWORDS = new Set(("abstract|as|async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|from|function|get|if|implements|import|in|instanceof|interface|let|new|null|of|package|private|protected|public|readonly|return|satisfies|set|static|super|switch|this|throw|true|try|type|typeof|undefined|var|void|while|with|yield|def|elif|except|lambda|None|True|False|raise|pass|and|or|not|is|end|then|fi|done|local|echo|fn|impl|match|mut|pub|struct|trait|use|where|loop|unsafe|mod|crate|select|insert|update|delete_from|go|defer|chan|package|func|range|map|nil|extern|register|typedef|sizeof|union|volatile|goto|signed|unsigned|short|long|float|double|char|int|bool|string|lambda|print|return|import|from").split("|"));

const LINE_COMMENT: Record<string, string> = {
  ts: "//", tsx: "//", js: "//", jsx: "//", mjs: "//", cjs: "//", json: "", java: "//", c: "//", h: "//",
  cpp: "//", cc: "//", hpp: "//", cs: "//", go: "//", rust: "//", rs: "//", swift: "//", kt: "//",
  py: "#", python: "#", sh: "#", bash: "#", zsh: "#", yaml: "#", yml: "#", toml: "#", rb: "#", ruby: "#",
  conf: "#", ini: "#", dockerfile: "#", makefile: "#", r: "#", pl: "#", sql: "--", lua: "--", vim: "--",
};

export interface Token { kind: "plain" | "key" | "str" | "num" | "com" | "type"; text: string }

const CLASS_NAMES: Record<Token["kind"], string> = {
  plain: "", key: "tok-key", str: "tok-str", num: "tok-num", com: "tok-com", type: "tok-type",
};

/**
 * Tokenize one line of code. Intentionally lightweight: it recognizes the
 * shapes that dominate real source (comments, strings, numbers, keywords,
 * capitalized type names) without pretending to be a language parser.
 */
export function tokenize(line: string, language = ""): Token[] {
  const comment = LINE_COMMENT[language] ?? (language ? "//" : "//");
  const tokens: Token[] = [];
  let index = 0;
  const push = (kind: Token["kind"], text: string): void => {
    if (!text) return;
    const last = tokens.at(-1);
    if (last && last.kind === kind) last.text += text;
    else tokens.push({ kind, text });
  };
  while (index < line.length) {
    const char = line[index]!;
    const rest = line.slice(index);
    if (comment && rest.startsWith(comment)) { push("com", rest); break; }
    if (rest.startsWith("/*")) {
      const end = line.indexOf("*/", index + 2);
      if (end < 0) { push("com", rest); break; }
      push("com", line.slice(index, end + 2));
      index = end + 2;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      let cursor = index + 1;
      while (cursor < line.length) {
        if (line[cursor] === "\\") { cursor += 2; continue; }
        if (line[cursor] === char) { cursor += 1; break; }
        cursor += 1;
      }
      push("str", line.slice(index, cursor));
      index = cursor;
      continue;
    }
    if (/[0-9]/u.test(char) && !/[\w$]/u.test(line[index - 1] ?? "")) {
      const match = /^[0-9][0-9a-fA-F_xXob.]*/u.exec(rest)!;
      push("num", match[0]);
      index += match[0].length;
      continue;
    }
    const word = /^[A-Za-z_$][\w$]*/u.exec(rest);
    if (word) {
      const text = word[0];
      if (KEYWORDS.has(text)) push("key", text);
      else if (/^[A-Z]/u.test(text)) push("type", text);
      else push("plain", text);
      index += text.length;
      continue;
    }
    push("plain", char);
    index += 1;
  }
  return tokens;
}

export const HighlightedLine = React.memo(function HighlightedLine({ line, language }: { line: string; language?: string }): React.ReactElement {
  if (!line) return <>{""}</>;
  const tokens = tokenize(line, language);
  return <>{tokens.map((token, index) => token.kind === "plain"
    ? <React.Fragment key={index}>{token.text}</React.Fragment>
    : <span key={index} className={CLASS_NAMES[token.kind]}>{token.text}</span>)}</>;
});

/* Markdown ------------------------------------------------------------- */

/** Where a document preview's relative image paths should be resolved from. */
export interface ImageContext {
  /** Directory of the previewed document, relative to the project root. */
  base: string;
  project: string;
}

/** Read from just after `](`. A filename may contain spaces and balanced
 * parentheses; only the outer `)` ends the image or its enclosing link. */
function imageDestination(text: string, start: number): { src: string; title?: string; end: number } | undefined {
  const title = /(?:"([^"\n]*)"|'([^'\n]*)'|\(([^()\n]*)\))[ \t]*\)/uy;
  const source = (end: number): string => text.slice(start, end).trim()
    .replace(/^<([^<>]*)>$/u, "$1").replace(/\\([() ])/gu, "$1");
  let depth = 0;
  let angled = text[start] === "<";
  for (let i = start; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\\") { i++; continue; }
    if (text.startsWith("![", i)) return; // A broken image must not consume the next one.
    if (angled) { if (char === ">") angled = false; continue; }
    if (!depth && (char === '"' || char === "'" || char === "(") && /[ \t]/u.test(text[i - 1] ?? "")) {
      title.lastIndex = i;
      const match = title.exec(text);
      if (match) return { src: source(i), title: match[1] ?? match[2] ?? match[3], end: title.lastIndex };
    }
    if (char === "(") depth++;
    if (char === ")") {
      if (!depth) return { src: source(i), end: i + 1 };
      depth--;
    }
  }
}

function inlineNodes(text: string, keyPrefix: string, images?: ImageContext, plainFiles = false): React.ReactNode[] {
  // A phone has no local file opener. Keep references readable and don't
  // fetch model-provided images in the background on a remote device.
  const reference = (value: string, label: React.ReactNode, key: string) => plainFiles && !isWebLink(value)
    ? <React.Fragment key={key}>{label}</React.Fragment> : linkNode(value, label, key);
  const nodes: React.ReactNode[] = [];
  // Recognize `[![alt](` before a plain link can consume the image as its label.
  const pattern = /\[?!\[([^\]\n]*)\]\(|`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\s]+\)|~~[^~]+~~|https?:\/\/[^\s<>`，。！？；）\]]+/gu;
  let last = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(text))) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    const key = `${keyPrefix}-i${index++}`;
    const alt = match[1];
    const image = alt !== undefined ? imageDestination(text, pattern.lastIndex) : undefined;
    if (image) {
      const wrapped = token.startsWith("[");
      const link = wrapped && text.startsWith("](", image.end) ? imageDestination(text, image.end + 2) : undefined;
      if (wrapped && !link) nodes.push("[");
      pattern.lastIndex = link?.end ?? image.end;
      const resolved = resolveImageSource(image.src, images?.base);
      if (plainFiles) {
        nodes.push(<span key={key}>{alt || image.src}</span>);
      } else if (resolved && (resolved.kind === "url" || images)) {
        const img = <img key={key} className="md-image" src={previewImageUrl(resolved, images?.project ?? "")} alt={alt} title={image.title} loading="lazy" />;
        nodes.push(link ? linkNode(link.src, img, key) : img);
      } else {
        nodes.push(linkNode(link?.src ?? image.src, <span className="md-image">{alt ? `🖼 ${alt}` : "🖼 图片"}</span>, key));
      }
    }
    else if (token.startsWith("`")) nodes.push(reference(token.slice(1, -1), <code className="inline">{token.slice(1, -1)}</code>, key));
    else if (isWebLink(token)) {
      const url = token.replace(/[.,;!?)]+$/u, "");
      nodes.push(linkNode(url, url, key), token.slice(url.length));
    }
    else if (token.startsWith("**")) nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    else if (token.startsWith("~~")) nodes.push(<del key={key}>{token.slice(2, -2)}</del>);
    else if (token.startsWith("*")) nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    else {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/u.exec(token);
      if (link) nodes.push(reference(link[2]!, link[1], key));
      else nodes.push(token);
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function codeBlock(code: string, language: string, key: string): React.ReactElement {
  const lines = code.replace(/\n$/u, "").split("\n");
  return (
    <pre key={key} className="codeblock">
      <code>
        {lines.map((line, index) => (
          <React.Fragment key={index}>
            <HighlightedLine line={line} language={language} />
            {index < lines.length - 1 ? "\n" : null}
          </React.Fragment>
        ))}
      </code>
    </pre>
  );
}

/** Lines that open a block of their own; a paragraph never swallows them. */
const BLOCK_START = /^\s*(?:```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s|\|)/u;

/** A line ending like this finishes an idea, so the next line starts a block. */
const ENDS_SENTENCE = /[。！？…；!?;:]\s*$/u;

const CJK_CHAR = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/u;

/**
 * `**契约**：正文` on one line. A bold lead-in is the section label a model uses
 * where it would otherwise write a Markdown heading, so it renders as a heading
 * with its prose underneath instead of bold text buried in a paragraph.
 */
function labelOf(line: string): [string, string, string] | null {
  const match = /^\*\*([^*\n]{1,40})\*\*\s*[:：]?\s*(.*)$/u.exec(line);
  if (!match) return null;
  const label = (match[1] ?? "").trim();
  // A bold sentence is emphasis, not a label.
  if (!label || /[。！？!?，,]$/u.test(label)) return null;
  let rest = (match[2] ?? "").trim();
  // "**契约**（`path.ts`）：…" — the parenthetical qualifies the label, so it sits
  // beside the heading and the prose below starts on its own sentence.
  let note = "";
  const aside = /^[（(]([^）)]{1,60})[）)]\s*[:：]?\s*/u.exec(rest);
  if (aside) { note = (aside[1] ?? "").trim(); rest = rest.slice(aside[0].length).trim(); }
  return [label, note, rest];
}

/** Join wrapped lines: Chinese needs no space, Latin words do. */
function joinLines(left: string, right: string): string {
  if (!left) return right;
  const last = left.at(-1) ?? "";
  const first = right[0] ?? "";
  return CJK_CHAR.test(last) && CJK_CHAR.test(first) ? left + right : `${left} ${right}`;
}

/**
 * Render a bounded subset of Markdown as React elements.
 *
 * Everything is escaped by construction: no `dangerouslySetInnerHTML` is used,
 * so untrusted model or file content can never inject markup.
 */
export const Markdown = React.memo(function Markdown({ text, base, project, plainFiles }: { text: string; base?: string; project?: string; plainFiles?: boolean }): React.ReactElement {
  // Only a document preview knows its own directory; chat and console callers
  // pass nothing, keep resolving remote images and leave workspace paths as text.
  const images: ImageContext | undefined = base === undefined && project === undefined
    ? undefined
    : { base: base ?? "", project: project ?? "" };
  const inline = (body: string, keyPrefix: string): React.ReactNode[] => inlineNodes(body, keyPrefix, images, plainFiles);
  const lines = (text ?? "").replaceAll("\r\n", "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let index = 0;
  let key = 0;

  while (index < lines.length) {
    const line = lines[index]!;

    const fence = /^\s*```\s*([\w+-]*)\s*$/u.exec(line);
    if (fence) {
      const language = fence[1] ?? "";
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/u.test(lines[index]!)) { body.push(lines[index]!); index += 1; }
      index += 1;
      blocks.push(codeBlock(body.join("\n"), language, `b${key++}`));
      continue;
    }

    if (!line.trim()) { index += 1; continue; }

    const heading = /^(#{1,6})\s+(.*)$/u.exec(line);
    if (heading) {
      const level = Math.min(4, heading[1]!.length);
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4";
      blocks.push(<Tag key={`b${key++}`}>{inline(heading[2] ?? "", `h${key}`)}</Tag>);
      index += 1;
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(line)) { blocks.push(<hr key={`b${key++}`} />); index += 1; continue; }

    if (/^\s*>\s?/u.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^\s*>\s?/u.test(lines[index]!)) { quote.push(lines[index]!.replace(/^\s*>\s?/u, "")); index += 1; }
      blocks.push(<blockquote key={`b${key++}`}>{inline(quote.join(" "), `q${key}`)}</blockquote>);
      continue;
    }

    if (/^\s*\|.*\|\s*$/u.test(line) && /^\s*\|[\s:|-]+\|\s*$/u.test(lines[index + 1] ?? "")) {
      const header = line.trim().replace(/^\||\|$/gu, "").split("|").map(cell => cell.trim());
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && /^\s*\|.*\|\s*$/u.test(lines[index]!)) {
        rows.push(lines[index]!.trim().replace(/^\||\|$/gu, "").split("|").map(cell => cell.trim()));
        index += 1;
      }
      // A table keeps its own readable width and scrolls sideways; squeezing it
      // into a narrow panel left three characters per cell.
      blocks.push(
        <div className="md-table" key={`b${key++}`}>
          <table>
            <thead><tr>{header.map((cell, i) => <th key={i}>{inline(cell, `th${i}`)}</th>)}</tr></thead>
            <tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, i) => <td key={i}>{inline(cell, `td${rowIndex}-${i}`)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
      continue;
    }

    const list = /^\s*([-*+]|\d+[.)])\s+/u.exec(line);
    if (list) {
      const ordered = /\d/u.test(list[1]!);
      const items: string[] = [];
      while (index < lines.length) {
        const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/u.exec(lines[index]!);
        if (!item) {
          // A lazily continued paragraph inside the current list item.
          if (items.length && lines[index]!.trim() && /^\s{2,}\S/u.test(lines[index]!)) { items[items.length - 1] += ` ${lines[index]!.trim()}`; index += 1; continue; }
          break;
        }
        // Task lists: a checkbox is content, not a literal "[x]".
        items.push((item[1] ?? "").replace(/^\[( |x|X)\]\s+/u, (_mark, state: string) => state === " " ? "☐ " : "☑ "));
        index += 1;
      }
      const Tag = ordered ? "ol" : "ul";
      blocks.push(<Tag key={`b${key++}`}>{items.map((item, i) => <li key={i}>{inline(item, `li${key}-${i}`)}</li>)}</Tag>);
      continue;
    }

    // A paragraph is a run of plain lines. Models write one idea per line and
    // lead it with a bold label ("**契约**：…"), so a line that ends a sentence —
    // or a line that opens a label — starts a new block. Joining all of it with
    // spaces is what turned a whole answer into one grey block of text.
    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index]!;
      if (!current.trim() || BLOCK_START.test(current)) break;
      if (paragraph.length && (ENDS_SENTENCE.test(paragraph.at(-1)!) || labelOf(current))) break;
      paragraph.push(current);
      index += 1;
    }
    if (!paragraph.length) { paragraph.push(line); index += 1; }
    const text = paragraph.reduce(joinLines, "");
    const label = labelOf(text);
    if (label) {
      const [heading, note, rest] = label;
      blocks.push(
        <h3 className="md-lead" key={`b${key++}`}>
          {inline(heading, `l${key}`)}
          {note ? <span className="md-lead-note"> {inline(note, `n${key}`)}</span> : null}
        </h3>,
      );
      if (rest) blocks.push(<p key={`b${key++}`}>{inline(rest, `p${key}`)}</p>);
    } else {
      blocks.push(<p key={`b${key++}`}>{inline(text, `p${key}`)}</p>);
    }
  }

  return <div className="md">{blocks}</div>;
});
