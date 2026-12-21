import type { FileEntry } from "./types";

/** Last segment of a native path, shared by the project picker and terminal tabs. */
export function folderLabel(path: string | undefined): string {
  const text = (path ?? "").trim();
  if (!text) return "";
  const parts = text.split(/[\\/]+/u).filter(Boolean);
  return parts.at(-1) ?? "";
}

/**
 * Which folders a reload has to read. The explorer caches one listing per
 * folder, so refreshing only the root left an expanded folder showing files
 * that no longer existed — or hiding files that had just been created.
 */
export function reloadPaths(expanded: Record<string, boolean>): string[] {
  return ["", ...Object.keys(expanded).filter(path => expanded[path]).sort()];
}

/** Skip a state write when a poll returns exactly what is already rendered. */
export function sameTree(previous: FileEntry[] | undefined, next: FileEntry[]): boolean {
  if (!previous || previous.length !== next.length) return false;
  return previous.every((entry, index) => {
    const other = next[index]!;
    return entry.name === other.name && entry.path === other.path && entry.type === other.type && entry.size === other.size;
  });
}

/**
 * Whether a listing requested as `seq` is still the newest answer for `path`.
 * A 2.5s poll and a manual refresh overlap; without this a poll issued before
 * "新建文件" could land after the refresh and paint the folder without the new
 * file, so the tree contradicted the disk until the next tick.
 */
export function newestListing(applied: Record<string, number>, path: string, seq: number): boolean {
  return (applied[path] ?? 0) <= seq;
}
