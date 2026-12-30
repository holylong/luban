import React, { useEffect, useRef, useState } from "react";
import "./desktop-bridge";
import "@xterm/xterm/css/xterm.css";
import type { ITheme } from "@xterm/xterm";
import { cdCommand } from "./desktop-file-actions";
import { terminalCwd, terminalTitle, type TerminalTitle } from "./terminal-title";
import { ReferenceSources, terminalReference } from "./desktop-references";

export interface TerminalCell { width: number; height: number }

export const MIN_TERMINAL_COLS = 20;
export const MIN_TERMINAL_ROWS = 5;
export const MAX_TERMINAL_COLS = 400;
export const MAX_TERMINAL_ROWS = 200;
export const FONT_SIZES = [10, 11.5, 12.5, 14, 16, 18];
export const DEFAULT_FONT_SIZE = 14;
export const TERMINAL_FONT_KEY = "luban.terminal.fontSize";
/** Fallback cell size before xterm has painted once. */
export const DEFAULT_CELL: TerminalCell = { width: 7.6, height: 17 };

/** xterm parses colours itself. Resolve to plain colours, never CSS var()/color-mix(). */
function tint(from: string, to: string, weight: number): string {
  const hex = /^#[\da-f]{6}$/iu;
  if (!hex.test(from) || !hex.test(to)) return from;
  return "#" + [1, 3, 5].map(i => {
    const channel = (color: string) => parseInt(color.slice(i, i + 2), 16);
    return Math.round(channel(from) * (1 - weight) + channel(to) * weight).toString(16).padStart(2, "0");
  }).join("");
}

/** Use the CLI canvas, not the raised toolbar. RGB output stays untouched;
 * the sixteen indexed colours used by shell prompts follow the same theme. */
export function terminalPalette(read: (name: string) => string): ITheme {
  const take = (name: string, fallback: string) => read(name).trim() || fallback;
  const background = take("--bg", "#0b0f14");
  const foreground = take("--fg", "#d7e2f0");
  const primary = take("--primary", foreground);
  const cursor = take("--blue", "#72d6ff");
  const muted = take("--muted", "#91a0b5");
  const red = take("--red", "#ff7b8a");
  const green = take("--green", "#7ee787");
  const yellow = take("--yellow", "#f2cc60");
  const magenta = take("--purple", "#c4a7ff");
  const blue = tint(cursor, "#4968e9", 0.38);
  const cyan = tint(cursor, green, 0.32);
  const bright = (color: string) => tint(color, primary, 0.26);
  return {
    background, foreground, cursor, cursorAccent: background,
    selectionBackground: /^#[\da-f]{6}$/iu.test(cursor) ? `${cursor}55` : take("--selected", "#72d6ff55"),
    black: background, red, green, yellow, blue, magenta, cyan, white: foreground,
    brightBlack: muted, brightRed: bright(red), brightGreen: bright(green), brightYellow: bright(yellow),
    brightBlue: bright(blue), brightMagenta: bright(magenta), brightCyan: bright(cyan), brightWhite: primary,
    scrollbarSliderBackground: tint(background, muted, 0.56), scrollbarSliderHoverBackground: muted,
    scrollbarSliderActiveBackground: foreground,
  };
}

/**
 * How many character cells fit in the panel.
 *
 * The pty and xterm must agree on this: a terminal created once at a guessed
 * size only paints those rows, leaving the rest of the panel black and cutting
 * off long output. Bounds keep a nonsense measurement from asking the shell for
 * a 1×1 pty.
 */
export function terminalGrid(width: number, height: number, cell: TerminalCell): { cols: number; rows: number } {
  const cellWidth = Number.isFinite(cell.width) && cell.width >= 1 ? cell.width : DEFAULT_CELL.width;
  const cellHeight = Number.isFinite(cell.height) && cell.height >= 1 ? cell.height : DEFAULT_CELL.height;
  const usable = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);
  const cols = Math.floor(usable(width) / cellWidth);
  const rows = Math.floor(usable(height) / cellHeight);
  return {
    cols: Math.min(MAX_TERMINAL_COLS, Math.max(MIN_TERMINAL_COLS, cols)),
    rows: Math.min(MAX_TERMINAL_ROWS, Math.max(MIN_TERMINAL_ROWS, rows)),
  };
}

