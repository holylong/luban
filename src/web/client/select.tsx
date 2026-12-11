import React, { useEffect, useRef, useState } from "react";

/**
 * The workbench cannot use a bare `<select>` for its pickers: the popup list is
 * drawn by the browser/Electron (GTK on Linux), so it ignores the page palette
 * and shows white with light text on a dark theme. This dropdown draws its own
 * list from the theme variables instead, which also keeps 模型 / 工作区 / 主题 in
 * one visual language on the desktop and in the browser workbench.
 */
export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/** Label the trigger shows: the chosen option, or the prompt when nothing matches. */
export function selectedLabel(options: SelectOption[], value: string, placeholder = ""): string {
  return options.find(option => option.value === value)?.label ?? placeholder;
}

export interface DropdownPlacement {
  left: number;
  top: number;
  maxHeight: number;
  /**
   * Set when the panel opens upward. It is a CSS `bottom` offset pinning the
   * panel's lower edge just above the trigger: a filtered list can be one row
   * tall, and a top-anchored panel left a fist-sized gap under the trigger.
   */
  bottom?: number;
}

/**
 * Where the open list goes. It is capped at 320px and scrolls, so placement may
 * not assume `rows * 28` fits: a long model list used to clamp against
 * `height - rows * 28`, turn negative and shove the panel to the very top of the
 * window. Place it under the trigger, flip above when there is no room below,
 * and always keep the whole panel inside the viewport.
 */
export function dropdownPlacement(anchor: { left: number; top: number; bottom: number }, rows: number,
  viewport: { width: number; height: number }): DropdownPlacement {
  const width = 240;
  const wanted = Math.min(320, Math.max(48, rows * 30 + 12));
  const below = viewport.height - anchor.bottom - 8;
  const above = anchor.top - 8;
  // A panel that cannot show a few rows below is better flipped upward, which is
  // what a composer pinned to the bottom of the window always wants.
  const flip = below < Math.min(wanted, 160) && above > below;
  const maxHeight = Math.max(96, Math.floor(Math.min(wanted, flip ? above : below)));
  const top = flip
    ? Math.max(8, anchor.top - maxHeight - 4)
    : Math.min(anchor.bottom + 4, viewport.height - maxHeight - 8);
  const left = Math.max(8, Math.min(anchor.left, viewport.width - width - 8));
  const bottom = flip
    ? Math.max(8, Math.min(viewport.height - anchor.top + 4, viewport.height - maxHeight - 8))
    : undefined;
  return { left, top, maxHeight, bottom };
}

/** Rows the open list draws, in order. */
export function selectRows(options: SelectOption[]): SelectOption[] {
  return options;
}

/**
 * Rows matching what the operator typed. Every whitespace-separated term has to
 * appear in the label or the id, so "gpt openai" finds a model whose name and
 * provider live in two different fields. A configured list can reach sixty
 * entries, and scrolling for one of them is the slow part of switching models.
 */
export function filterOptions(options: SelectOption[], query: string): SelectOption[] {
  const terms = query.toLowerCase().split(/\s+/u).filter(term => term.length > 0);
  if (terms.length === 0) return options;
  return options.filter(option => {
    const haystack = `${option.label} ${option.value}`.toLowerCase();
    return terms.every(term => haystack.includes(term));
  });
}

/** Next highlighted row for ArrowUp/ArrowDown, wrapping at both ends. */
export function stepIndex(count: number, current: number, delta: number): number {
  if (count <= 0) return -1;
  if (current < 0) return delta > 0 ? 0 : count - 1;
  return (current + delta + count) % count;
}

export interface SelectMenuProps {
  options: SelectOption[];
  value: string;
  label?: string;
  left?: number;
  top?: number;
  /** CSS `bottom`; used instead of `top` when the panel opens upward. */
  bottom?: number;
  maxHeight?: number;
  onPick(value: string): void;
  /** Present when the list is searchable: the filter input sits above the rows. */
  query?: string;
  onQuery?(query: string): void;
  onSearchKeyDown?(event: React.KeyboardEvent<HTMLInputElement>): void;
  /** Keyboard cursor, as an index into `options`. */
  active?: number;
  onActive?(index: number): void;
  searchPlaceholder?: string;
  /** Shown instead of rows when nothing matches the query. */
  emptyLabel?: string;
  searchRef?: React.Ref<HTMLInputElement>;
}

