import React, { useEffect, useState } from "react";
import { desktopErrorText } from "./desktop-bridge";
import type { WorkbenchStore } from "./store";

/** `a/b/c.md` → `c.md`; absolute folders on either platform are split the same way. */
export function baseName(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

/** The folder a recent file lives in, relative to the project root. */
export function parentFolder(path: string): string {
  const parts = path.split("/");
  parts.pop();
  return parts.join("/");
}

/**
 * 最近: the files and folders this project has used lately, one click each.
 *
 * Both lists come from the main process (it owns the history file and checks
 * that every path still exists), so a deleted file or an unmounted folder does
 * not appear as a row that fails when clicked. Files open in the editor exactly
 * like a file-tree click; folders go through the same workspace switch the
 * project menu uses.
 */
export function DesktopRecent({ store }: { store: WorkbenchStore }): React.ReactElement {
  const bridge = typeof window === "undefined" ? undefined : window.lubanDesktop;
  const [folders, setFolders] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  // The tab component unmounts when another tab is shown, so opening 最近
  // re-reads the history instead of painting what it looked like at startup.
  useEffect(() => {
    let live = true;
    if (!bridge?.recentHistory) { setLoading(false); return undefined; }
    bridge.recentHistory()
      .then(reply => { if (!live) return; setFolders(reply.folders); setFiles(reply.files); setError(""); })
      .catch(cause => { if (live) setError(desktopErrorText(cause)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [bridge]);

  const openFolder = async (path: string): Promise<void> => {
    try {
      const reply = await bridge?.openWorkspacePath?.(path);
      if (reply?.focused) store.notify(`「${baseName(path)}」已在另一个窗口打开`);
    } catch (cause) { store.notify(desktopErrorText(cause, path), true); }
  };

  return <div className="desktop-explorer-scroll">
    {error && <div className="desktop-error">{error}</div>}
    <div className="desktop-section"><span>最近的文件</span></div>
    {files.map(path => <button
      key={`file:${path}`}
      className={`desktop-list-row${store.file?.path === path ? " active" : ""}`}
      title={path}
      onClick={() => void store.openFile(path)}
    >
      <span>{baseName(path)}</span>
      <small>{parentFolder(path) || "项目根目录"}</small>
    </button>)}
    {!loading && !files.length && <div className="desktop-muted">还没有打开过的文件</div>}
    <div className="desktop-section"><span>最近的文件夹</span></div>
    {folders.map(path => <button
      key={`folder:${path}`}
      className="desktop-list-row"
      title={path}
      onClick={() => void openFolder(path)}
    >
      <span>{baseName(path)}</span>
      <small>{path}</small>
    </button>)}
    {!loading && !folders.length && <div className="desktop-muted">还没有打开过的文件夹</div>}
  </div>;
}
