import React, { useMemo, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import { displayWidth, fitCells, layoutInput, normalizeInsert, offsetAtCell, offsetAtColumn, stepCursor } from "./input-layout.js";
import { ui } from "./terminal-label.js";
import type { MouseInputGuard } from "./mouse-input.js";
import { theme } from "./theme.js";

export interface TextAreaProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  focus: boolean;
  /** While browsing recalled inputs, the parent owns arrows even for wrapped text. */
  historyActive?: boolean;
  placeholder: string;
  /** Columns available to the text itself. */
  width: number;
  /** Maximum rows drawn before the box scrolls to keep the cursor visible. */
  maxRows: number;
  /**
   * Drops mouse reports before they become text. Terminals that ignore ?1006
   * report in the older encodings, and Ink hands those payloads over as if
   * they had been typed.
   */
  mouseGuard?: MouseInputGuard;
  /** Paste at the caret as a single edit, never as a stream of keystrokes. */
  pasteRef?: React.Ref<(text: string) => void>;
  /**
   * A click inside the box asking for the caret, in cells relative to the box.
   * The nonce makes two clicks on the same cell distinct requests.
   */
  caret?: { row: number; column: number; nonce: number } | null;
  /** Receives the rendered box so the caller can hit-test a click against it. */
  measureRef?: (node: unknown) => void;
  /**
   * Down arrow with no line left below the caret: tuck the draft away and hand
   * the prompt back empty. Return true when the draft was actually stashed.
   */
  onDismissDraft?: () => boolean;
}

/**
 * A bounded, scrollable multi-line prompt box.
 *
 * Up/down move the cursor in multi-line drafts. During history recall the
 * caller owns both arrows, including for wrapped and multi-line entries.
 */
