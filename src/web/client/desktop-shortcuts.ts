/**
 * Keyboard chords the desktop editor owns, and whether the keystroke belongs to
 * whatever the user is typing in.
 *
 * A window-level handler cannot tell these apart: Ctrl+W is "delete the word
 * before the cursor" to readline and to most terminal users, so closing the
 * active tab from underneath a command input threw away the tab (and, for a
 * dirty buffer, popped a blocking confirm). Only the save chord always wins —
 * the editor's own textarea relies on it.
 */
export interface KeyChord {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

export type EditorChord = "save" | "quick-open" | "close-tab";

const TYPING = "input, textarea, select, [contenteditable='']";

/**
 * True when the keystroke lands in a control that keeps the key for itself.
 * Duck-typed instead of `instanceof HTMLElement` so a synthetic target (test,
 * jsdom, a shadow root) answers the same way.
 */
export function typingTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as { tagName?: unknown; isContentEditable?: unknown; closest?: unknown };
  if (element.isContentEditable === true) return true;
  const tag = typeof element.tagName === "string" ? element.tagName.toLowerCase() : "";
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return typeof element.closest === "function" && Boolean((element.closest as (selector: string) => unknown)(TYPING));
}

/**
 * The editor chord a keystroke means, or undefined when it is somebody else's
 * key. `typing` is the answer from `typingTarget` for the same event.
 */
export function editorChord(chord: KeyChord, state: { typing: boolean; hasDocument: boolean }): EditorChord | undefined {
  if (!(chord.ctrlKey || chord.metaKey) || chord.altKey) return undefined;
  const key = chord.key.toLowerCase();
  if (key === "s") return "save";
  if (state.typing) return undefined;
  if (key === "p") return "quick-open";
  if (key === "w" && state.hasDocument) return "close-tab";
  return undefined;
}

/**
 * Ctrl/Cmd+K starts a new task, but it is also readline's "kill to end of
 * line" inside a command input, so a command that was half typed used to be
 * replaced by a cleared editor column.
 */
export function newTaskChord(chord: KeyChord, target: unknown): boolean {
  if (!(chord.ctrlKey || chord.metaKey) || chord.altKey || chord.shiftKey) return false;
  if (chord.key.toLowerCase() !== "k") return false;
  return !typingTarget(target);
}