/**
 * The terminal may never be wider than the panel that owns it.
 *
 * xterm paints exactly cols×rows cells, so a grid measured while the panel was
 * hidden (or before the column was resized) is wider than the space available.
 * Left alone it grows the panel instead of reflowing, and a wide terminal then
 * paints over the conversation column on the right.
 */
export function terminalWidth(holder: number, owner?: number): number {
  const usable = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
  if (!usable(holder)) return 0;
  return usable(owner) ? Math.min(holder, owner) : holder;
}

/** Step through FONT_SIZES without running off either end. */
export function stepFontSize(current: number, direction: 1 | -1): number {
  const sizes = FONT_SIZES;
  if (direction > 0) return sizes.find(size => size > current) ?? sizes[sizes.length - 1]!;
  return [...sizes].reverse().find(size => size < current) ?? sizes[0]!;
}

export function readFontSize(storage: Pick<Storage, "getItem"> | undefined = typeof window === "undefined" ? undefined : window.localStorage): number {
  try {
    const stored = Number(storage?.getItem(TERMINAL_FONT_KEY));
    if (FONT_SIZES.includes(stored)) return stored;
  } catch { /* blocked storage keeps the default */ }
  return DEFAULT_FONT_SIZE;
}

export function saveFontSize(size: number, storage: Pick<Storage, "setItem"> | undefined = typeof window === "undefined" ? undefined : window.localStorage): void {
  try { storage?.setItem(TERMINAL_FONT_KEY, String(size)); }
  catch { /* A blocked storage must not break the terminal. */ }
}

/** xterm paints `.xterm-screen` at exactly cols×rows cells, so this is the real cell size. */
function measureCell(element: HTMLElement, term: import("@xterm/xterm").Terminal): TerminalCell {
  const rect = element.querySelector<HTMLElement>(".xterm-screen")?.getBoundingClientRect();
  if (rect && rect.width > 0 && rect.height > 0 && term.cols > 0 && term.rows > 0) {
    return { width: rect.width / term.cols, height: rect.height / term.rows };
  }
  return DEFAULT_CELL;
}

/**
 * A real pty terminal: the desktop bridge owns the shell, xterm.js renders the
 * bytes, so prompts, colours, `cd` and full-screen programs behave normally.
 * The grid follows the panel: dragging the console or resizing the window
 * re-fits xterm and tells the pty its new size.
 */