export function TextArea({ value, onChange, onSubmit, focus, historyActive = false, placeholder, width, maxRows, mouseGuard, pasteRef, caret, measureRef, onDismissDraft }: TextAreaProps): React.ReactElement {
  // Ink refreshes useInput listeners in an effect, after the new frame is visible.
  // A key arriving in that gap must still submit with the current run/view state.
  const settingsRef = useRef({ onChange, onSubmit, focus, historyActive, width, maxRows, mouseGuard, onDismissDraft });
  settingsRef.current = { onChange, onSubmit, focus, historyActive, width, maxRows, mouseGuard, onDismissDraft };
  const cursorRef = useRef(value.length);
  const lastValueRef = useRef(value);
  const caretNonceRef = useRef(0);
  const [, tick] = useState(0);

  // A value replaced from outside (history recall, completion, reset) has no
  // meaningful stored cursor, so put it at the end.
  if (value !== lastValueRef.current) {
    lastValueRef.current = value;
    cursorRef.current = value.length;
  }

  // A click into the box moves the caret to the clicked cell. The rows are
  // measured against the frame that is on screen right now, so clicking the
  // last visible row cannot shift the window out from under the pointer.
  if (caret && caret.nonce !== caretNonceRef.current) {
    caretNonceRef.current = caret.nonce;
    cursorRef.current = offsetAtCell(value, cursorRef.current, width, maxRows, caret.row, caret.column);
  }

  const update = (next: string, cursor: number): void => {
    const previous = lastValueRef.current;
    cursorRef.current = Math.max(0, Math.min(cursor, next.length));
    lastValueRef.current = next;
    // Cursor motion must not reset the parent's history navigation state.
    if (next !== previous) settingsRef.current.onChange(next);
    tick((current) => current + 1);
  };

  const position = cursorRef.current;
  const layout = useMemo(() => layoutInput(value, position, width, maxRows), [value, position, width, maxRows]);

  const insert = (text: string): void => {
    const clean = normalizeInsert(text);
    if (!clean) return;
    const cursor = cursorRef.current;
    const value = lastValueRef.current;
    update(`${value.slice(0, cursor)}${clean}${value.slice(cursor)}`, cursor + clean.length);
  };

  // Stable across streaming repaints; a draft edit or caret move invalidates
  // the destination of an in-flight OS clipboard read.
  React.useImperativeHandle(pasteRef, () => insert, [value, position]);

  // Keep the listener installed while dialogs own focus. On returning to the
  // composer the next keystroke can arrive before Ink runs passive effects.
  useInput(React.useCallback<Parameters<typeof useInput>[0]>((input, key) => {
    const { focus, width, maxRows, onSubmit } = settingsRef.current;
    if (!focus) return;
    const value = lastValueRef.current;
    if (key.tab || (key.shift && key.tab)) return;
    if (key.ctrl && input === "c") return;
    // History recall owns the arrows for a single-line value.
    if (key.upArrow || key.downArrow) {
      if (settingsRef.current.historyActive) return;
      // Several keys may arrive before the next render. Only navigation needs
      // the pre-edit layout, and it must use the latest cursor and draft.
      const layout = layoutInput(value, cursorRef.current, width, maxRows);
      if (layout.total === 1) {
        // Nothing to move through on a one-line draft, so the down arrow is the
        // "put this away and start over" key for a pasted command.
        if (key.downArrow) settingsRef.current.onDismissDraft?.();
        return;
      }
      const target = layout.cursorRow + (key.upArrow ? -1 : 1);
      if (target >= layout.total) {
        // Already on the last line: there is no caret move left, so the down
        // arrow pushes the whole draft out of the box instead of doing nothing.
        settingsRef.current.onDismissDraft?.();
        return;
      }
      if (target < 0) return;
      const row = layout.rows[target]!;
      const column = displayWidth(layout.rows[layout.cursorRow]!.text.slice(0, layout.cursorColumn));
      update(value, row.start + offsetAtColumn(row.text, column));
      return;
    }
    if (key.return) {
      // Enter (\r) submits; Shift+Enter inserts a break. Ctrl+J arrives as a
      // bare linefeed with no modifier flag, so the generic insert below
      // handles it — this branch must not claim to.
      if (key.shift) { insert("\n"); return; }
      onSubmit(value);
      return;
    }
    if (key.leftArrow) { update(value, stepCursor(value, cursorRef.current, -1)); return; }
    if (key.rightArrow) { update(value, stepCursor(value, cursorRef.current, 1)); return; }
    if (key.home || key.end) {
      const layout = layoutInput(value, cursorRef.current, width, maxRows);
      const row = layout.rows[layout.cursorRow]!;
      update(value, row.start + (key.home ? 0 : row.text.length));
      return;
    }
    if (key.backspace || key.delete) {
      // Both keys delete backwards, deliberately.
      //
      // Ink maps the byte almost every terminal sends for Backspace (\x7f) to
      // `key.delete`, and maps the real Delete key (ESC [ 3 ~) to the same
      // flag with an empty `input` and `meta: false` — there is no field that
      // tells them apart. Reading `key.delete` as "delete forwards" therefore
      // made Backspace do nothing at the end of the line, which is the bug
      // this branch exists to prevent. Losing forward-delete in a prompt box
      // is a far smaller cost than a dead Backspace key.
      const cursor = cursorRef.current;
      if (cursor === 0) return;
      const previous = stepCursor(value, cursor, -1);
      update(value.slice(0, previous) + value.slice(cursor), previous);
      return;
    }
    if (key.ctrl && input === "a") { update(value, 0); return; }
    if (key.ctrl && input === "e") { update(value, value.length); return; }
    if (key.ctrl && input === "u") { update(value.slice(cursorRef.current), 0); return; }
    if (key.ctrl || key.meta || key.escape || key.pageUp || key.pageDown) return;
    // Only keyboard input can contain split X10/SGR mouse reports.
    if (input) insert(settingsRef.current.mouseGuard?.filter(input) ?? input);
  }, []));

  if (value.length === 0) {
    // An empty box used to render only the placeholder, so there was nothing
    // to say where the caret was or whether the box had focus at all.
    //
    // The placeholder must never wrap. This branch used to be a `flexGrow`
    // Box, so its real width was whatever the composer row had left rather
    // than the `width` the layout wraps at, and the unwrapped `<Text>` let
    // Ink soft-wrap it: a placeholder wider than the box painted two or three
    // rows in an otherwise empty single-line draft. Pin the box to `width` and
    // truncate, so an untouched box is always exactly one row.
    return (
      <Box ref={(node) => { measureRef?.(node); }} width={width} flexShrink={0} flexDirection="row" overflow="hidden">
        {focus ? <Text backgroundColor={theme.accent} color={theme.background}> </Text> : null}
        <Text color={theme.dim} wrap="truncate-end">{fitCells(placeholder, width - (focus ? 1 : 0), ui`…`)}</Text>
      </Box>
    );
  }

  // The composer reserves one extra cell for the caret. On an exactly full
  // final row, clipping it to the text width replaces the last glyph with “…”.
  return (
    <Box ref={(node) => { measureRef?.(node); }} width={width + (focus ? 1 : 0)} flexShrink={0} flexDirection="column" overflow="hidden">
      {layout.rows.slice(layout.first, layout.last).map((row, index) => {
        const absolute = layout.first + index;
        const isCursorRow = absolute === layout.cursorRow;
        const column = isCursorRow && focus ? layout.cursorColumn : -1;
        const next = column < 0 ? -1 : stepCursor(row.text, column, 1);
        return (
          <Text key={absolute} wrap="truncate-end">
            <Text color={theme.primary}>{column < 0 ? row.text : row.text.slice(0, column)}</Text>
            {column >= 0
              // A solid accent cell instead of `inverse`: reverse video is
              // nearly invisible on some terminals and on a one-space caret it
              // was impossible to spot.
              ? <Text backgroundColor={theme.accent} color={theme.background}>{next > column ? row.text.slice(column, next) : " "}</Text>
              : null}
            {column >= 0 ? <Text color={theme.primary}>{row.text.slice(next)}</Text> : null}
          </Text>
        );
      })}
    </Box>
  );
}
