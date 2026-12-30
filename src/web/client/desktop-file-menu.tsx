import React, { useEffect, useRef } from "react";
import type { DesktopBridge } from "./desktop-bridge";

export type FileMenuAction =
  | "open"
  | "reveal"
  | "reference"
  | "terminal"
  | "new-file"
  | "new-folder"
  | "cut"
  | "copy"
  | "paste"
  | "duplicate"
  | "copy-path"
  | "copy-relative"
  | "copy-name"
  | "rename"
  | "trash"
  | "refresh";

export interface FileMenuTarget {
  /** Workspace-relative path. */
  path: string;
  type: "file" | "dir";
}

export interface FileMenuEntry {
  action: FileMenuAction;
  label: string;
  /** Needs the desktop bridge; a browser preview cannot touch the disk. */
  needsDesktop?: boolean;
  /** Draw a divider above this entry: the menu groups by task, like VS Code. */
  gap?: boolean;
  /** Shown but refused, e.g. 粘贴 with an empty clipboard. */
  disabled?: boolean;
}

export interface FileMenuOptions {
  /** The tree holds a cut or copy the destination folder can receive. */
  canPaste?: boolean;
}

/**
 * What a right-click offers, grouped the way VS Code and IDEA arrange it: open
 * the entry, then the edit group (create, copy, cut, paste, duplicate), then the
 * clipboard-as-text group (path, relative path, name), then rename and delete.
 * The root listing (no target) can only create, paste and refresh.
 */
export function fileMenuEntries(target: FileMenuTarget | undefined, options: FileMenuOptions = {}): FileMenuEntry[] {
  if (!target) {
    const entries: FileMenuEntry[] = [
      { action: "new-file", label: "新建文件", needsDesktop: true },
      { action: "new-folder", label: "新建文件夹", needsDesktop: true },
      { action: "paste", label: "粘贴", needsDesktop: true, gap: true, disabled: !options.canPaste },
      { action: "refresh", label: "刷新", gap: true },
    ];
    return entries;
  }
  const dir = target.type === "dir";
  const entries: FileMenuEntry[] = [
    { action: "open", label: dir ? "展开 / 收起" : "打开" },
    { action: "reference", label: "引用到对话" },
    { action: "reveal", label: "在文件管理器中显示", needsDesktop: true },
    { action: "terminal", label: dir ? "在终端中打开" : "在终端中打开所在文件夹", needsDesktop: true },
  ];
  if (dir) {
    entries.push({ action: "new-file", label: "新建文件", needsDesktop: true, gap: true });
    entries.push({ action: "new-folder", label: "新建文件夹", needsDesktop: true });
  }
  entries.push({ action: "cut", label: "剪切", needsDesktop: true, gap: !dir });
  entries.push({ action: "copy", label: "复制", needsDesktop: true });
  entries.push({ action: "paste", label: dir ? "粘贴到此文件夹" : "粘贴到所在文件夹", needsDesktop: true, disabled: !options.canPaste });
  entries.push({ action: "duplicate", label: "复制副本", needsDesktop: true });
  entries.push({ action: "copy-path", label: "复制路径", needsDesktop: true, gap: true });
  entries.push({ action: "copy-relative", label: "复制相对路径", needsDesktop: true });
  entries.push({ action: "copy-name", label: "复制文件名", needsDesktop: true });
  entries.push({ action: "rename", label: "重命名", needsDesktop: true, gap: true });
  entries.push({ action: "trash", label: "移到废纸篓", needsDesktop: true });
  return entries;
}

/** Parent folder of a workspace path ("" is the workspace root). */
export function parentPath(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut <= 0 ? "" : path.slice(0, cut);
}

export function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

/** Names the workspace service would reject anyway; refuse them here so the row
 *  can show a sentence instead of an IPC error. */
export function nameProblem(name: string): string | undefined {
  const value = name.trim();
  if (!value) return "名字不能为空";
  if (value === "." || value === "..") return "这个名字不可用";
  if (/[/\\]/.test(value)) return "名字里不能包含斜杠";
  if (value.includes("\0")) return "名字里不能包含控制字符";
  if ([".git", "node_modules", "dist"].includes(value)) return `${value} 由 luban 保留，不能作为名字`;
  return undefined;
}

/** Keep the menu inside the window: a right-click near the bottom edge would
 *  otherwise open it off-screen. */
export function menuPosition(x: number, y: number, count: number, viewport?: { width: number; height: number }): { left: number; top: number } {
  const width = viewport?.width || 1024;
  const height = viewport?.height || 800;
  return {
    left: Math.max(4, Math.min(x, width - 190)),
    top: Math.max(4, Math.min(y, height - 20 - count * 28)),
  };
}

export function FileMenu({ x, y, target, bridge, canPaste, onAction, onClose }: {
  x: number;
  y: number;
  target?: FileMenuTarget;
  bridge?: DesktopBridge;
  canPaste?: boolean;
  onAction(action: FileMenuAction, target?: FileMenuTarget): void;
  onClose(): void;
}): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (event: MouseEvent): void => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    const key = (event: KeyboardEvent): void => { if (event.key === "Escape") onClose(); };
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("mousedown", away); window.removeEventListener("keydown", key); };
  }, [onClose]);
  const entries = fileMenuEntries(target, { canPaste });
  // Dividers take about half a row, so the placement math keeps the menu on screen.
  const rows = entries.length + entries.filter(entry => entry.gap).length * 0.5;
  const spot = menuPosition(x, y, rows, typeof window === "undefined" ? undefined : { width: window.innerWidth, height: window.innerHeight });
  return <div
    className="desktop-menu"
    role="menu"
    ref={ref}
    style={{ left: spot.left, top: spot.top }}
    onContextMenu={event => event.preventDefault()}
  >
    {entries.map(entry => <React.Fragment key={entry.action}>
      {entry.gap && <div className="desktop-menu-gap" role="separator" />}
      <button
        role="menuitem"
        className={entry.action === "trash" ? "danger" : undefined}
        disabled={entry.disabled || (Boolean(entry.needsDesktop) && !bridge)}
        title={entry.needsDesktop && !bridge ? "浏览器里不能改本机文件，请用 luban 桌面版" : undefined}
        onClick={() => { onAction(entry.action, target); onClose(); }}
      >{entry.label}</button>
    </React.Fragment>)}
  </div>;
}
