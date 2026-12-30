import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import dshIcon from "../../../assets/desktop-dsh-app.svg";

export function chatBrand(isDsh = false) {
  return isDsh ? { name: "luban Desktop DSH", icon: dshIcon } : { name: "luban 本地构建", icon: "./icon-192.png" };
}

// Monoline glyphs share a 24-unit grid, including the smaller transcript actions.
const paths = {
  web: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18M12 3c-5 3-5 15 0 18 5-3 5-15 0-18Z",
  terminal: "M3 4h18v16H3zM7 9l3 3-3 3m6 0h4",
  code: "m7 7-5 5 5 5m10-10 5 5-5 5m-3-14-4 18",
  file: "M5 3h9l5 5v13H5zM14 3v6h5",
  book: "M3 4h6q3 0 3 3 0-3 3-3h6v15h-6q-3 0-3 2 0-2-3-2H3zM12 7v14",
  branch: "M6 3v12m3 2c5 0 9-4 9-9M6 15a3 3 0 1 1 0 6 3 3 0 1 1 0-6M18 2a3 3 0 1 1 0 6 3 3 0 1 1 0-6",
  assistant: "M10 4q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9ZM19 2v6m-3-3h6",
  expand: "M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5",
  restore: "M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5",
  panel: "M4 3h16q1 0 1 1v16q0 1-1 1H4q-1 0-1-1V4q0-1 1-1M9 3v18",
  details: "M4 3h16q1 0 1 1v16q0 1-1 1H4q-1 0-1-1V4q0-1 1-1M15 3v18",
  new: "M6 19l-3 1 1-4a9 9 0 1 1 2 3M9 12h6m-3-3v6",
  plus: "M5 12h14M12 5v14", close: "M6 6l12 12M18 6 6 18", check: "m4 12 5 5L20 6",
  more: "M5 12h.3m6.5 0h.3m6.5 0h.3", down: "m6 9 6 6 6-6", right: "m9 6 6 6-6 6",
  send: "M12 20V4m-7 7 7-7 7 7", bottom: "M12 4v16m-7-7 7 7 7-7",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6",
  folder: "M3 17V6q0-2 2-2h5l2 2h6q2 0 2 2v2M3 18l2-7q.3-1 2-1h14l-2 9q-.2 1-2 1H5q-2 0-2-2Z",
  addFolder: "M21 13v5q0 2-2 2H5q-2 0-2-2V6q0-2 2-2h5l2 2h2m5-4v8m-4-4h8",
  filter: "M3 7h9m5 0h4M15 4.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5M3 17h4m5 0h9m-11.5-2.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5",
  mode: "M7 9l3-5a2.3 2.3 0 1 1 4 2.3A2.3 2.3 0 0 1 10 4m6 3 4 7a2.5 2.5 0 1 1-2.2 0m-3.8 5H6a2.5 2.5 0 1 1 2-1m-4-5 1-1.8",
  shield: "M20 10V6l-8-3-8 3v6q0 6 8 9l2-1M9 10h6m-6 4h3m3 5 5-5 2 2-5 5-3 1Z",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 6v6l4 2",
  user: "M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21c0-7.5 16-7.5 16 0",
  grid: "M4 4h6v6H4Zm0 10h6v6H4Zm10 0h6v6h-6Zm0-7h6m-3-3v6",
  plugin: "M9 9V6a3 3 0 0 1 6 0v3h3a3 3 0 0 1 0 6h-3v3a3 3 0 0 1-6 0v-3H6a3 3 0 0 1 0-6h1m5 3 3-3",
  list: "M4 5h.1M4 12h.1M4 19h.1M9 5h12M9 12h12M9 19h12",
  copy: "M5 7h10q2 0 2 2v10q0 2-2 2H5q-2 0-2-2V9q0-2 2-2ZM7 4q0-1 2-1h10q2 0 2 2v10q0 2-1 2",
  up: "M8 9l3-6q3-2 3 2l-1 4h6q3 0 2 4l-2 6q-.4 2-3 2H6q-3 0-3-3v-6q0-3 3-3Zm0 0v8",
  share: "M9 11l7-4m0 10-7-4M9 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0m12-6a3 3 0 1 1-6 0 3 3 0 0 1 6 0m0 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  gauge: "M5 18a9 9 0 1 1 14 0M12 14l5-6", download: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  refresh: "M20 10a8 8 0 1 0 0 5M20 4v6h-6", chat: "M7 19l-4 2 1-5a9 9 0 1 1 3 3M8 11h8m-8 4h5",
};
export type Glyph = keyof typeof paths;
export function Icon({ name, size = 16 }: { name: Glyph; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={name === "more" ? 2.8 : name === "send" ? 2.4 : 1.55} strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}
export function IconButton({ icon, label, ...props }: { icon: Glyph; label: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className="ch-icon" title={label} aria-label={label} {...props}><Icon name={icon} /></button>;
}

/** Keep menus in the chat theme and clear of the window edge, even over a scrolling sidebar. */
export function Menu({ label, trigger, children, disabled, className = "", onOpen }:
  { label: string; trigger: React.ReactNode; children: (close: () => void) => React.ReactNode; disabled?: boolean; className?: string; onOpen?: () => void }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const panel = popup.current;
    const anchor = button.current;
    if (!panel || !anchor) return;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const above = rect.top > innerHeight - rect.bottom;
      panel.style.setProperty("--popup-space", `${Math.max(80, (above ? rect.top : innerHeight - rect.bottom) - 16)}px`);
      panel.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - panel.offsetWidth - 8))}px`;
      panel.style.top = above ? "auto" : `${rect.bottom + 4}px`;
      panel.style.bottom = above ? `${innerHeight - rect.top + 4}px` : "auto";
    };
    const outside = (event: Event) => {
      if (!panel.contains(event.target as Node) && !anchor.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setOpen(false); anchor.focus(); }
    };
    place();
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", place);
    };
  }, [open]);
  return <div className={`ch-menu ${className}`}>
    <button ref={button} type="button" className="ch-trigger" aria-label={label} title={label} aria-expanded={open} disabled={disabled}
      onClick={() => { if (!open) onOpen?.(); setOpen(!open); }}>{trigger}</button>
    {open && <div className="ch-popup" ref={popup} role="group" aria-label={label}>{children(() => setOpen(false))}</div>}
  </div>;
}

export function Dialog({ title, close, children }: { title: string; close: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const el = ref.current!; el.showModal(); return () => el.close(); }, []);
  return <dialog ref={ref} className="ch-dialog" aria-label={title} onCancel={close}
    onClick={e => { if (e.target === ref.current) close(); }}>
    <div><header><strong>{title}</strong><IconButton icon="close" label="关闭" onClick={close} /></header>{children}</div>
  </dialog>;
}
