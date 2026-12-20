const { app, BrowserWindow, ipcMain, screen, shell } = require("electron");
const { watch, promises: fs } = require("node:fs");
const { join } = require("node:path");

// Only the system desktop, and only for the lifetime of an explicit interactive
// desktop operation. Explorer draws the actual files. Only counts leave here.
function showDesktop(report) {
  let dir;
  try { dir = app.getPath("desktop"); } catch { return () => {}; }
  void shell.openPath(dir).catch(() => {});
  let watcher, timer, initial, closed = false, busy = false, dirty = false;
  async function refresh(final = false) {
    if (closed && !final) return;
    if (busy) { dirty = true; return; }
    busy = true;
    try {
      const names = await fs.readdir(dir);
      const current = names.filter(name => !/^(desktop\.ini|thumbs\.db)$/iu.test(name)).length;
      initial ??= current;
      if (!closed || final) report({ initial, current });
    } catch { /* A redirected desktop can be offline. Keep normal progress. */ }
    finally {
      busy = false;
      if (dirty && !closed) { dirty = false; schedule(); }
    }
  }
  function schedule() {
    if (!timer && !closed) timer = setTimeout(() => { timer = undefined; void refresh(); }, 180);
  }
  try {
    watcher = watch(dir, { persistent: false }, schedule);
    watcher.on("error", () => watcher.close());
  } catch { /* The folder may not support watches. */ }
  void refresh();
  return (final = false) => {
    closed = true;
    clearTimeout(timer);
    watcher?.close();
    // The last move may still be inside the debounce interval.
    if (final && !busy) void refresh(true);
  };
}

function installProgress({ TurnProgress, main, page, publish, open, stop, floating }) {
  let turn, panel, ready = false, dismissed, reveal, finish, closeFolder;
  const current = () => turn?.view;
  const active = () => turn && !["ended", "interrupted"].includes(current().state);
  const visible = () => floating && turn && !dismissed && !reveal && !main()?.isDestroyed() && !main()?.isFocused()
    && !["查看屏幕", "操作屏幕"].includes(current().phase);

  function sync() {
    if (!visible()) { panel?.hide(); return; }
    if (!panel) {
      if (!active()) return;
      const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      const width = Math.min(352, area.width), height = 156;
      const win = panel = new BrowserWindow({
        width, height, x: area.x + area.width - width - 18, y: area.y + area.height - height - 18,
        frame: false, show: false, alwaysOnTop: true, skipTaskbar: true, resizable: false,
        maximizable: false, minimizable: false, fullscreenable: false,
        backgroundColor: "#fafbfb", title: "Creator · 执行进度",
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(__dirname, "progress-preload.cjs") },
      });
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", event => event.preventDefault());
      win.once("closed", () => {
        if (panel === win) { panel = undefined; ready = false; dismissed = true; }
      });
      win.once("ready-to-show", () => {
        if (panel === win) { ready = true; sync(); }
      });
      void win.loadFile(page).catch(() => { if (!win.isDestroyed()) win.destroy(); });
    }
    if (!ready) return;
    panel.webContents.send("creator:progress", current());
    if (!panel.isVisible()) panel.showInactive();
  }

  ipcMain.on("creator:progress-action", (event, action, started) => {
    if (!panel || event.sender !== panel.webContents || event.senderFrame !== event.sender.mainFrame || !turn || started !== current().started) return;
    if (action === "open") open();
    if (action === "hide") { dismissed = true; sync(); }
    if (action === "stop" && active()) stop();
  });

  function reset() {
    clearTimeout(reveal);
    clearTimeout(finish);
    reveal = finish = undefined;
    closeFolder?.();
    closeFolder = turn = undefined;
    panel?.destroy();
  }

  function redraw() {
    publish(current());
    sync();
  }

  function onEvent(event) {
    if (event.type === "turn-start") {
      reset();
      turn = new TurnProgress(event.text);
      dismissed = false;
      // Short chat answers never need a second window.
      reveal = setTimeout(() => { reveal = undefined; sync(); }, 1200);
    } else if (!active() || !turn.update(event)) return;
    if (event.type === "tool") {
      clearTimeout(reveal);
      reveal = undefined;
      if (floating && process.platform === "win32" && current().desktop && !closeFolder &&
          ["bash", "list_dir", "glob_files", "grep_files", "read_file", "write_file", "edit_file", "apply_patch"].includes(event.name)) {
        const owner = turn;
        closeFolder = showDesktop(items => {
          if (owner !== turn || current().desktopItems?.current === items.current) return;
          current().desktopItems = items;
          redraw();
        });
      }
    }
    if (!active()) {
      clearTimeout(reveal);
      closeFolder?.(true);
      closeFolder = undefined;
      finish = setTimeout(reset, 5000);
    }
    redraw();
  }
  app.on("before-quit", reset);
  return { onEvent, sync };
}

module.exports = { installProgress };