export function SelectMenu({ options, value, label, left, top, bottom, maxHeight, onPick,
  query, onQuery, onSearchKeyDown, active, onActive, searchPlaceholder, emptyLabel, searchRef }: SelectMenuProps): React.ReactElement {
  const list = useRef<HTMLDivElement>(null);
  // The panel scrolls as a whole, so the arrow cursor can move past the visible
  // rows while typing. Keep it in view.
  useEffect(() => {
    if (active == null || active < 0) return;
    list.current?.querySelector<HTMLElement>(".active")?.scrollIntoView?.({ block: "nearest" });
  }, [active, query]);

  const rows = selectRows(options).map((option, index) => <button
    key={option.value}
    type="button"
    role="option"
    aria-selected={option.value === value}
    disabled={option.disabled}
    className={`${option.value === value ? "chosen" : ""}${active === index ? " active" : ""}`.trim()}
    onMouseEnter={() => onActive?.(index)}
    onClick={() => onPick(option.value)}
  >{option.label}</button>);
  const style = left == null ? undefined : bottom == null ? { left, top, maxHeight } : { left, bottom, maxHeight };

  if (onQuery) {
    return <div className="ui-select-panel" style={style}>
      <input
        ref={searchRef}
        className="ui-select-search"
        type="text"
        role="combobox"
        aria-label={label ? `${label}搜索` : "搜索"}
        aria-expanded="true"
        aria-autocomplete="list"
        placeholder={searchPlaceholder ?? "搜索…"}
        value={query ?? ""}
        onChange={event => onQuery(event.target.value)}
        onKeyDown={onSearchKeyDown}
      />
      <div className="ui-select-menu" role="listbox" aria-label={label} ref={list}>
        {rows}
        {rows.length === 0 && <div className="ui-select-empty">{emptyLabel ?? "没有匹配项"}</div>}
      </div>
    </div>;
  }

  return <div className="ui-select-menu" role="listbox" aria-label={label} style={style} ref={list}>
    {rows}
  </div>;
}

export function Select({ value, options, onChange, label, title, disabled, placeholder, className, id, searchable }: {
  value: string;
  options: SelectOption[];
  onChange(value: string): void;
  /** aria-label of the trigger; the list carries the same name. */
  label: string;
  title?: string;
  disabled?: boolean;
  /** Shown when no option matches `value` (nothing configured yet). */
  placeholder?: string;
  className?: string;
  id?: string;
  /**
   * Adds a filter input to the open list. Long lists are the reason: with sixty
   * models, finding one by scrolling is the slow path.
   */
  searchable?: boolean;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [spot, setSpot] = useState<DropdownPlacement>();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const trigger = useRef<HTMLButtonElement>(null);
  const holder = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const text = selectedLabel(options, value, placeholder);
  const visible = searchable ? filterOptions(options, query) : options;

  useEffect(() => {
    if (!open) return undefined;
    const away = (event: MouseEvent): void => {
      if (!holder.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent): void => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("mousedown", away); window.removeEventListener("keydown", key); };
  }, [open]);

  // The question the list was opened to answer is "where is model X", so typing
  // must land in the filter without a second click.
  useEffect(() => {
    if (open && searchable) searchRef.current?.focus();
  }, [open, searchable]);

  const close = (): void => {
    setOpen(false);
    setQuery("");
    setActive(-1);
  };

  const pick = (next: string): void => {
    close();
    if (next !== value) onChange(next);
  };

  const toggle = (): void => {
    if (open) { close(); return; }
    const rect = trigger.current?.getBoundingClientRect();
    // The composer clips its children, so the list is positioned against the
    // window (position: fixed) right under the trigger, like the file menu.
    if (rect) {
      // A searchable panel spends one row on its input, so leave room for it.
      setSpot(dropdownPlacement({ left: rect.left, top: rect.top, bottom: rect.bottom }, options.length + (searchable ? 1 : 0),
        { width: window.innerWidth, height: window.innerHeight }));
    }
    setQuery("");
    setActive(searchable ? Math.max(0, options.findIndex(option => option.value === value)) : -1);
    setOpen(true);
  };

  const search = (next: string): void => {
    setQuery(next);
    setActive(0);
  };

  const searchKey = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive(stepIndex(visible.length, active, event.key === "ArrowDown" ? 1 : -1));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const chosen = visible[active];
      if (chosen && !chosen.disabled) pick(chosen.value);
    }
  };

  return <div className={`ui-select${open ? " open" : ""}${className ? ` ${className}` : ""}`} ref={holder}>
    <button
      type="button"
      id={id}
      ref={trigger}
      className="ui-select-trigger"
      aria-label={label}
      aria-haspopup="listbox"
      aria-expanded={open}
      title={title}
      disabled={disabled}
      onClick={toggle}
      onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") { event.preventDefault(); if (!open) toggle(); }
      }}
    >
      <span className="ui-select-value">{text}</span>
      <span className="ui-select-caret" aria-hidden="true">▾</span>
    </button>
    {open && <SelectMenu options={visible} value={value} label={label} left={spot?.left} top={spot?.top}
      bottom={spot?.bottom} maxHeight={spot?.maxHeight}
      onPick={pick} active={active} onActive={setActive}
      {...searchable ? {
        query, onQuery: search, onSearchKeyDown: searchKey, searchRef, emptyLabel: "没有匹配的选项",
      } : {}} />}
  </div>;
}
