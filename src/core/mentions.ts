import { readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { GOAL_COMMAND } from "./goal.js";
import { MAX_IMAGE_BYTES, MAX_IMAGES } from "./image-input.js";
import { resolveInside } from "./paths.js";
import { redactSecrets } from "./redact.js";
import type { AttachedImage } from "./types.js";
import { toAttachedImage } from "./vision.js";

/** Quoted paths support spaces. Unquoted paths end before prose punctuation. */
const MENTION = /(?<![\w.])@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([\p{L}\p{M}\p{N}_./-]+))/gu;
const TRAILING_MENTION = /(?<![\w.])@([\p{L}\p{M}\p{N}_./-]*)$/u;

export function atToken(input: string): string | null {
  return input.match(TRAILING_MENTION)?.[1] ?? null;
}

export function completeMention(input: string, path: string): string {
  const target = /^[\p{L}\p{M}\p{N}_./-]+$/u.test(path) ? path : `"${path}"`;
  return input.replace(TRAILING_MENTION, () => `@${target} `);
}

export async function expandAtMentions(workspace: string, text: string, imagesOnly = false) {
  const paths = new Set<string>();
  for (const match of text.matchAll(MENTION)) {
    const path = match[1] ?? match[2] ?? match[3]!.replace(/\.+$/u, "");
    if (!path || isAbsolute(path) || (imagesOnly && !toAttachedImage(path))) continue;
    paths.add(path);
    if (paths.size === MAX_IMAGES) break;
  }
  const chunks: string[] = [];
  const images: AttachedImage[] = [];
  for (const path of paths) {
    try {
      const absolute = await resolveInside(workspace, path);
      const info = await stat(absolute);
      if (!info.isFile()) continue;
      const image = toAttachedImage(path);
      if (image) {
        if (info.size <= MAX_IMAGE_BYTES) images.push(image);
      } else if (chunks.length < 5 && info.size <= 200_000) {
        const content = await readFile(absolute, "utf8");
        chunks.push(`<attached file="${path}">\n${redactSecrets(content).slice(0, 12_000)}\n</attached>`);
      }
    } catch { /* Unavailable paths stay literal in the user message. */ }
  }
  if (!chunks.length) return { text, images };
  // A queued goal is parsed after expansion. Keep its command at the start.
  const prefix = text.match(GOAL_COMMAND)?.[0] ?? "";
  return { text: `${prefix}${chunks.join("\n\n")}\n\n${text.slice(prefix.length)}`, images };
}
