import { test } from "node:test";
import assert from "node:assert/strict";
import { editMenuEntries } from "./edit-menu.cjs";

const roles = entries => entries.filter(entry => entry.role).map(entry => entry.role);

test("an editable field with a selection offers the whole editing set", () => {
  const entries = editMenuEntries({
    isEditable: true,
    selectionText: "const answer = 42;",
    editFlags: { canCut: true, canCopy: true, canPaste: true, canDelete: true },
  });
  assert.deepEqual(roles(entries), ["cut", "copy", "paste", "delete", "selectAll"]);
  assert.deepEqual(entries.map(entry => entry.label), ["剪切", "复制", "粘贴", "删除", undefined, "全选"]);
  assert.ok(entries.every(entry => entry.type === "separator" ? true : entry.enabled));
  assert.equal(entries.filter(entry => entry.type === "separator").length, 1);
});

test("an empty editor still lets you paste and select all", () => {
  const entries = editMenuEntries({
    isEditable: true,
    selectionText: "",
    editFlags: { canCut: false, canCopy: false, canPaste: true, canDelete: false },
  });
  const state = Object.fromEntries(entries.filter(entry => entry.role).map(entry => [entry.role, entry.enabled]));
  assert.equal(state.cut, false);
  assert.equal(state.copy, false);
  assert.equal(state.paste, true);
  assert.equal(state.delete, false);
  assert.equal(state.selectAll, true);
});

test("a read-only selection gets copy and select all, never paste", () => {
  const entries = editMenuEntries({ isEditable: false, selectionText: "报错：端口已占用", editFlags: { canCopy: true } });
  assert.deepEqual(roles(entries), ["copy", "selectAll"]);
  assert.ok(entries.filter(entry => entry.role).every(entry => entry.enabled));
});

test("a right-click with nothing to act on opens no menu", () => {
  assert.deepEqual(editMenuEntries({ isEditable: false, selectionText: "", editFlags: {} }), []);
  assert.deepEqual(editMenuEntries({ isEditable: false, selectionText: "   \n  " }), []);
  assert.deepEqual(editMenuEntries(undefined), []);
});

test("whitespace-only selections do not enable cut or copy", () => {
  const entries = editMenuEntries({ isEditable: true, selectionText: " \n ", editFlags: {} });
  const cut = entries.find(entry => entry.role === "cut");
  const copy = entries.find(entry => entry.role === "copy");
  assert.equal(cut.enabled, false);
  assert.equal(copy.enabled, false);
});
