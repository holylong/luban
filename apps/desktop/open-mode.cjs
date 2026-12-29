/**
 * Choosing a folder for a window that already shows a project is ambiguous:
 * a second window keeps the current project running, while this window
 * replaces it. Every desktop entry point has to ask that one question —
 * 文件 → 打开项目文件夹, 新建工作区, the tray, and the composer's 工作区 dropdown —
 * so the buttons and the response mapping live here instead of being repeated
 * per caller. A caller that forgot to ask (the dropdown used to switch silently,
 * and focused another window when the folder happened to be open already) is
 * exactly what made the same click land in different windows.
 */
const OPEN_MODE_BUTTONS = ["新窗口打开", "在当前窗口打开", "取消"];

/** Electron's MessageBox response index to the mode the callers act on. */
function openModeFromResponse(response) {
  if (response === 0) return "window";
  if (response === 1) return "switch";
  return "cancel";
}

// The checkout and DSH open chat. Only the installed classic edition opens
// the editor by default. Both views remain available in every edition.
function startsInWorkbench(packageName, argv) {
  return packageName === "luban-desktop" || argv.includes("--workbench");
}

module.exports = { OPEN_MODE_BUTTONS, openModeFromResponse, startsInWorkbench };
