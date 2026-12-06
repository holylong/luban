import React, { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

export interface TabMenuEntry {
  label: string;
  disabled?: boolean;
  gap?: boolean;
  run(): void;
}

export function TabMenu({ x, y, entries, onClose }: {
  x: number; y: number; entries: TabMenuEntry[]; onClose(restoreFocus?: boolean): void;
}): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const buttons = (): HTMLButtonElement[] => Array.from(ref.current?.querySelectorAll("button:not(:disabled)") ?? []);
  useLayoutEffect(() => {
    const menu = ref.current!;
    menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4))}px`;
    buttons()[0]?.focus();
    const away = (event: PointerEvent): void => { if (!menu.contains(event.target as Node)) onClose(); };
    const dismiss = (): void => onClose();
    window.addEventListener("pointerdown", away);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [x, y, onClose]);
  return createPortal(<div ref={ref} className="desktop-menu desktop-tab-menu" role="menu" aria-label="编辑器文件操作"
    onContextMenu={event => event.preventDefault()}
    onKeyDown={event => {
      if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault();
        event.stopPropagation(); onClose(true); return;
      }
      const items = buttons();
      if (!items.length) return;
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "ArrowDown" ? (index + 1) % items.length
        : event.key === "ArrowUp" ? (index - 1 + items.length) % items.length
          : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : -1;
      if (next >= 0) { event.preventDefault(); items[next]?.focus(); }
    }}>
    {entries.map(entry => <React.Fragment key={entry.label}>
      {entry.gap && <div className="desktop-menu-gap" role="separator" />}
      <button role="menuitem" disabled={entry.disabled} onClick={() => { onClose(true); entry.run(); }}>{entry.label}</button>
    </React.Fragment>)}
  </div>, document.body);
}
