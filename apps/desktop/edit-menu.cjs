/**
 * Electron ships no context menu of its own: right-clicking a selection in the
 * editor did nothing at all, so copy/cut/delete had to go through the keyboard.
 *
 * The menu is built from what the page reports for that one click. An editable
 * field (the code editor, the find box, the composer) gets cut/copy/paste/delete
 * plus select-all; a read-only selection (Markdown preview, transcript) gets
 * copy and select-all; a right-click with nothing to act on gets no menu at all,
 * because an empty popup is worse than none.
 *
 * Kept apart from main.cjs so the state combinations can be tested without
 * launching Electron.
 */
function editMenuEntries(params) {
  const flags = (params && params.editFlags) || {};
  const selected = Boolean(params && typeof params.selectionText === "string" && params.selectionText.trim());
  const enabled = (flag) => Boolean(flag) || selected;
  if (params && params.isEditable) {
    return [
      { label: "剪切", role: "cut", enabled: enabled(flags.canCut) },
      { label: "复制", role: "copy", enabled: enabled(flags.canCopy) },
      { label: "粘贴", role: "paste", enabled: Boolean(flags.canPaste) },
      { label: "删除", role: "delete", enabled: enabled(flags.canDelete) },
      { type: "separator" },
      { label: "全选", role: "selectAll", enabled: true },
    ];
  }
  if (!selected) return [];
  return [
    { label: "复制", role: "copy", enabled: enabled(flags.canCopy) },
    { type: "separator" },
    { label: "全选", role: "selectAll", enabled: true },
  ];
}

module.exports = { editMenuEntries };
