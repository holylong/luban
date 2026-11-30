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

export interface DropdownPlacement { left: number; top: number; maxHeight: number }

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
  return { left, top, maxHeight };
}

/** Rows the open list draws, in order. */
export function selectRows(options: SelectOption[]): SelectOption[] {
  return options;
}

export function SelectMenu({ options, value, label, left, top, maxHeight, onPick }: {
  options: SelectOption[];
  value: string;
  label?: string;
  left?: number;
  top?: number;
  maxHeight?: number;
  onPick(value: string): void;
}): React.ReactElement {
  return <div className="ui-select-menu" role="listbox" aria-label={label}
    style={left == null || top == null ? undefined : { left, top, maxHeight }}>
    {selectRows(options).map(option => <button
      key={option.value}
      type="button"
      role="option"
      aria-selected={option.value === value}
      disabled={option.disabled}
      className={option.value === value ? "active" : ""}
      onClick={() => onPick(option.value)}
    >{option.label}</button>)}
  </div>;
}

export function Select({ value, options, onChange, label, title, disabled, placeholder, className, id }: {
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
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [spot, setSpot] = useState<DropdownPlacement>();
  const trigger = useRef<HTMLButtonElement>(null);
  const holder = useRef<HTMLDivElement>(null);
  const text = selectedLabel(options, value, placeholder);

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

  const toggle = (): void => {
    if (open) { setOpen(false); return; }
    const rect = trigger.current?.getBoundingClientRect();
    // The composer clips its children, so the list is positioned against the
    // window (position: fixed) right under the trigger, like the file menu.
    if (rect) {
      setSpot(dropdownPlacement({ left: rect.left, top: rect.top, bottom: rect.bottom }, options.length,
        { width: window.innerWidth, height: window.innerHeight }));
    }
    setOpen(true);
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
    {open && <SelectMenu options={options} value={value} label={label} left={spot?.left} top={spot?.top} maxHeight={spot?.maxHeight}
      onPick={next => { setOpen(false); if (next !== value) onChange(next); }} />}
  </div>;
}
