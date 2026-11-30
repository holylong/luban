import { describe, expect, it } from "vitest";
import { editorChord, newTaskChord, typingTarget } from "./desktop-shortcuts";

const element = (tagName: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  tagName,
  closest: () => null,
  ...extra,
});

describe("desktop editor chords", () => {
  it("saves even while typing in the editor", () => {
    expect(editorChord({ key: "s", ctrlKey: true }, { typing: true, hasDocument: true })).toBe("save");
    expect(editorChord({ key: "S", metaKey: true }, { typing: false, hasDocument: true })).toBe("save");
  });

  it("leaves Ctrl+W and Ctrl+P to the input the user is typing in", () => {
    // Ctrl+W deletes the word before the cursor in readline: closing the tab
    // from underneath a command box threw the tab (and its draft) away.
    expect(editorChord({ key: "w", ctrlKey: true }, { typing: true, hasDocument: true })).toBeUndefined();
    expect(editorChord({ key: "p", ctrlKey: true }, { typing: true, hasDocument: true })).toBeUndefined();
  });

  it("closes a tab from a non-input target, and only when one is open", () => {
    expect(editorChord({ key: "w", ctrlKey: true }, { typing: false, hasDocument: true })).toBe("close-tab");
    expect(editorChord({ key: "w", ctrlKey: true }, { typing: false, hasDocument: false })).toBeUndefined();
    expect(editorChord({ key: "p", ctrlKey: true }, { typing: false, hasDocument: true })).toBe("quick-open");
  });

  it("ignores AltGr chords and plain keys", () => {
    expect(editorChord({ key: "s", ctrlKey: true, altKey: true }, { typing: false, hasDocument: true })).toBeUndefined();
    expect(editorChord({ key: "s" }, { typing: false, hasDocument: true })).toBeUndefined();
    expect(editorChord({ key: "x", ctrlKey: true }, { typing: false, hasDocument: true })).toBeUndefined();
  });
});

describe("new task chord", () => {
  it("starts a task from the page", () => {
    expect(newTaskChord({ key: "k", ctrlKey: true }, element("DIV"))).toBe(true);
    expect(newTaskChord({ key: "K", metaKey: true }, undefined)).toBe(true);
  });

  it("does not eat Ctrl+K inside a command box or the editor", () => {
    expect(newTaskChord({ key: "k", ctrlKey: true }, element("TEXTAREA"))).toBe(false);
    expect(newTaskChord({ key: "k", ctrlKey: true }, element("INPUT"))).toBe(false);
    expect(newTaskChord({ key: "k", ctrlKey: true }, element("DIV", { isContentEditable: true }))).toBe(false);
    const editable = (selector: string): unknown => selector.includes("contenteditable") ? element("DIV") : null;
    expect(newTaskChord({ key: "k", ctrlKey: true }, element("SPAN", { closest: editable }))).toBe(false);
  });

  it("ignores Ctrl+Shift+K and plain k", () => {
    expect(newTaskChord({ key: "k", ctrlKey: true, shiftKey: true }, element("DIV"))).toBe(false);
    expect(newTaskChord({ key: "k" }, element("DIV"))).toBe(false);
    expect(newTaskChord({ key: "k", ctrlKey: true, altKey: true }, element("DIV"))).toBe(false);
  });
});

describe("typing target", () => {
  it("answers for synthetic and missing targets", () => {
    expect(typingTarget(null)).toBe(false);
    expect(typingTarget(undefined)).toBe(false);
    expect(typingTarget({})).toBe(false);
    expect(typingTarget({ tagName: "SELECT" })).toBe(true);
  });
});
