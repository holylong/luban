import React, { useCallback, useRef, useState } from "react";
import { Box, Text, type Key } from "ink";
import { cellIn, isLeftPress, isWheel, type MouseReport, type ScreenRect } from "./mouse-input.js";
import { theme } from "./theme.js";
import { ui } from "./terminal-label.js";

export interface MenuItem {
  label: string;
  /** Unavailable actions stay visible but cannot take focus or be activated. */
  run?: () => void;
}

interface Menu extends ScreenRect {
  items: MenuItem[];
  index: number;
}

// Keep the highlighted item visible even in an unusually short terminal.
const firstRow = (menu: Menu) => Math.max(0, menu.index - (menu.height - 2) + 1);

/** Paint last without taking rows from the transcript or prompt. */
export function ContextMenu({ menu }: { menu: Menu }) {
  const first = firstRow(menu);
  return <Box position="absolute" marginLeft={menu.left} marginTop={menu.top} width={menu.width} height={menu.height}
    flexDirection="column" borderStyle="round" borderColor={theme.accent} backgroundColor={theme.panel} overflow="hidden">
    {menu.items.slice(first, first + menu.height - 2).map(({ label, run }, index) => {
      const selected = first + index === menu.index;
      return <Box key={label} height={1} flexShrink={0} backgroundColor={selected ? theme.selected : theme.panel}>
        <Text color={selected ? theme.accent : run ? theme.primary : theme.dim} bold={selected} wrap="truncate-end">
          {selected ? ui` › ` : "   "}{label}
        </Text>
      </Box>;
    })}
  </Box>;
}

export function useContextMenu() {
  const [menu, setMenu] = useState<Menu | null>(null);
  // A press/release or several arrows can arrive in one read, before React
  // paints. Both input paths must see the new menu/index immediately.
  const current = useRef<Menu | null>(null);
  const show = useCallback((next: Menu | null) => {
    current.current = next;
    setMenu(next);
  }, []);
  const close = useCallback(() => { if (current.current) show(null); }, [show]);
  const open = (at: MouseReport, size: { columns: number; rows: number }, items: MenuItem[]) => {
    const width = Math.min(22, size.columns);
    // Reserve Ink's cursor row. Flip up near the bottom to keep the clicked
    // text visible instead of covering the composer with its own menu.
    const bottom = size.rows - 1;
    const height = Math.min(items.length + 2, bottom);
    const left = Math.max(0, Math.min(at.x - 1, size.columns - width));
    const top = at.y + height <= bottom ? at.y : Math.max(0, at.y - 1 - height);
    const index = items.findIndex(item => item.run);
    if (index < 0 || height < 3 || width < 4) return close();
    show({ top, left, width, height, items, index });
  };
  const activate = useCallback((item: MenuItem | undefined) => {
    if (!item?.run) return;
    close();
    item.run();
  }, [close]);
  const handleMouse = useCallback((report: MouseReport): boolean => {
    const active = current.current;
    if (!active) return false;
    if (isWheel(report)) { close(); return false; } // still scroll on the first notch
    if (isLeftPress(report)) {
      const cell = cellIn(active, report);
      if (!cell) close();
      else if (cell.column > 0 && cell.column < active.width - 1 && cell.row > 0 && cell.row < active.height - 1) {
        activate(active.items[firstRow(active) + cell.row - 1]);
      }
    }
    return true; // Never click through to a link, selection or caret underneath.
  }, [activate, close]);
  const handleKey = (key: Key): boolean => {
    const active = current.current;
    if (!active) return false;
    if (key.escape) close();
    else if (key.return) activate(active.items[active.index]);
    else if (key.upArrow || key.downArrow) {
      const { items } = active;
      let index = active.index;
      do { index = (index + (key.upArrow ? -1 : 1) + items.length) % items.length; } while (!items[index]!.run);
      show({ ...active, index });
    }
    return true;
  };
  return { menu, open, close, handleMouse, handleKey };
}