export function DesktopTerminal({ cdTo, active = true, maximized, onTitle }: {
  cdTo?: { dir: string; seq: number };
  active?: boolean;
  maximized?: boolean;
  onTitle?(title: TerminalTitle): void;
} = {}): React.ReactElement {
  const activeRef = useRef(active);
  activeRef.current = active;
  // Updating a tab's label must not recreate its shell.
  const titleRef = useRef(onTitle);
  titleRef.current = onTitle;
  const holder = useRef<HTMLDivElement>(null);
  const terminal = useRef<import("@xterm/xterm").Terminal | undefined>(undefined);
  const cell = useRef<TerminalCell>({ ...DEFAULT_CELL });
  const liveId = useRef<string | undefined>(undefined);
  // A `cd` requested before the shell existed is typed as soon as it does.
  const pendingCd = useRef<string | undefined>(undefined);
  const [status, setStatus] = useState("正在启动终端…");
  const [generation, setGeneration] = useState(0);
  const [fontSize, setFontSize] = useState(() => readFontSize());
  const [size, setSize] = useState<{ cols: number; rows: number }>();
  const bridge = typeof window === "undefined" ? undefined : window.lubanDesktop;
  const sources = React.useContext(ReferenceSources);
  const [selected, setSelected] = useState(false);
  React.useImperativeHandle(active ? sources?.terminal : null,
    () => () => terminalReference(terminal.current?.getSelection() ?? ""), []);

  const fit = (): void => {
    const element = holder.current;
    const term = terminal.current;
    if (!element || !term || element.clientWidth < 60 || element.clientHeight < 60) return;
    const style = getComputedStyle(element);
    const padX = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
    const padY = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
    // Measure every time: the ratio stays valid after a font change and needs no
    // private xterm APIs, and it self-corrects an early paint-less measurement.
    cell.current = measureCell(element, term);
    const width = terminalWidth(element.clientWidth, element.closest<HTMLElement>(".desktop-console")?.clientWidth);
    const grid = terminalGrid(width - padX, element.clientHeight - padY, cell.current);
    if (grid.cols !== term.cols || grid.rows !== term.rows) term.resize(grid.cols, grid.rows);
  };

  useEffect(() => {
    const element = holder.current;
    if (!bridge || !element) return;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    let dataListener: { dispose: () => void } | undefined;
    let resizedListener: { dispose: () => void } | undefined;
    let titleListener: { dispose: () => void } | undefined;
    let cwdListener: { dispose: () => void } | undefined;
    let selectionListener: { dispose: () => void } | undefined;
    let observer: ResizeObserver | undefined;
    let themeObserver: MutationObserver | undefined;
    let frame = 0;
    let term: import("@xterm/xterm").Terminal | undefined;
    const fail = (cause: unknown): void => {
      if (!disposed) setStatus(`终端启动失败：${cause instanceof Error ? cause.message : String(cause)}`);
    };
    void import("@xterm/xterm").then(({ Terminal }) => {
      if (disposed) return;
      const palette = (): ITheme => {
        const style = getComputedStyle(element);
        return terminalPalette(name => style.getPropertyValue(name));
      };
      const owner = element.closest<HTMLElement>(".desktop-console");
      const born = terminalWidth(element.clientWidth || 800, owner?.clientWidth);
      const initial = terminalGrid(
        born > 60 ? born - 20 : 800,
        element.clientHeight > 60 ? element.clientHeight - 12 : 420,
        cell.current,
      );
      term = new Terminal({
        cols: initial.cols, rows: initial.rows, cursorBlink: true, scrollback: 5000, fontSize,
        fontFamily: '"Cascadia Mono", SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", "Noto Sans Mono CJK SC", monospace',
        lineHeight: 1.12, theme: palette(),
      });
      terminal.current = term;
      term.open(element);
      // paintDesktopTheme marks the root after installing all variables, including
      // the initial asynchronous load. Recolour existing buffers, never respawn.
      themeObserver = new MutationObserver(() => {
        if (term && !disposed) term.options.theme = palette();
      });
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      titleListener = term.onTitleChange(value => titleRef.current?.(terminalTitle(value)));
      setSelected(false);
      selectionListener = term.onSelectionChange(() => setSelected(Boolean(term?.hasSelection())));
      cwdListener = term.parser.registerOscHandler(7, uri => {
        const cwd = terminalCwd(uri);
        if (cwd) titleRef.current?.({ cwd });
        return !!cwd;
      });
      fit();
      setSize({ cols: term.cols, rows: term.rows });
      resizedListener = term.onResize(({ cols, rows }) => {
        setSize({ cols, rows });
        const id = liveId.current;
        if (id) void bridge.resizeTerminal?.({ id, cols, rows }).catch(() => undefined);
      });
      // The panel changes when the console is dragged, the window resizes or a
      // column splitter moves; without this the terminal keeps its birth size.
      observer = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => { if (!disposed) fit(); });
      });
      observer.observe(element);
      const resumeOutput = (id: string): void => {
        if (disposed) return;
        void bridge.resumeTerminalOutput?.(id).catch(cause => {
          if (!disposed) setStatus(`终端输出恢复失败：${cause instanceof Error ? cause.message : String(cause)}`);
        });
      };
      unsubscribe = bridge.onCommandEvent(event => {
        if (event.id !== liveId.current) return;
        if (event.kind === "exit") {
          term?.write(`\r\n[进程结束：${event.text}]\r\n`, () => { if (!disposed) titleRef.current?.({}); });
        }
        // xterm queues writes asynchronously. Only release the next batch once
        // this one has actually been parsed, even when the tab is hidden.
        else term?.write(event.text, event.paused ? () => resumeOutput(event.id) : undefined);
      });
      return bridge.startTerminal({ cols: term.cols, rows: term.rows, flowControl: !!bridge.resumeTerminalOutput }).then(started => {
        if (disposed) { void bridge.stopTerminal(started.id).catch(() => undefined); return; }
        liveId.current = started.id;
        resumeOutput(started.id);
        setStatus(started.pty
          ? `${started.shell} · PTY`
          : `${started.shell} · 无 PTY，颜色与全屏程序受限`);
        dataListener = term?.onData(data => { void bridge.writeTerminal({ id: started.id, data }).catch(() => undefined); });
        // The first fit may have happened after the shell started.
        if (term && (started.cols !== term.cols || started.rows !== term.rows)) {
          void bridge.resizeTerminal?.({ id: started.id, cols: term.cols, rows: term.rows }).catch(() => undefined);
        }
        if (activeRef.current) term?.focus();
        // 「在终端中打开」 clicked while the shell was still starting.
        const queued = pendingCd.current;
        if (queued !== undefined) {
          pendingCd.current = undefined;
          void bridge.writeTerminal({ id: started.id, data: cdCommand(queued) }).catch(() => undefined);
        }
      }).catch(fail);
    }).catch(fail);
    return () => {
      disposed = true;
      observer?.disconnect();
      themeObserver?.disconnect();
      cancelAnimationFrame(frame);
      unsubscribe?.();
      titleListener?.dispose();
      selectionListener?.dispose();
      cwdListener?.dispose();
      resizedListener?.dispose();
      dataListener?.dispose();
      const id = liveId.current;
      liveId.current = undefined;
      if (id) void bridge.stopTerminal(id).catch(() => undefined);
      term?.dispose();
      terminal.current = undefined;
      element.replaceChildren();
    };
    // `fontSize` is read when the terminal is created; later changes apply below.
  }, [bridge, generation]);

  useEffect(() => {
    if (active) terminal.current?.focus();
  }, [active, maximized]);

  // 「在终端中打开」 on an already-running shell: type the cd into the pty. A
  // request that arrives before the shell exists is queued by the start effect.
  useEffect(() => {
    if (!cdTo) return;
    const id = liveId.current;
    if (!id) { pendingCd.current = cdTo.dir; return; }
    void bridge?.writeTerminal?.({ id, data: cdCommand(cdTo.dir) }).catch(() => undefined);
  }, [cdTo, bridge]);

  useEffect(() => {
    const term = terminal.current;
    const element = holder.current;
    if (!term || !element) return;
    term.options.fontSize = fontSize;
    saveFontSize(fontSize);
    // New font metrics mean new cell sizes: re-fit once the render settles.
    const frame = requestAnimationFrame(() => { fit(); });
    return () => cancelAnimationFrame(frame);
  }, [fontSize]);

  return <div className="desktop-terminal-panel">
    <div className="desktop-terminal-bar">
      <span className={`dot ${bridge ? "working" : ""}`} />
      <span className="desktop-terminal-status">{bridge ? status : "终端需要 luban 桌面版连接"}</span>
      {size && <span className="desktop-terminal-size">{size.cols}×{size.rows}</span>}
      <span className="spacer" />
      {sources && selected && <button className="desktop-quote" onClick={() => {
        const selection = sources.terminal.current?.();
        if (selection) sources.insert.current?.(selection);
      }}>引用选区</button>}
      <button aria-label="缩小终端字号" onClick={() => setFontSize(current => stepFontSize(current, -1))}
        disabled={!bridge || fontSize <= FONT_SIZES[0]!}>A−</button>
      <button aria-label="放大终端字号" onClick={() => setFontSize(current => stepFontSize(current, 1))}
        disabled={!bridge || fontSize >= FONT_SIZES[FONT_SIZES.length - 1]!}>A+</button>
      <button onClick={() => { titleRef.current?.({ cwd: "" }); setGeneration(value => value + 1); }} disabled={!bridge}>重启终端</button>
    </div>
    <div className="desktop-terminal" ref={holder} />
  </div>;
}
