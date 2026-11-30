/**
 * What a file-tree operation did to the disk, so the editor can follow it.
 *
 * Renaming a file the editor has open used to leave the tab pinned to the old
 * path: the tree said `b.txt`, the tab still said `a.txt`, and both Ctrl+S and
 * 「重新读取磁盘」 failed with "已不存在" — the only way out was discarding the
 * draft. The tree reports the change here and the editor remaps its buffers.
 */
export type PathChange =
  | { kind: "rename"; from: string; to: string }
  | { kind: "remove"; path: string };

type Listener = (change: PathChange) => void;
const listeners = new Set<Listener>();

/** Subscribe for the lifetime of a component; the returned function detaches. */
export function watchPathChanges(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Announce a completed tree operation. Copying into a listener keeps a
 *  handler that unsubscribes from inside the callback from skipping the rest. */
export function reportPathChange(change: PathChange): void {
  for (const listener of [...listeners]) listener(change);
}

/**
 * Where `path` lives after `change`:
 * - the same path, untouched;
 * - the new path, when the entry — or a folder above it — was renamed/moved;
 * - undefined, when it no longer exists (trashed, or inside a trashed folder).
 */
export function movedPath(path: string, change: PathChange): string | undefined {
  const gone = (from: string): boolean => path === from || path.startsWith(`${from}/`);
  if (change.kind === "remove") return gone(change.path) ? undefined : path;
  if (path === change.from) return change.to;
  if (path.startsWith(`${change.from}/`)) return `${change.to}${path.slice(change.from.length)}`;
  return path;
}
