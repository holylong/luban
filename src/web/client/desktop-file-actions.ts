import { joinPath, parentPath } from "./desktop-file-menu";
import { entryName } from "./desktop-rename";

/** What the file tree holds after 复制 / 剪切, ready for 粘贴. */
export interface FileClipboard {
  paths: string[];
  mode: "copy" | "cut";
}

/**
 * A duplicate name that does not collide: "a.ts" → "a copy.ts" → "a copy 2.ts".
 * Directories and dotfiles keep their whole name as the stem.
 */
export function copyName(name: string, taken: Iterable<string> = []): string {
  const used = new Set(taken);
  const dot = name.startsWith(".") ? -1 : name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const suffix = dot > 0 ? name.slice(dot) : "";
  let candidate = `${stem} copy${suffix}`;
  for (let index = 2; used.has(candidate); index += 1) candidate = `${stem} copy ${index}${suffix}`;
  return candidate;
}

export interface PasteStep {
  from: string;
  to: string;
  /** True for 剪切: the source is moved, not duplicated. */
  move: boolean;
}

export interface PastePlan {
  steps: PasteStep[];
  /** Names the destination already uses; a paste never overwrites. */
  blocked: string[];
}

/**
 * What 粘贴 into `dir` would do. Copies always land under a fresh name, moves
 * keep theirs and are skipped when the entry is already there or the name is
 * taken (a paste must not silently rename or overwrite).
 */
export function pastePlan(clipboard: FileClipboard, dir: string, taken: Iterable<string> = []): PastePlan {
  const used = new Set(taken);
  const steps: PasteStep[] = [];
  const blocked: string[] = [];
  for (const path of clipboard.paths) {
    if (!path) continue;
    const name = entryName(path);
    if (clipboard.mode === "cut") {
      if (parentPath(path) === dir) continue;
      if (used.has(name)) { blocked.push(name); continue; }
      used.add(name);
      steps.push({ from: path, to: joinPath(dir, name), move: true });
      continue;
    }
    const next = copyName(name, used);
    used.add(next);
    steps.push({ from: path, to: joinPath(dir, next), move: false });
  }
  return { steps, blocked };
}

/**
 * A `cd` for the integrated terminal. Double quotes work in sh, zsh, cmd and
 * PowerShell; the workspace root is "." so the shell stays in the project root
 * instead of jumping to the user's home directory.
 */
export function cdCommand(dir: string): string {
  const target = dir ? dir.replace(/(["$`\\])/g, "\\$1") : ".";
  return `cd "${target}"\n`;
}
