// Markdown preview support for the desktop editor. The decision logic lives
// here, away from the component, so the button, the shortcut and the tests all
// ask the same question about a path instead of each keeping its own list.

/** Extensions the preview renders. Anything else stays in the code editor. */
const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx", "mdown", "mkd", "mdwn"]);

/** Editor language for a path, matching `editorLanguage` in desktop-syntax. */
function extensionOf(path: string): string {
  const name = path.split("/").at(-1) ?? "";
  if (!name) return "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** True for the Markdown documents the preview button applies to. */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTENSIONS.has(extensionOf(path));
}

export interface PreviewAction {
  /** Button face: the mode it switches to, the way VS Code labels the toggle. */
  label: string;
  title: string;
  pressed: boolean;
}

/**
 * The preview button's state for one document, or null when the file is not
 * Markdown — a disabled button on every `.ts` tab would be noise.
 */
export function previewAction(path: string, previewing: boolean): PreviewAction | null {
  if (!isMarkdownPath(path)) return null;
  return previewing
    ? { label: "编辑", title: "回到编辑(⌘/Ctrl+Shift+V)", pressed: true }
    : { label: "预览", title: "预览 Markdown(⌘/Ctrl+Shift+V)", pressed: false };
}

/**
 * ⌘/Ctrl+Shift+V toggles the preview, the same chord VS Code uses for
 * "Markdown: Open Preview to the Side". Plain ⌘V must keep pasting.
 */
export function isPreviewShortcut(event: { key: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }): boolean {
  return event.key.toLowerCase() === "v" && event.shiftKey === true && (event.metaKey === true || event.ctrlKey === true);
}

/** Every HTML tag, including self-closing ones and their attributes. */
const HTML_TAG = /<\/?[a-zA-Z][^<>]*>/gu;
const HTML_COMMENT = /<!--[\s\S]*?-->/gu;

export interface PreviewImage {
  /** `url` keeps the reference as-is; `workspace` is relative to the project root. */
  kind: "url" | "workspace";
  value: string;
}

const IMAGE_URL = /^(?:https?:\/\/|data:image\/)/iu;

/**
 * Where an `![alt](src)` in a previewed document actually points.
 *
 * The preview runs in the web UI, so `![](./shot.png)` is relative to the
 * document on disk, not to the browser page: resolving it against the page URL
 * asked the UI server for its own `/shot.png` and the image silently stayed
 * blank. Everything that is not a remote or `data:` URL is therefore resolved
 * against the document's directory and handed to the workspace asset route.
 * A path that climbs out of the workspace, or a scheme that cannot be fetched
 * (file:, mailto:, javascript:), returns null so the caller falls back to text.
 */
export function resolveImageSource(src: string, base = ""): PreviewImage | null {
  const raw = src.trim();
  if (!raw) return null;
  if (IMAGE_URL.test(raw)) return { kind: "url", value: raw };
  if (/^[a-z][a-z0-9+.-]*:/iu.test(raw)) return null;
  // `?v=1` and `#frag` are page concerns; the asset route reads the file itself.
  const path = raw.replace(/[?#][\s\S]*$/u, "");
  if (!path) return null;
  const absolute = path.startsWith("/") ? path.replace(/^\/+/u, "") : [base, path].filter(Boolean).join("/");
  const parts: string[] = [];
  for (const segment of absolute.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return null; // climbed above the project root
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.length ? { kind: "workspace", value: parts.join("/") } : null;
}

/** The URL the preview's `<img>` asks for, scoped to one project. */
export function previewImageUrl(image: PreviewImage, project: string): string {
  if (image.kind === "url") return image.value;
  const search = new URLSearchParams({ path: image.value });
  if (project) search.set("project", project);
  return `/api/asset?${search.toString()}`;
}

/**
 * READMEs are markdown plus the HTML GitHub still accepts: centred banners,
 * `<sub>` captions, `<img>` logos, `<br>` inside table cells. Rendering that
 * literally filled the preview with tag soup, so the preview strips the markup
 * but keeps the text inside it. Chat rendering is untouched — this only shapes
 * the file being previewed.
 */
export function previewSource(content: string): string {
  return content
    // Script and style bodies are not document text; dropping only the tags
    // would leave their code behind as a paragraph.
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/giu, "")
    .replace(HTML_COMMENT, "")
    .replace(/<img\b[^>]*>/giu, tag => {
      const src = /\bsrc\s*=\s*["']([^"']+)["']/iu.exec(tag)?.[1] ?? "";
      const alt = /\balt\s*=\s*["']([^"']*)["']/iu.exec(tag)?.[1] ?? "";
      return src ? `![${alt}](${src})` : "";
    })
    .replace(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu, (_tag, href: string, text: string) => `[${text.replace(HTML_TAG, "").trim()}](${href})`)
    // Inside a table row a newline would end the row, so a hard break becomes a
    // space instead of splitting the cell in two.
    .replace(/<br\s*\/?>/giu, " ")
    .replace(HTML_TAG, "");
}
