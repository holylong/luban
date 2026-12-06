import type { EditorDocument } from "./desktop-bridge";

export const closeTabEntries = [
  { action: "close", label: "关闭此文件" },
  { action: "left", label: "关闭左侧文件" },
  { action: "right", label: "关闭右侧文件" },
  { action: "others", label: "关闭其他文件" },
  { action: "all", label: "关闭所有文件" },
  { action: "saved", label: "关闭已保存的文件" },
] as const;

export type CloseTabAction = typeof closeTabEntries[number]["action"];

export function tabsToClose(documents: EditorDocument[], path: string, action: CloseTabAction): EditorDocument[] {
  const index = documents.findIndex(item => item.path === path);
  if (index < 0) return [];
  switch (action) {
    case "close": return documents.slice(index, index + 1);
    case "left": return documents.slice(0, index);
    case "right": return documents.slice(index + 1);
    case "others": return documents.filter(item => item.path !== path);
    case "all": return documents;
    case "saved": return documents.filter(item => item.saved === item.content);
  }
}

export function tabAfterClose(documents: EditorDocument[], active: string, anchor: string, closing: ReadonlySet<string>): string {
  if (!closing.has(active)) return active;
  if (!closing.has(anchor)) return anchor;
  const index = documents.findIndex(item => item.path === active);
  const survives = (item: EditorDocument): boolean => !closing.has(item.path);
  return (documents.slice(index + 1).find(survives) ?? documents.slice(0, index).reverse().find(survives))?.path ?? "";
}

export function confirmTabClose(items: EditorDocument[], confirm: (message: string) => boolean): boolean {
  const drafts = items.filter(item => item.content !== item.saved);
  return !drafts.length || confirm(`放弃以下文件的未保存更改并关闭？\n\n${drafts.map(item => item.path).join("\n")}`);
}
