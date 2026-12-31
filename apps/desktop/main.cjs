const { app, BrowserWindow, clipboard, dialog, Menu, MenuItem, nativeImage, ipcMain, protocol, screen, shell, Tray, globalShortcut } = require("electron");
const { preparePetTask } = require("./pet-task.cjs");
const { chooseNewWorkspace } = require("./new-workspace.cjs");
const { recentEntry } = require("./recent-menu.cjs");
const { hideForTray } = require("./window-close.cjs");
const { HEALTH_PROBE, HEALTH_DIAGNOSTIC, createRendererWatch } = require("./renderer-health.cjs");
const { snapshot: botSnapshot, workerState } = require("./bot-host.cjs");
const { bundledVersion } = require("./app-version.cjs");
const packageName = require("./package.json").name;
const dsh = packageName === "luban-desktop-dsh";
const appTitle = dsh ? "luban Desktop DSH" : "luban";
const updateKind = dsh ? "desktop-dsh" : "desktop";
if (process.platform === "win32") app.setAppUserModelId(`com.luban.${updateKind}`);

let pet;
let petJob;
// The pet submits into one window; remember which so its status keeps working
// after focus moves to another project.
let petSession;
let petSubmitting = false;
let quitting = false;
let tray;
// The desktop app is the bot's body: it owns the worker it started, and reports
// a worker owned by a LaunchAgent or a terminal instead of duplicating it.
let botChild;
let botError;
let botQuitting = false;

// One session per window: its own project root, local backend, workspace
// service and unsaved-changes flag, so two folders can be open at once.
const sessions = new Map();
let lastSession;
let sessionSeq = 0;

function createSession(workbench = startsInWorkbench(packageName, process.argv)) {
  return {
    key: ++sessionSeq,
    window: undefined,
    workspace: undefined,
    workspaceService: undefined,
    backend: undefined,
    backendAccess: undefined,
    workbench,
    trustedOrigin: undefined,
    dirty: false,
    approvedUnload: false,
    opening: false,
    recovering: false,
    rebuilding: false,
    livenessTimer: undefined,
  };
}

function desktopURL(session) {
  const { url, token } = session.backendAccess;
  return `${url}?desktop=1${session.workbench ? "&workbench=1" : ""}&token=${encodeURIComponent(token)}`;
}

function liveSessions() {
  return [...sessions.values()].filter(session => session.window && !session.window.isDestroyed());
}

function focusedSession() {
  const win = BrowserWindow.getFocusedWindow();
  const focused = win && !win.isDestroyed() ? sessions.get(win.webContents.id) : undefined;
  if (focused) return focused;
  if (lastSession && lastSession.window && !lastSession.window.isDestroyed()) return lastSession;
  return liveSessions().at(-1);
}

/** The session behind an IPC event, or undefined when the sender is not ours. */
function trustedSession(event) {
  const session = sessions.get(event.sender.id);
  if (!session || !session.trustedOrigin) return undefined;
  const win = session.window;
  if (!win || win.isDestroyed() || event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame) return undefined;
  try { return new URL(event.senderFrame.url).origin === session.trustedOrigin ? session : undefined; }
  catch { return undefined; }
}

function trustedSender(event) {
  return Boolean(trustedSession(event));
}

function emitCommand(session, event) {
  const win = session.window;
  if (!win || win.isDestroyed() || !session.trustedOrigin) return;
  try {
    if (new URL(win.webContents.getURL()).origin === session.trustedOrigin) win.webContents.send("luban:commandEvent", event);
  } catch { /* No document during navigation. */ }
}

function showSession(session) {
  const win = session && session.window;
  if (!win || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return true;
}

function showMain() {
  const session = focusedSession();
  if (showSession(session)) return;
  // Closing a window with the tray present only hides it, but a crashed
  // renderer can destroy it; reopen the last project instead of doing nothing.
  if (liveSessions().length || [...sessions.values()].some(item => item.opening)) return;
  void openWorkspaceWindow(savedWorkspace() || homedir())
    .catch(error => dialog.showErrorBox("无法打开项目", error instanceof Error ? error.message : String(error)));
}

function trustedPet(event) {
  return pet && !pet.isDestroyed() && event.sender === pet.webContents && event.senderFrame === pet.webContents.mainFrame && event.senderFrame.url === require('node:url').pathToFileURL(join(__dirname, 'pet.html')).href;
}
async function petApi(session, path, body) {
  const access = session && session.backendAccess;
  if (!access || (session.window && session.window.isDestroyed())) throw new Error('工作区尚未就绪');
  const response = await fetch(new URL(path, access.url), { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${access.token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
  const result = await response.json();
  if (!response.ok || result.ok === false) throw new Error(result.error || `HTTP ${response.status}`);
  if (session.backendAccess !== access) throw new Error('工作区已切换');
  return result;
}
ipcMain.handle('luban:petOpen', event => { if (!trustedPet(event)) throw new Error('Untrusted pet'); showMain(); });
ipcMain.handle('luban:petHide', event => { if (!trustedPet(event)) throw new Error('Untrusted pet'); hidePet(); return { ok: true }; });
// The workbench talks about the overlay, not from it, so the main window checks
// the ordinary renderer trust instead of the pet's own document identity.
ipcMain.handle('luban:petVisible', event => { if (!trustedSender(event)) throw new Error('Untrusted renderer'); return petVisible(); });
ipcMain.handle('luban:petToggle', event => { if (!trustedSender(event)) throw new Error('Untrusted renderer'); return togglePet(); });
ipcMain.handle('luban:petSubmit', async (event, input) => {
  if (!trustedPet(event) || petSubmitting) throw new Error('桌宠正在处理提交');
  petSubmitting = true;
  try {
    const session = petSession && petSession.backendAccess ? petSession : focusedSession();
    if (!session || !session.backendAccess) throw new Error('工作区尚未就绪');
    if (petJob) { const job = await petApi(session, `/api/jobs/${encodeURIComponent(petJob)}`); if (['queued','pending','working','paused'].includes(job.status)) throw new Error('请先完成或取消当前任务'); }
    const access = session.backendAccess;
    const task = await preparePetTask(input);
    if (session.backendAccess !== access) throw new Error('工作区已切换，请重新提交');
    const nodeInfo = await petApi(session, '/api/node');
    const project = Object.entries(nodeInfo.projects || {}).find(([, root]) => root === session.workspace)?.[0] || Object.keys(nodeInfo.projects || {})[0];
    if (!project) throw new Error('没有可用项目');
    if (!nodeInfo.interactive) throw new Error('未启用交互审批，拒绝自动执行');
    if (session.backendAccess !== access) throw new Error('工作区已切换，请重新提交');
    const reply = await petApi(session, '/api/jobs', { ...task, project_id: project, interaction: 'on' });
    petJob = reply.job_id;
    petSession = session;
    showSession(session);
    session.window?.webContents.send('luban:petJob', petJob);
    return { id: petJob };
  } finally { petSubmitting = false; }
});
ipcMain.handle('luban:petStatus', async event => {
  if (!trustedPet(event)) throw new Error('Untrusted pet');
  if (!petJob || !petSession || !petSession.backendAccess) return { status: 'idle', text: '把任务或文本文件喂给我吧' };
  const job = await petApi(petSession, `/api/jobs/${encodeURIComponent(petJob)}`);
  const approvals = await petApi(petSession, `/api/approvals?job=${encodeURIComponent(petJob)}`);
  const questions = await petApi(petSession, `/api/questions?job=${encodeURIComponent(petJob)}`);
  return { status: approvals.length || questions.length ? 'approval' : job.status, text: job.result || job.error || job.title || '', id: petJob };
});
ipcMain.handle('luban:botStatus', event => {
  if (!trustedPet(event)) throw new Error('Untrusted pet');
  return botSnapshot(botHome(), { owned: Boolean(botChild), error: botError });
});
function petVisible() {
  return Boolean(pet && !pet.isDestroyed() && pet.isVisible());
}
// The overlay is always on top by design, so the only honest way to stop it
// covering other apps is hiding it. Remembering the choice means a user who hid
// it does not have to hide it again after every restart.
function petPreference() {
  try { return JSON.parse(readFileSync(join(app.getPath("userData"), "pet.json"), "utf8")).visible !== false; }
  catch { return true; }
}
function rememberPet(visible) {
  try { writeFileSync(join(app.getPath("userData"), "pet.json"), JSON.stringify({ visible })); }
  catch { /* A preference is a convenience, never a startup dependency. */ }
}
function announcePet() {
  const visible = petVisible();
  rememberPet(visible);
  if (tray && !tray.isDestroyed()) tray.setContextMenu(Menu.buildFromTemplate(trayTemplate()));
  for (const session of sessions.values()) {
    const win = session.window;
    if (!win || win.isDestroyed() || !session.trustedOrigin) continue;
    try {
      if (new URL(win.webContents.getURL()).origin === session.trustedOrigin) win.webContents.send('luban:petVisibility', visible);
    } catch { /* No document during navigation. */ }
  }
}
// ── Computer control: edge glow + abort ────────────────────────────────────
// While the agent holds the pointer and keyboard the whole screen rim burns, so
// control is never invisible and ⌘. always takes it back. The backend is a child
// process, so it reports through a loopback endpoint instead of IPC.
let glow;
let glowToken;
let glowServer;
let glowUrl;
const glowLabel = "luban 正在操控";

function glowSend(state) {
  if (!glow || glow.isDestroyed() || glow.webContents.isDestroyed()) return;
  const send = () => glow?.webContents.executeJavaScript(`window.lubanGlow && window.lubanGlow(${JSON.stringify(state)})`).catch(() => undefined);
  // The first state usually arrives while the document is still loading; the
  // rim already animates by default, the badge shows up on finish.
  if (glow.webContents.isLoading()) glow.webContents.once("did-finish-load", () => void send());
  else void send();
}

function createGlow() {
  if (glow && !glow.isDestroyed()) return glow;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { x, y, width, height } = display.bounds;
  glow = new BrowserWindow({
    x, y, width, height,
    frame: false, transparent: true, backgroundColor: "#00000000", hasShadow: false,
    alwaysOnTop: true, skipTaskbar: true, resizable: false, movable: false,
    focusable: false, fullscreenable: false, show: false, roundedCorners: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  // A floating panel above full-screen apps, and never in the way of a click.
  glow.setAlwaysOnTop(true, "screen-saver");
  glow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  glow.setIgnoreMouseEvents(true, { forward: true });
  glow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  glow.webContents.on("will-navigate", event => event.preventDefault());
  glow.on("closed", () => { glow = undefined; });
  void glow.loadFile(join(__dirname, "glow.html"));
  return glow;
}

function showGlow(label) {
  const win = createGlow();
  // The agent may be driving a second display, so the rim follows the pointer
  // instead of staying on the display that was active when the window was made.
  const { x, y, width, height } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds;
  if (win.getBounds().x !== x || win.getBounds().y !== y || win.getBounds().width !== width || win.getBounds().height !== height) {
    win.setBounds({ x, y, width, height });
  }
  glowSend({ mode: "on", label: label || glowLabel });
  if (!win.isVisible()) win.showInactive();
  registerAbortShortcut();
}

function hideGlow() {
  if (!glow || glow.isDestroyed()) return;
  glowSend({ mode: "off" });
  glow.hide();
}

function registerAbortShortcut() {
  if (globalShortcut.isRegistered("CommandOrControl+.")) return;
  // Registered while control is on, released after: ⌘. must reach luban even
  // when the agent is mid-drag.
  globalShortcut.register("CommandOrControl+.", () => { void stopComputerControl(); });
}

async function stopComputerControl() {
  // The flag file is the part that outlives this process: the backend re-reads
  // it before every action, so a running loop aborts at its next step.
  try {
    const dir = join(homedir(), ".luban", "computer");
    require("node:fs").mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "stop"), String(Date.now()));
  } catch { /* Best effort: the glow still turns off. */ }
  glowSend({ mode: "stop" });
  setTimeout(() => { hideGlow(); globalShortcut.unregister("CommandOrControl+."); }, 750);
}

/** Loopback endpoint the backend posts begin/action/end to. */
function startGlowServer() {
  if (glowServer) return;
  glowToken = randomBytes(24).toString("base64url");
  const http = require("node:http");
  glowServer = http.createServer((request, response) => {
    const finish = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (request.method !== "POST") return finish(405, { ok: false });
    if (request.headers["x-luban-glow-token"] !== glowToken) return finish(401, { ok: false });
    let body = "";
    request.on("data", chunk => { body += chunk; if (body.length > 8192) request.destroy(); });
    request.on("end", () => {
      let event = {};
      try { event = JSON.parse(body || "{}"); } catch { return finish(400, { ok: false }); }
      // Authorization is not activity; only actual operations light the rim.
      if (event.event === "action") {
        if (!glow || glow.isDestroyed() || !glow.isVisible()) showGlow(event.label);
        else glowSend({ mode: "action", label: event.label || glowLabel });
      } else if (event.event === "end") hideGlow();
      finish(200, { ok: true });
    });
  });
  glowServer.listen(0, "127.0.0.1", () => {
    glowUrl = `http://127.0.0.1:${glowServer.address().port}/glow`;
  });
  glowServer.unref?.();
}

function createPet() {
  if (pet && !pet.isDestroyed()) { pet.show(); pet.focus(); announcePet(); return; }
  const area = screen.getPrimaryDisplay().workArea;
  pet = new BrowserWindow({ width: 330, height: 480, x: area.x + area.width - 350, y: area.y + area.height - 500, frame: false, transparent: true, alwaysOnTop: true, resizable: false, skipTaskbar: true, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, preload: join(__dirname, 'pet-preload.cjs') } });
  pet.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  pet.webContents.on('will-navigate', event => event.preventDefault());
  pet.webContents.on('will-redirect', event => event.preventDefault());
  // The pet is a window like any other: a dead renderer would leave a black
  // 330×480 rectangle floating above every other app.
  pet.webContents.on('render-process-gone', () => {
    if (quitting) return;
    const action = recovery.rendererGone("pet");
    logDesktop(`pet renderer gone → ${action}`);
    try { pet?.destroy(); } catch { /* already gone */ }
    // A pet that dies three times in a row is not worth another black box
    // floating over the screen; leave it closed and keep the workbench alive.
    if (action === "relaunch-app") return;
    setTimeout(() => { if (!quitting && petPreference()) createPet(); }, 500);
  });
  pet.on('closed', () => { pet = undefined; announcePet(); });
  pet.on('show', () => announcePet());
  pet.on('hide', () => announcePet());
  void pet.loadFile(join(__dirname, 'pet.html'));
  announcePet();
}
function hidePet() {
  if (pet && !pet.isDestroyed()) pet.hide();
  announcePet();
}
/** One switch for the workbench button, the tray item and the View menu. */
function togglePet() {
  if (petVisible()) hidePet();
  else createPet();
  return petVisible();
}
// The window hides itself instead of closing and the pet has no frame, so the
// tray is the dependable place to reopen luban and to quit it for good.
function trayImage() {
  const fallback = resolve(__dirname, "../../assets", process.platform === "win32" ? "luban.ico" : "luban-32.png");
  const image = nativeImage.createFromPath(existsSync(appIcon) ? appIcon : fallback);
  if (process.platform === "win32") return image;
  // macOS and Linux panels want a small square; an ICO carries its own sizes.
  const size = process.platform === "darwin" ? 18 : 22;
  return image.resize({ width: size, height: size });
}
function trayTooltip() {
  const session = focusedSession();
  return `${appTitle}${session?.workspace ? ` · ${basename(session.workspace)}` : ""}`;
}
function quitApp() {
  // The tray may be the only visible surface; surface a window first so an
  // "放弃未保存的更改？" prompt is not parented to a hidden window.
  if (dirtySessions().length) showMain();
  app.quit();
}
function dirtySessions() {
  return liveSessions().filter(session => session.dirty);
}
function trayTemplate() {
  return [
    { label: "打开主界面", click: showMain },
    { label: petVisible() ? "隐藏桌宠" : "显示桌宠", click: togglePet },
    { type: "separator" },
    { label: "新建窗口", click: () => { void newWindow().catch(reportOpenError); } },
    { label: "打开项目文件夹…", click: async () => { const path = await chooseWorkspace(); if (path) await openFolder(path).catch(reportOpenError); } },
    { label: "新建工作区…", click: async () => { const path = await createWorkspaceFolder(focusedSession()); if (path) await openFolder(path).catch(reportOpenError); } },
    { type: "separator" },
    { label: `退出 ${appTitle}`, click: quitApp },
  ];
}
function createTray() {
  if (tray && !tray.isDestroyed()) return tray;
  // A desktop environment without a status bar must not stop luban from opening.
  try { tray = new Tray(trayImage()); }
  catch { tray = undefined; return undefined; }
  tray.setToolTip(trayTooltip());
  tray.setContextMenu(Menu.buildFromTemplate(trayTemplate()));
  // A single click is what Windows users try first; macOS opens the menu itself.
  tray.on("click", showMain);
  tray.on("double-click", showMain);
  return tray;
}
function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  tray.setToolTip(trayTooltip());
  tray.setContextMenu(Menu.buildFromTemplate(trayTemplate()));
}
const { createWorkspace } = require("./workspace.cjs");
const { OPEN_MODE_BUTTONS, openModeFromResponse, startsInWorkbench } = require("./open-mode.cjs");
const { MEDIA_SCHEME, mediaResponse } = require("./media.cjs");

// Media previews stream a workspace file to <video>, <audio> and <img>. A
// privileged scheme keeps the renderer sandboxed: it can only name files the
// workspace service resolves inside the project root.
protocol.registerSchemesAsPrivileged([{ scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { basename, dirname, join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { createRecoveryPolicy } = require("./window-recovery.cjs");
const { editMenuEntries } = require("./edit-menu.cjs");

// A dead renderer leaves the window painting nothing but its own background, so
// recovery has to rebuild the BrowserWindow; the policy decides when rebuilding
// is pointless and the app (or hardware acceleration) has to go instead.
const recovery = createRecoveryPolicy();

// Everything the app remembers lives under userData; the crash log sits next to
// it so a black board can be explained afterwards instead of guessed at.
const stateDir = (() => { try { return app.getPath("userData"); } catch { return undefined; } })();
const noGpuFlag = stateDir ? join(stateDir, "no-gpu") : undefined;
function logDesktop(message) {
  if (!stateDir) return;
  try {
    const file = join(stateDir, "desktop.log");
    try { if (statSync(file).size > 512 * 1024) renameSync(file, `${file}.1`); } catch { /* first write, or a log we may not touch */ }
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
  } catch { /* logging must never break the window it describes */ }
}
// A wedged Metal context on macOS keeps every new window black, and reloading
// never repairs it: the second GPU crash restarts with the software compositor.
// `luban --luban-gpu` clears the flag once the driver is fixed.
if (noGpuFlag && existsSync(noGpuFlag)) {
  if (process.argv.includes("--luban-gpu")) { try { rmSync(noGpuFlag, { force: true }); } catch { /* keep going accelerated */ } }
  else {
    app.disableHardwareAcceleration();
    logDesktop("hardware acceleration disabled after repeated GPU crashes (run with --luban-gpu to retry)");
  }
}

// A terminal inside the installed app exports its own CLI. In a checkout that
// would serve the installed UI even though Electron opened the dev profile.
if (packageName === "luban-desktop-dev") delete process.env.LUBAN_CLI;
// Installed shortcuts launch Electron directly (no environment-setting cmd).
const bundledRoot = resolve(__dirname, "..");
const cli = process.env.LUBAN_CLI || (existsSync(join(bundledRoot, "app", "dist", "cli.js"))
  ? join(bundledRoot, "app", "dist", "cli.js") : resolve(__dirname, "../../dist/cli.js"));
const node = process.env.LUBAN_NODE_BIN || (existsSync(join(bundledRoot, "node.exe")) ? join(bundledRoot, "node.exe") : "node");
/* Everything compiled sits beside the CLI, and inside a bundle that is the only
 * copy: Resources/luban/dist, nowhere near __dirname. Deriving the directory
 * from LUBAN_CLI is what keeps the menu's update import from throwing
 * MODULE_NOT_FOUND in an installed app while still working in a checkout. */
const cliDist = dirname(cli);
const appIcon = dsh
  ? join(__dirname, process.platform === "win32" ? "icon.ico" : "icon.png")
  : join(cliDist, "web-ui", process.platform === "win32" ? "icon.ico" : "icon-512.png");

/* The version every update answer is compared against. `app.getVersion()` is not
 * it: the packaged Electron folder carries only `{name, main}`, so Electron
 * answers "0.0" and luban ends up comparing itself against a version that is not
 * its own — a skipped 2.9.6 then looked newer than the running app and the menu
 * said there was nothing to install while GitHub already carried 2.10.6. */
const lubanVersion = bundledVersion([
  join(dirname(cliDist), "package.json"),
  join(bundledRoot, "app", "package.json"),
  join(__dirname, "package.json"),
]) || (() => { try { return app.getVersion(); } catch { return ""; } })();

/* ---- updates: the menu item, the startup check, and the relaunch ----
 * The renderer draws its own banner through `/api/update`, but replacing the
 * .app bundle and reopening it needs a process that outlives the window, so the
 * install runs here. The CLI's `core/update.js` is the only implementation of
 * the check/download/swap dance: the terminal, the browser and this menu must
 * agree on what "skipped" and "installed" mean.
 */
async function updateModules() {
  const base = pathToFileURL(join(cliDist, "core")).href;
  return {
    update: await import(`${base}/update.js`),
    config: await import(`${base}/config.js`),
  };
}

/** The same `updates` block `luban update on|off` writes. */
function updateSettings() {
  try {
    const raw = JSON.parse(readFileSync(join(botHome(), "config.json"), "utf8"));
    const block = raw && typeof raw.updates === "object" && raw.updates ? raw.updates : {};
    return {
      check: block.check !== false && String(process.env.LUBAN_UPDATES ?? "").toLowerCase() !== "off",
      url: typeof block.url === "string" ? block.url : "",
      skippedVersion: typeof block.skipped_version === "string" ? block.skipped_version : "",
    };
  } catch {
    return { check: true, url: "", skippedVersion: "" };
  }
}

/** Where the full release notes live, when the artifact points at GitHub. */
function releasePageUrl(artifact) {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\//u.exec(String(artifact?.url ?? ""));
  return match ? `https://github.com/${match[1]}/${match[2]}/releases/tag/v${artifact.version}` : "";
}

/* The upgrade used to vanish: the dialog closed, 135 MB went down the wire and
 * the app quit when it was done, with nothing on screen in between. A small
 * frameless window states the phase and the percentage instead. It is updated
 * through executeJavaScript because the page needs no preload and no IPC of
 * its own — main writes, the page paints. */
let updateProgressWin;

function updateProgressState(state) {
  const win = updateProgressWin;
  if (!win || win.isDestroyed()) return;
  const json = JSON.stringify(state).replace(/</gu, "\\u003c");
  void win.webContents.executeJavaScript(`window.setUpdateProgress(${json})`).catch(() => {});
}

function openUpdateProgress(version) {
  if (updateProgressWin && !updateProgressWin.isDestroyed()) return updateProgressWin;
  const win = new BrowserWindow({
    width: 440, height: 190, resizable: false, minimizable: false, maximizable: false,
    fullscreenable: false, frame: false, show: false, backgroundColor: "#0b0d11",
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  win.once("ready-to-show", () => { if (!win.isDestroyed()) win.show(); });
  win.on("closed", () => { if (updateProgressWin === win) updateProgressWin = undefined; });
  void win.loadFile(join(__dirname, "update-progress.html"));
  updateProgressWin = win;
  updateProgressState({ version, phase: "download", percent: 0, text: "准备下载安装包…" });
  return win;
}

function closeUpdateProgress() {
  const win = updateProgressWin;
  updateProgressWin = undefined;
  if (win && !win.isDestroyed()) win.destroy();
}

/**
 * Download with a visible progress window, then hand off to the platform
 * installer. Progress goes to two places: the standalone window (so the user sees
 * what the background is doing even if the app window is behind it) and the
 * renderer that started the upgrade (so the panel shows 正在下载 42% instead of
 * freezing on 「升级中…」).
 */
async function performInstall(check, settings, sender) {
  const { update } = await updateModules();
  const version = check.artifact.version;
  const report = state => {
    updateProgressState(state);
    if (sender && !sender.isDestroyed()) sender.send("luban:updateProgress", state);
  };
  openUpdateProgress(version);
  let archive;
  try {
    archive = await update.downloadUpdate(check.artifact, {
      baseUrl: settings.url,
      home: botHome(),
      onProgress: (received, total) => {
        const size = total || check.artifact.size;
        const percent = size > 0 ? Math.min(100, Math.round((received / size) * 100)) : 0;
        report({ version, phase: "download", percent, text: `正在下载 ${percent}%（共 ${Math.round(size / 1024 / 1024)} MB）` });
      },
    });
  } catch (error) {
    closeUpdateProgress();
    dialog.showErrorBox("升级失败", String(error && error.message ? error.message : error));
    return { ...check, status: "error" };
  }
  const text = process.platform === "win32" ? "校验通过，正在打开安装向导…" : "下载完成，正在安装…";
  report({ version, phase: "install", percent: 100, text });
  let installed;
  try {
    installed = await update.installUpdate(check.artifact, archive, {
      kind: updateKind, home: botHome(), openWindowsSetup: file => shell.openPath(file),
    });
  } catch (error) {
    closeUpdateProgress();
    const hint = error && error.hint ? `\n\n${error.hint}` : "";
    dialog.showErrorBox("升级失败", `${String(error && error.message ? error.message : error)}${hint}`);
    return { ...check, status: "error" };
  }
  if (installed.installerLaunched) {
    // Inno Setup needs the app to release its files. Use normal quit so an
    // unsaved editor can still veto closing, never the forced restart timer.
    logDesktop(`opened Windows installer: ${check.artifact.file}`);
    closeUpdateProgress();
    quitApp();
    return { ...check, status: "installer-launched" };
  }
  logDesktop(`installed luban ${version}; restart=${installed?.restart ?? "relaunch"}`);
  // A dmg swap relaunches the bundle itself. After dpkg the user reopens it.
  if (installed?.restart === "manual") {
    report({ version, phase: "restart", percent: 100, text: `安装完成，请重新打开 ${appTitle}` });
    closeUpdateProgress();
    dialog.showMessageBox({ type: "info", title: appTitle, message: `已安装 ${appTitle} ${version}`,
      detail: `安装包已交给系统的包管理器。请退出后重新打开 ${appTitle} 使用新版本。`, buttons: ["好"], noLink: true });
  } else {
    report({ version, phase: "restart", percent: 100, text: `安装完成，正在重启 ${appTitle}…` });
  }
  quitting = true;
  setTimeout(() => { try { app.exit(0); } catch { app.quit(); } }, 1500).unref?.();
  app.quit();
  return { ...check, status: "installed" };
}

/**
 * Offer a newer build, and install it if the user says so.
 *
 * `interactive` is the menu item: it always answers ("已是最新版本" included).
 * The startup call stays silent unless there is something to install, so a
 * client that is up to date never sees a dialog it did not ask for.
 */
async function offerUpdate({ interactive }) {
  if (process.env.LUBAN_NO_UPDATE_CHECK === "1") return { status: "disabled" };
  const settings = updateSettings();
  if (!interactive && !settings.check) return { status: "disabled" };
  let check;
  let updateModule;
  try {
    updateModule = (await updateModules()).update;
    check = await updateModule.checkForUpdate({
      currentVersion: lubanVersion,
      kind: updateKind,
      url: settings.url,
      skippedVersion: settings.skippedVersion,
    });
  } catch (error) {
    if (interactive) dialog.showErrorBox("检查更新失败", String(error && error.message ? error.message : error));
    return { status: "error" };
  }
  // Leave a line for every check: an installed client's answer is otherwise
  // invisible in the log users send along with a bug report, and "no installer"
  // once came from a stale manifest plus a skipped version with nothing recorded.
  logDesktop(`update check: ${check.status} current=${check.current} latest=${check.latest ?? "-"} source=${check.source ?? "-"}${check.reason ? ` reason=${check.reason}` : ""}`);
  const win = focusedSession()?.window;
  if (check.status !== "available" && !interactive) return check;
  if (check.status === "disabled") return check;
  /* Each status says what actually happened. The old catch-all — "发行服务器上还
   * 没有适合这台电脑的安装包" — also covered a skipped version, which is how a
   * stale 2.9.6 manifest read as "there is no build for you" on a 2.10.6 client. */
  // The dialog is a native message box: it cannot scroll, and the full release
  // body (changelog + per-platform file list) used to push it past the screen.
  // Keep one short section here and let the fourth button open the rest.
  const summary = check.status === "available" ? updateModule.summarizeReleaseNotes(check.artifact.notes) : "";
  const page = check.status === "available" ? releasePageUrl(check.artifact) : "";
  const afterDownload = process.platform === "darwin" ? "后会自动重启"
    : process.platform === "linux" ? `后交给系统安装（需要管理员授权），完成后请重新打开 ${appTitle}`
      : process.platform === "win32" ? `后会打开安装向导并退出 ${appTitle}。请按向导完成安装，再重新打开 ${appTitle}`
        : `，安装后请重新打开 ${appTitle}`;
  const detail = check.status === "available"
    ? `${summary ? `${summary}\n\n` : ""}下载 ${check.artifact.file}（${Math.round(check.artifact.size / 1024 / 1024)} MB）${afterDownload}。`
    : check.status === "current" ? `当前已是最新版本（${check.current}）。`
      : check.status === "skipped" ? `${check.latest ?? "这个版本"} 已被设为「不再提醒」；想升级的话，清空 config.json 里的 updates.skipped_version 再试一次。`
        : check.status === "no-build" ? `发行服务器已发布 ${check.latest ?? "新版本"}，但还没有 ${process.platform}-${process.arch} 的桌面安装包。`
          : `连不上更新服务器${check.reason ? `（${check.reason}）` : ""}，请检查网络后重试。`;
  const options = {
    type: "info",
    title: appTitle,
    message: check.status === "available" ? `${appTitle} ${check.latest} 可以升级（当前 ${check.current}）` : `${appTitle} ${check.current}`,
    detail,
    buttons: check.status === "available"
      ? (page ? ["升级", "稍后", "不再提醒", "完整更新内容"] : ["升级", "稍后", "不再提醒"])
      : ["好"],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  let response = -1;
  for (;;) {
    const answer = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
    response = answer.response;
    // Reading the notes is not a decision about upgrading: open the release
    // page and ask again, so the user does not lose the 升级 button.
    if (response !== 3 || !page) break;
    await shell.openExternal(page);
  }
  if (check.status !== "available") return check;
  if (response === 2) {
    const { config } = await updateModules();
    await config.saveUpdateSettings(botHome(), { skippedVersion: check.artifact.version });
    return { ...check, status: "skipped" };
  }
  if (response !== 0) return { ...check, status: "postponed" };
  return await performInstall(check, settings, win && !win.isDestroyed() ? win.webContents : undefined);
}

ipcMain.handle("luban:updateCheck", async event => {
  if (!trustedSender(event)) throw new Error("Untrusted renderer");
  const check = await offerUpdate({ interactive: true });
  return { ok: true, status: check?.status ?? "unknown", version: check?.latest ?? null };
});
// The renderer banner installs through here so a click ends in a relaunch
// instead of a page that silently keeps running the old bundle. The user has
// already seen the version and its notes in the panel, so this path checks
// silently and installs — asking the same question again with a native dialog
// was the second prompt nobody expected.
ipcMain.handle("luban:updateInstall", async event => {
  if (!trustedSender(event)) throw new Error("Untrusted renderer");
  const settings = updateSettings();
  try {
    const { update } = await updateModules();
    const check = await update.checkForUpdate({
      currentVersion: lubanVersion,
      kind: updateKind,
      url: settings.url,
      skippedVersion: settings.skippedVersion,
    });
    if (check.status !== "available") return { ok: false, status: check.status, version: check.latest ?? null };
    const result = await performInstall(check, settings, event.sender);
    const ok = result.status === "installed" || result.status === "installer-launched";
    return { ok, status: result.status, version: check.artifact.version };
  } catch (error) {
    dialog.showErrorBox("升级失败", String(error && error.message ? error.message : error));
    return { ok: false, status: "error" };
  }
});

for (const method of ["readFile", "saveFile", "listFiles", "searchFiles", "gitChanges", "gitInfo", "gitCommit", "gitPush", "gitDiff", "gitStage", "readPreview", "createEntry", "renameEntry", "copyEntry", "moveEntry", "runCommand", "stopCommand", "startTerminal", "resumeTerminalOutput", "writeTerminal", "resizeTerminal", "stopTerminal"]) {
  ipcMain.handle(`luban:${method}`, (event, input) => {
    const session = trustedSession(event);
    if (!session || !session.workspaceService || session.opening) throw new Error("Untrusted or inactive workspace");
    const result = session.workspaceService[method](input);
    if (method === "saveFile" && result?.path) rememberDesktopFile(session, result.path);
    return result;
  });
}

ipcMain.handle("luban:windowAction", (event, action) => {
  const win = trustedSession(event)?.window;
  if (!win || win.isDestroyed()) return;
  if (action === "minimize") win.minimize();
  if (action === "maximize") {
    if (win.isFullScreen()) win.setFullScreen(false);
    else if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  }
  if (action === "close") win.close();
});

const windowMenus = new WeakMap();
ipcMain.handle("luban:windowMenu", event => {
  const session = trustedSession(event);
  if (!session) return [];
  const menu = buildDesktopMenu(session);
  windowMenus.set(session.window, menu);
  return menu.items.map((item, index) => ({
    label: item.label,
    index,
    items: item.submenu?.items.map((child, childIndex) => ({
      label: child.label, enabled: child.enabled !== false, separator: child.type === "separator",
      path: [childIndex],
      children: child.submenu?.items.map((entry, index) => ({
        label: entry.label, enabled: entry.enabled !== false, path: [childIndex, index],
        detail: entry.sublabel || undefined,
      })),
    })) ?? [],
  }));
});

ipcMain.handle("luban:windowMenuSelect", (event, index, path) => {
  const win = trustedSession(event)?.window;
  if (!win || !Number.isInteger(index) || !Array.isArray(path) ||
      path.length < 1 || path.length > 2 || !path.every(Number.isInteger)) return;
  const top = windowMenus.get(win)?.items[index];
  const child = top?.submenu?.items[path[0]];
  const item = path.length === 2 ? child?.submenu?.items[path[1]] : child;
  if (item?.enabled && item.visible && !item.submenu && item.type !== "separator") item.click(event, win, win.webContents);
});

let recent;
function refreshDesktopMenu(session) {
  if (process.platform === "darwin") Menu.setApplicationMenu(buildDesktopMenu(session));
}
function rememberDesktopFile(session, path) {
  recent?.rememberFile(resolve(session.workspace), path);
  refreshDesktopMenu(focusedSession());
}
function recentFileMenu(session) {
  const root = session?.workspace && resolve(session.workspace);
  const { files, folders } = recent?.list(root, path => recentFileExists(session, path)) ?? { files: [], folders: [] };
  // The name is the label and the folder only a sublabel: a fixed-width submenu
  // used to cut the full path at the same folder on every row.
  const entries = (paths, kind, open) => paths.length ? paths.map(path => {
    const { label, detail } = recentEntry(path, root, kind);
    return { label, sublabel: detail || undefined, click: () => open(path) };
  }) : [{ label: "暂无记录", enabled: false }];
  return [
    { label: "最近打开的文件", submenu: entries(files, "file", path => {
      if (session.opening || resolve(session.workspace) !== root || !recentFileExists(session, path)) return;
      const win = session.window;
      if (win && !win.isDestroyed()) win.webContents.send("luban:openRecentFile", path);
    }) },
    { label: "最近打开的文件夹", submenu: entries(folders, "folder", path => {
      void openFolder(path, session).catch(reportOpenError);
    }) },
  ];
}

function recentFileExists(session, path) {
  try { return statSync(session.workspaceService.absolutePath(path)).isFile(); }
  catch { return false; }
}
ipcMain.handle("luban:rememberRecentFile", (event, path) => {
  const session = trustedSession(event);
  if (session?.workspaceService && !session.opening && recentFileExists(session, path)) rememberDesktopFile(session, path);
});
ipcMain.handle("luban:exportMarkdown", async (event, input) => {
  const session = trustedSession(event);
  if (!session || session.opening || session.exportingMarkdown) throw new Error("工作区不可用，或已有导出正在进行。");
  session.exportingMarkdown = true;
  try { return await require("./markdown-export.cjs").exportMarkdown({ BrowserWindow, dialog }, session.window, input); }
  finally { session.exportingMarkdown = false; }
});
// Formats the preview cannot paint (a PDF the user wants to annotate, a deck to
// edit) still open in the application the OS associates with them.
ipcMain.handle("luban:openPath", async (event, value) => {
  const session = trustedSession(event);
  if (!session || !session.workspaceService || session.opening) throw new Error("Untrusted or inactive workspace");
  const error = await shell.openPath(session.workspaceService.absolutePath(value));
  if (error) throw new Error(error);
  return { ok: true };
});
ipcMain.handle("luban:openExternal", async (event, value) => {
  const session = trustedSession(event);
  if (!session || session.opening) throw new Error("Untrusted or inactive workspace");
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) throw new Error("Only HTTP(S) links are supported");
  const url = new URL(value);
  await shell.openExternal(url.href);
  return { ok: true };
});
// File-tree actions from the renderer. Each one resolves the path through the
// workspace service first, so a crafted IPC message cannot reach outside it.
ipcMain.handle("luban:revealPath", (event, value) => {
  const session = trustedSession(event);
  if (!session || !session.workspaceService || session.opening) throw new Error("Untrusted or inactive workspace");
  shell.showItemInFolder(session.workspaceService.absolutePath(value));
  return { ok: true };
});
ipcMain.handle("luban:copyPath", (event, value) => {
  const session = trustedSession(event);
  if (!session || !session.workspaceService || session.opening) throw new Error("Untrusted or inactive workspace");
  const absolute = session.workspaceService.absolutePath(value);
  clipboard.writeText(absolute);
  return { ok: true, path: absolute };
});
// Copy relative paths and file names: the renderer can compute those, but the
// sandboxed page is not allowed to touch the OS clipboard itself.
ipcMain.handle("luban:copyText", (event, value) => {
  const session = trustedSession(event);
  if (!session || session.opening) throw new Error("Untrusted or inactive workspace");
  if (typeof value !== "string" || !value || value.length > 4096) throw new Error("Invalid clipboard text");
  clipboard.writeText(value);
  return { ok: true };
});
ipcMain.handle("luban:trashEntry", async (event, value) => {
  const session = trustedSession(event);
  if (!session || !session.workspaceService || session.opening) throw new Error("Untrusted or inactive workspace");
  const absolute = session.workspaceService.absolutePath(value);
  const win = session.window;
  const answer = dialog.showMessageBoxSync(win && !win.isDestroyed() ? win : undefined, {
    type: "warning", title: "移到废纸篓", message: `把「${value}」移到废纸篓？`,
    buttons: ["取消", "移到废纸篓"], defaultId: 0, cancelId: 0, noLink: true,
  });
  if (answer !== 1) return { ok: false, canceled: true };
  await shell.trashItem(absolute);
  return { ok: true };
});
// The renderer's own account of what threw. It arrives before the window is
// reloaded, so desktop.log keeps the only explanation of a blank workbench.
ipcMain.handle("luban:rendererError", (event, record) => {
  const session = trustedSession(event);
  if (!session || !record || typeof record !== "object") return { ok: false };
  const text = String(record.text ?? "").slice(0, 800);
  const stack = String(record.stack ?? "").split("\n").slice(0, 6).join(" / ").slice(0, 1200);
  logDesktop(`window ${session.key}: renderer error — ${text}${stack ? ` @ ${stack}` : ""}`);
  return { ok: true };
});
ipcMain.on("luban:setDirty", (event, value) => {
  const session = trustedSession(event);
  const allowed = Boolean(session) && typeof value === "boolean";
  if (allowed) session.dirty = value;
  event.returnValue = allowed;
});
function confirmDiscard(session) {
  if (!session.dirty) return true;
  const win = session.window;
  // A modal prompt parented to a window hidden in the tray never shows up.
  if (win && !win.isDestroyed()) win.show();
  return dialog.showMessageBoxSync(win && !win.isDestroyed() ? win : undefined, {
    type: "warning", title: "未保存的更改", message: "放弃未保存的更改？",
    buttons: ["取消", "放弃更改"], defaultId: 0, cancelId: 0, noLink: true,
  }) === 1;
}
function stopWorkspace(session) {
  session.workspaceService?.dispose();
  session.workspaceService = undefined;
  session.trustedOrigin = undefined;
}
function savedWorkspace() {
  try {
    const path = JSON.parse(readFileSync(join(app.getPath("userData"), "workspace.json"), "utf8")).path;
    return typeof path === "string" && existsSync(path) ? path : undefined;
  } catch { return undefined; }
}
function rememberWorkspace(path) {
  writeFileSync(join(app.getPath("userData"), "workspace.json"), JSON.stringify({ path }));
}
function stopBackend(session) {
  if (petSession === session) { petJob = undefined; petSession = undefined; }
  session.backendAccess = undefined;
  if (!session.backend) return;
  terminate(session.backend);
  session.backend = undefined;
}
/**
 * Terminate politely, then insist. SIGTERM alone left a backend holding its port
 * (and a bot worker holding worker.lock) when it ignored the signal — the next
 * start then failed or reported "stale lock" until the process was killed by
 * hand. SIGKILL is only a backstop, so a cooperative exit still shuts down
 * cleanly and the timer is cleared.
 */
function terminate(child, grace = 2000) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  try { child.kill("SIGTERM"); } catch { return; }
  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }, grace);
  timer.unref?.();
  child.once("exit", () => clearTimeout(timer));
}
function botHome() {
  return process.env.LUBAN_HOME ? resolve(process.env.LUBAN_HOME) : join(homedir(), ".luban");
}
function startBot() {
  if (botChild) return;
  // A worker started by a LaunchAgent or another terminal holds the lock; the
  // pet reports it instead of racing a second worker for the same queue. A lock
  // whose pid is gone is a crash, not an owner: it used to block every restart
  // until the user deleted the file by hand.
  const lock = join(botHome(), "bot", "worker.lock");
  const owner = workerState(botHome());
  if (owner.state === "running") return;
  if (owner.state === "stale") {
    logDesktop(`bot worker.lock 指向已退出的进程 ${owner.pid}，清理后重启`);
    try { rmSync(lock, { recursive: true, force: true }); } catch { return; }
  }
  botError = undefined;
  let errors = "";
  const child = spawn(node, [cli, "bot", "run"], { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
  botChild = child;
  child.stdout.on("data", chunk => { if (/Bot ready/.test(String(chunk))) botError = undefined; });
  child.stderr.on("data", chunk => { errors = (errors + String(chunk)).slice(-1000); });
  child.on("error", error => { errors = `${errors}${error.message}`.slice(-1000); });
  child.on("exit", code => {
    if (botChild === child) botChild = undefined;
    if (quitting || botQuitting || code === 0) return;
    botError = errors.trim() || `bot 退出 (${code})`;
    if (pet && !pet.isDestroyed()) pet.webContents.send("luban:botChanged");
  });
}
function stopBot() {
  if (!botChild) return;
  const child = botChild;
  botChild = undefined;
  terminate(child);
}
/**
 * Ask the per-machine daemon to hold this folder open for the phone.
 *
 * The window's own backend dies with the app, so it must not be the thing the
 * phone depends on. `luban daemon start` is idempotent: the first call starts a
 * detached server, later calls only add the folder to the project list.
 */
function ensureDaemonFor(workspace) {
  try {
    const child = spawn(node, [cli, "daemon", "start", workspace], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env },
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // A missing phone link must never stop a desktop window from opening.
  }
}
function startBackend(session, workspace) {
  return new Promise((resolveStart, rejectStart) => {
    const token = randomBytes(32).toString("base64url");
    // The window talks to a loopback-only backend, and --parent-pid makes it die
    // with the app. The relay slot belongs to the daemon instead (see
    // ensureDaemonFor): one device can only hold one slot, and the phone must
    // keep reaching this machine after the app is closed.
    const args = [cli, "web", workspace, "--host", "127.0.0.1", "--port", "0", "--no-mesh",
      "--parent-pid", String(process.pid)];
    const child = spawn(node, args, {
      env: {
        ...process.env,
        LUBAN_UPDATE_KIND: updateKind,
        LUBAN_WEB_TOKEN: token,
        ...(glowUrl ? { LUBAN_GLOW_URL: glowUrl, LUBAN_GLOW_TOKEN: glowToken } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    session.backend = child;
    let output = "";
    let errors = "";
    let settled = false;
    const timer = setTimeout(() => finish(new Error(`启动本地服务超时：${errors.slice(-500)}`)), 20000);
    function finish(error, url) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { terminate(child); rejectStart(error); }
      else resolveStart({ url, token });
    }
    child.stdout.on("data", chunk => {
      output += String(chunk);
      const match = /^luban web (http:\/\/127\.0\.0\.1:\d+\/)$/m.exec(output);
      if (match) finish(undefined, match[1]);
      if (output.length > 8192) output = output.slice(-4096);
    });
    child.stderr.on("data", chunk => { errors = (errors + String(chunk)).slice(-4000); });
    child.on("error", error => finish(error));
    child.on("exit", code => {
      if (!settled) finish(new Error(`本地服务退出 (${code})：${errors.slice(-500)}`));
      else if (session.backend === child && session.window && !session.window.isDestroyed()) {
        stopWorkspace(session);
        stopBackend(session);
        showSession(session);
        dialog.showMessageBox(session.window, { type: "error", title: "luban", message: "桌面服务已停止", detail: errors.slice(-500) || `退出码 ${code}` });
      }
    });
  });
}
async function chooseWorkspace(session) {
  const win = session && session.window && !session.window.isDestroyed() ? session.window : undefined;
  const options = { title: "选择项目文件夹", defaultPath: session?.workspace || savedWorkspace() || homedir(), properties: ["openDirectory"] };
  // The tray can ask for a folder while every window is hidden behind it.
  if (win) win.show();
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  return result.canceled ? undefined : result.filePaths[0];
}
/** Ask for a name and location, then create the folder. Returns undefined when
 * the user cancels; the caller decides which window opens the new root. */
async function createWorkspaceFolder(session) {
  const win = session && session.window && !session.window.isDestroyed() ? session.window : undefined;
  if (win) win.show();
  return chooseNewWorkspace(dialog, win, session?.workspace || savedWorkspace() || homedir());
}
function reportOpenError(error) {
  dialog.showErrorBox("无法打开项目", error instanceof Error ? error.message : String(error));
}
/**
 * Opening another folder while a project is already on screen is ambiguous, so
 * the user picks: a second window (the current project keeps running) or this
 * window (its project is replaced). Returns "window", "switch" or "cancel".
 */
async function askOpenMode(session, workspace) {
  if (!session?.workspace) return "switch";
  const options = {
    type: "question", title: "打开项目", message: `打开「${basename(workspace)}」`,
    detail: `当前窗口打开的是「${basename(session.workspace)}」。新窗口打开可以让它继续运行；在当前窗口打开会关掉它的后端并换成新文件夹。`,
    buttons: OPEN_MODE_BUTTONS, defaultId: 0, cancelId: 2, noLink: true,
  };
  const win = session.window && !session.window.isDestroyed() ? session.window : undefined;
  const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return openModeFromResponse(response);
}
function findWindowFor(workspace, requireWorkbench = false) {
  const target = resolve(workspace);
  return liveSessions().find(session => session.workspace && resolve(session.workspace) === target &&
    !session.opening && (!requireWorkbench || session.workbench));
}
// The window's own project dropdown is disabled in desktop mode (the backend is
// pinned to one root), so the renderer needs a way to reach the same folder
// picker and workspace creator as the File menu instead of making the native
// menu the only path.
ipcMain.handle("luban:createWorkspace", event => pickAndOpenWorkspace(event, true));
ipcMain.handle("luban:openWorkspace", event => pickAndOpenWorkspace(event));
// The composer's 工作区 dropdown names a project the server already registered.
// The renderer resolves that name to a folder and asks for the root directly:
// a desktop window serves exactly one root (the tree, the editor's reads and the
// agent all resolve inside it), so picking another workspace has to move the
// window — switching only the server's project label left every file the editor
// tried to read inside the old folder, which is why clicking a file showed
// nothing. Moving the window is ambiguous in the same way 文件 → 打开项目文件夹 is,
// so this path asks the same question instead of guessing: it used to replace
// the window when the folder was closed elsewhere and to jump to the other
// window when it was open, which made one click do two different things.
ipcMain.handle("luban:openWorkspacePath", (event, target) => openWorkspaceAt(event, target));
async function openWorkspaceAt(event, target) {
  const session = trustedSession(event);
  if (!session || session.opening || petSubmitting) throw new Error("当前无法切换工作区");
  const workspace = typeof target === "string" && target.trim() ? resolve(target.trim()) : "";
  if (!workspace) throw new Error("工作区路径无效");
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) throw new Error(`文件夹不存在：${workspace}`);
  if (session.workspace && resolve(session.workspace) === workspace) return { path: workspace, same: true };
  const mode = await askOpenMode(session, workspace);
  if (mode === "cancel") return { canceled: true };
  // A new window is the point of that answer, so a folder that is already open
  // elsewhere gets its own window too instead of focusing the old one.
  if (mode === "window") {
    setImmediate(() => { openWorkspaceWindow(workspace).catch(reportOpenError); });
    return { path: workspace, mode };
  }
  // Reply first: switching replaces this document, so a later reply would be
  // dropped together with the renderer waiting for it.
  setImmediate(() => { loadInSession(session, workspace).catch(reportOpenError); });
  return { path: workspace, mode };
}
async function pickAndOpenWorkspace(event, create = false) {
  const session = trustedSession(event);
  if (!session || session.opening || petSubmitting) throw new Error("当前无法切换工作区");
  const target = create ? await createWorkspaceFolder(session) : await chooseWorkspace(session);
  if (!target) return { canceled: true };
  const mode = await askOpenMode(session, target);
  if (mode === "cancel") return { canceled: true };
  // Reply first: switching replaces this document, so a later reply would be
  // dropped with the renderer that is waiting for it.
  setImmediate(() => {
    (mode === "switch" ? loadInSession(session, target) : openWorkspaceWindow(target)).catch(reportOpenError);
  });
  return { path: target, mode };
}
// The multi-window path: the current project keeps running in its own window.
ipcMain.handle("luban:openWorkspaceWindow", async event => {
  const session = trustedSession(event);
  if (!session || petSubmitting) throw new Error("当前无法打开窗口");
  const target = await chooseWorkspace(session);
  if (!target) return { canceled: true };
  // A new window is the point of this action, so a folder that is already open
  // elsewhere gets its own window too instead of silently focusing the old one.
  setImmediate(() => { openWorkspaceWindow(target).catch(reportOpenError); });
  return { path: target };
});
function installWindowGuards(session) {
  const win = session.window;
  // Electron normally replaces BrowserWindow's title with the renderer's <title>
  // after navigation. All desktop windows load the same generic HTML title, which
  // makes macOS's Dock/window list impossible to distinguish. Keep the project
  // and this window's stable session number as the native title instead.
  win.webContents.on("page-title-updated", event => {
    event.preventDefault();
    setWorkspaceWindowTitle(session);
  });
  win.once("ready-to-show", () => win.show());
  win.on("focus", () => { lastSession = session; updateTray(); refreshDesktopMenu(session); });
  // Closing hides the window: its backend keeps running and the tray icon
  // reopens it. Without a usable tray the close stays a real one. A full-screen
  // window must leave full screen first, or its Space stays occupied and black.
  win.on('close', event => { if (!quitting && tray && !tray.isDestroyed()) { event.preventDefault(); hideForTray(win); } });
  win.on("closed", () => {
    // The webContents is already gone here, so the id was captured at creation.
    if (session.webContentsId) sessions.delete(session.webContentsId);
    session.webContentsId = undefined;
    session.window = undefined;
    session.livenessWatch?.stop();
    if (session.livenessTimer) { clearInterval(session.livenessTimer); session.livenessTimer = undefined; }
    session.dirty = false;
    // A crash rebuild destroys the window on purpose: the backend and the
    // workspace service have to survive it, or the new window opens empty and
    // the running conversation is gone.
    if (session.recovering) { updateTray(); return; }
    stopWorkspace(session);
    stopBackend(session);
    if (lastSession === session) lastSession = undefined;
    updateTray();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-prevent-unload", event => {
    if (session.approvedUnload || confirmDiscard(session)) {
      session.dirty = false;
      event.preventDefault(); // Electron: allow unloading despite renderer's veto.
    }
  });
  for (const name of ["will-navigate", "will-redirect"]) {
    win.webContents.on(name, (event, target) => {
      try { if (new URL(target).origin !== session.trustedOrigin) event.preventDefault(); }
      catch { event.preventDefault(); }
    });
  }
  win.webContents.on("did-frame-navigate", (_event, url, _code, _status, isMainFrame) => {
    if (!isMainFrame) return;
    // Only a committed navigation replaces the service; canceled reloads keep it.
    session.workspaceService?.dispose();
    session.workspaceService = undefined;
    session.dirty = false;
    session.approvedUnload = false;
    if (session.trustedOrigin && new URL(url).origin === session.trustedOrigin) {
      session.workbench = new URL(url).searchParams.has("workbench");
      session.workspaceService = createWorkspace(session.workspace, event => emitCommand(session, event));
    }
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    session.dirty = false;
    reportCrash(session, "renderer", `${details?.reason ?? "gone"} (exit ${details?.exitCode ?? "?"})`);
  });
  startLivenessWatch(session);
}
/**
 * A renderer that stops answering looks the same as a dead one from the
 * outside: frozen window, no repaint. Chromium's own `unresponsive` event only
 * fires for a window it considers interactive, so the main process pings its own
 * renderer instead, checking workbench DOM as well as JS responsiveness.
 * React can unmount the UI while JS still answers. Backend state survives a
 * rebuild; unsaved renderer-only edits may not.
 */
function startLivenessWatch(session) {
  if (session.livenessTimer) clearInterval(session.livenessTimer);
  session.livenessWatch?.stop();
  const watchedWindow = session.window;
  const watch = createRendererWatch({
    probe: () => watchedWindow.webContents.executeJavaScript(HEALTH_PROBE, true),
    // A blank window used to be logged as "DOM is missing" and nothing else: the
    // exception that removed it lived in the renderer console, which a packaged
    // app never shows. Ask the page what it threw before rebuilding it.
    recover: async detail => {
      if (session.window === watchedWindow && !quitting && !session.opening && !session.rebuilding) {
        reportCrash(session, "unresponsive", `${detail}${await healthDiagnostic(watchedWindow)}`);
      }
    },
  });
  session.livenessWatch = watch;
  const timer = setInterval(() => {
    const win = session.window;
    if (quitting || session.rebuilding || session.opening || !win || win.isDestroyed() || win.webContents.isLoadingMainFrame()) return;
    // Sample the renderer's working set here: Chromium's crash reason is the
    // same string for every kind of death, so the memory right before it died
    // is what tells "the page blew up" apart from "the machine ran out".
    session.rendererRss = rendererRss(win);
    watch.tick();
  }, 5000);
  timer.unref?.();
  session.livenessTimer = timer;
}
/** The renderer's last errors, appended to a crash line so desktop.log explains it. */
async function healthDiagnostic(win) {
  try {
    if (!win || win.isDestroyed()) return "";
    const raw = await win.webContents.executeJavaScript(HEALTH_DIAGNOSTIC, true);
    const parsed = JSON.parse(raw ?? "{}");
    const last = parsed && parsed.last;
    if (!last) return parsed && parsed.note ? ` [${parsed.note}]` : "";
    return ` [渲染错误 ${last.text}${last.stack ? ` @ ${String(last.stack).split("\n").slice(1, 4).join(" / ")}` : ""}]`;
  } catch { return ""; }
}
/** Working set of this window's renderer, in MB; 0 when it cannot be read. */
function rendererRss(win) {
  try {
    if (!win || win.isDestroyed()) return 0;
    const pid = win.webContents.getOSProcessId();
    const metric = app.getAppMetrics().find(entry => entry.pid === pid);
    const kb = metric && metric.memory ? metric.memory.workingSetSize : 0;
    return kb > 0 ? Math.round(kb / 1024) : 0;
  } catch { return 0; }
}
/** One crash, routed through the policy that decides between rebuild and restart. */
function reportCrash(session, kind, detail) {
  if (quitting) return;
  const action = kind === "unresponsive" ? recovery.unresponsive(session.key) : recovery.rendererGone(session.key);
  const rss = session.rendererRss ? ` [rss ${session.rendererRss}MB]` : "";
  logDesktop(`window ${session.key}: ${kind} gone — ${detail}${rss} (${recovery.count(session.key, kind)} in 5 min) → ${action}`);
  if (action === "relaunch-app") { relaunchApp(); return; }
  // Destroying the window from inside its own crash handler is not safe, so the
  // rebuild runs on the next turn of the loop.
  setTimeout(() => { void rebuildWindow(session, `${kind} gone`); }, 0);
}
/**
 * The "close it and open it again" the user had to do by hand: build a new
 * BrowserWindow around the same backend, workspace service and token.
 */
async function rebuildWindow(session, reason) {
  if (quitting || session.rebuilding || session.opening) return;
  session.rebuilding = true;
  session.recovering = true;
  try {
    const access = session.backendAccess;
    const old = session.window;
    // A rebuild is a repair nobody asked for. It has to come back where it was,
    // the same size, and never in front of another application: restoring
    // visibility/focus and the bounds is what stops a crash loop from looking
    // like the workbench jumping to the foreground with the same pixels.
    const alive = Boolean(old && !old.isDestroyed());
    const wasVisible = alive && old.isVisible();
    const wasFocused = alive && old.isFocused();
    const wasMaximized = alive && old.isMaximized();
    const bounds = alive ? old.getBounds() : undefined;
    if (alive) old.destroy();
    session.window = undefined;
    if (!access || !session.workspaceService) {
      // Nothing worth restoring in place (the window died before its project
      // loaded): reopen the last project the ordinary way.
      session.recovering = false;
      if (lastSession === session) lastSession = undefined;
      logDesktop(`window ${session.key}: no live backend, reopening the last project after ${reason}`);
      session.rebuilding = false;
      await openWorkspaceWindow(savedWorkspace() || homedir());
      return;
    }
    const win = ensureWindow(session);
    if (bounds) win.setBounds(bounds);
    if (wasMaximized) win.maximize();
    setWorkspaceWindowTitle(session);
    updateTray();
    session.approvedUnload = true;
    await win.loadURL(desktopURL(session));
    // showInactive keeps the keyboard in whatever the operator switched to;
    // focus() only runs because this window already had it.
    if (wasVisible) {
      win.showInactive();
      if (wasFocused) win.focus();
    }
    logDesktop(`window ${session.key}: rebuilt after ${reason} (visible ${wasVisible}, focused ${wasFocused}${bounds ? `, ${bounds.width}x${bounds.height}` : ""})`);
  } catch (error) {
    logDesktop(`window ${session.key}: rebuild failed — ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    session.approvedUnload = false;
    session.recovering = false;
    session.rebuilding = false;
  }
}
/** Restart the whole app, optionally with hardware acceleration turned off. */
function relaunchApp({ withoutGpu = false } = {}) {
  if (quitting) return;
  quitting = true;
  try {
    if (withoutGpu && noGpuFlag) writeFileSync(noGpuFlag, new Date().toISOString());
    logDesktop(withoutGpu ? "restart without hardware acceleration" : "restart after repeated renderer crashes");
  } catch { /* the restart matters more than the note about it */ }
  app.relaunch();
  app.exit(0);
}
function setWorkspaceWindowTitle(session) {
  const win = session.window;
  if (!win || win.isDestroyed()) return;
  const project = session.workspace ? basename(session.workspace) : "Workspace";
  win.setTitle(`${appTitle} · ${project} — 窗口 ${session.key}`);
}
function ensureWindow(session) {
  if (session.window && !session.window.isDestroyed()) return session.window;
  const win = new BrowserWindow({
    width: 1500, height: 950, minWidth: 920, minHeight: 620,
    show: false, frame: false, roundedCorners: true, backgroundColor: "#050607",
    icon: appIcon,
    // plugins:true is what enables Chromium's bundled PDF viewer for the
    // luban-media:// embed, so a PDF preview needs no external application.
    // Cookies are host-scoped, not port-scoped: sharing Electron's default
    // session lets a second loopback backend overwrite the first one's token.
    // A private, in-memory partition keeps lazy imports, fetch and SSE attached
    // to this window's backend, without persisting credentials between launches.
    webPreferences: {
      partition: `luban-workspace-${session.key}`, nodeIntegration: false, contextIsolation: true, sandbox: true, plugins: true,
      preload: join(__dirname, "preload.cjs"), additionalArguments: dsh ? ["--luban-desktop-dsh"] : [],
    },
  });
  if (process.platform !== "darwin") win.setMenuBarVisibility(false);
  // Electron ships no context menu, so right-clicking a selection in the editor
  // did nothing at all: copy/cut/delete were keyboard-only. Build the editing
  // menu from what the page reports for this click — the roles act on the
  // window's focused element, so they work in the editor, the find box and the
  // composer alike.
  win.webContents.on("context-menu", (_event, params) => {
    const entries = editMenuEntries(params);
    if (!entries.length) return;
    const menu = new Menu();
    for (const entry of entries) {
      menu.append(entry.type === "separator"
        ? new MenuItem({ type: "separator" })
        : new MenuItem({ label: entry.label, role: entry.role, enabled: entry.enabled }));
    }
    menu.popup({ window: win });
  });
  session.window = win;
  // Protocol handlers are session-scoped. These windows deliberately use private
  // partitions, so registering on Electron's default protocol does not reach
  // PDF embeds (or any other workspace media) in this window.
  // A rebuilt window reuses this window's partition, which already carries the
  // handler from the window that crashed: registering twice throws and would
  // abort the rebuild, leaving the black board in place.
  try { win.webContents.session.protocol.unhandle(MEDIA_SCHEME); } catch { /* first window for this partition */ }
  win.webContents.session.protocol.handle(MEDIA_SCHEME, request => {
    if (!session.workspaceService) return new Response("工作区尚未就绪", { status: 503 });
    try { return mediaResponse(session.workspaceService, request); }
    catch (error) { return new Response(error instanceof Error ? error.message : String(error), { status: 500 }); }
  });
  // Keep credentials in the main process, independent of expiring/lost cookies.
  // Read current access per request so project switches rotate the credential.
  win.webContents.session.webRequest.onBeforeSendHeaders((details, callback) => {
    const access = session.backendAccess;
    const headers = { ...details.requestHeaders };
    if (access && new URL(details.url).origin === new URL(access.url).origin) {
      headers["x-luban-token"] = access.token;
    }
    callback({ requestHeaders: headers });
  });
  session.webContentsId = win.webContents.id;
  sessions.set(session.webContentsId, session);
  installWindowGuards(session);
  return win;
}
/** Load a project into one window, replacing whatever that window showed. */
async function loadInSession(session, workspace) {
  if (session.opening) return;
  if (!confirmDiscard(session)) throw new Error("已取消：这个窗口有未保存的更改");
  const hadWorkspace = Boolean(session.workspace);
  session.opening = true;
  try {
    // Validate the new root before disturbing the old workspace.
    const nextWorkspace = createWorkspace(workspace, event => emitCommand(session, event));
    stopWorkspace(session);
    stopBackend(session);
    session.workspaceService = nextWorkspace;
    session.workspace = workspace;
    // Let Chromium start its hidden renderer while the Node child boots.
    // Navigate only after the window has its own authenticated backend.
    const win = ensureWindow(session);
    const { url, token } = await startBackend(session, workspace);
    if (win.isDestroyed()) { stopBackend(session); return; }
    session.backendAccess = { url, token };
    session.trustedOrigin = new URL(url).origin;
    rememberWorkspace(workspace);
    setWorkspaceWindowTitle(session);
    updateTray();
    session.approvedUnload = true;
    await win.loadURL(desktopURL(session));
    recent?.rememberFolder(resolve(workspace));
    refreshDesktopMenu(focusedSession() ?? session);
    win.show();
  } catch (error) {
    stopWorkspace(session);
    stopBackend(session);
    // A window that never showed a project should not linger empty.
    if (!hadWorkspace && session.window && !session.window.isDestroyed()) session.window.destroy();
    throw error;
  } finally {
    session.opening = false;
    session.approvedUnload = false;
  }
}
/** Open a project in a brand new window and focus it. */
async function openWorkspaceWindow(workspace, workbench) {
  const session = createSession(workbench);
  try {
    await loadInSession(session, workspace);
    // Don't compete with the first window for CPU and disk, or launch the
    // phone daemon for a folder that failed to open.
    if (session.backendAccess && !process.env.LUBAN_NO_DAEMON) ensureDaemonFor(workspace);
  } catch (error) {
    if (session.webContentsId) sessions.delete(session.webContentsId);
    if (!liveSessions().length) throw error;
    reportOpenError(error);
  }
  showSession(session);
  return session;
}
/**
 * 文件 → 打开项目文件夹: reuse a window that already shows this folder, otherwise
 * open a second window so the current project keeps running.
 */
async function newWindow() {
  const source = focusedSession();
  return openWorkspaceWindow(source?.workspace || savedWorkspace() || homedir());
}
async function openFolder(workspace, source = focusedSession()) {
  const mode = await askOpenMode(source, workspace);
  if (mode === "cancel") return;
  if (mode === "switch") { await loadInSession(source ?? createSession(), workspace); return; }
  await openWorkspaceWindow(workspace);
}
/** The media scheme is shared by every window, so the URL names its backend. */
function mediaSession(request) {
  try {
    const port = new URL(request.url).searchParams.get("port");
    if (port) {
      const owner = [...sessions.values()].find(session => {
        try { return session.backendAccess && new URL(session.backendAccess.url).port === port; }
        catch { return false; }
      });
      if (owner) return owner;
    }
  } catch { /* A malformed URL falls through to the focused window. */ }
  return focusedSession();
}
function folderFromArgs(argv, cwd = process.cwd()) {
  return argv.slice(1)
    .filter(value => !value.startsWith("-"))
    .map(value => resolve(cwd, value))
    .filter(value => value !== resolve(app.getAppPath()) && existsSync(value) && statSync(value).isDirectory())
    .at(-1);
}
// Keep one main process per Electron profile, even with windows in the tray.
if (!app.requestSingleInstanceLock()) {
  console.info(`${appTitle} 已在运行，已将启动请求转交给现有实例。`);
  app.quit();
  return;
}
app.on("second-instance", (_event, argv, cwd) => {
  const workbench = argv.includes("--workbench");
  const folder = folderFromArgs(argv, cwd) || (workbench ? focusedSession()?.workspace || savedWorkspace() || homedir() : undefined);
  if (!folder) { showMain(); return; }
  if (showSession(findWindowFor(folder, workbench))) return;
  // Don't navigate a live chat away from its unsent draft.
  if (workbench) void openWorkspaceWindow(folder, true).catch(reportOpenError);
  else void openFolder(folder).catch(reportOpenError);
});
function buildDesktopMenu(session) {
  const aboutItem = {
    label: `关于 ${appTitle}`,
    click: () => dialog.showMessageBox({
      type: "info", title: `关于 ${appTitle}`, message: appTitle, detail: `版本 v${lubanVersion}`,
      icon: appIcon,
    }),
  };
  return Menu.buildFromTemplate([
    ...(process.platform === "darwin" ? [{ label: appTitle, submenu: [
      aboutItem,
      { type: "separator" }, { role: "services" }, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" },
      { type: "separator" }, { role: "quit", label: `退出 ${appTitle}` },
    ] }] : []),
    { label: "文件", submenu: [
      { label: "打开项目文件夹…", accelerator: "CmdOrCtrl+O", click: async () => { const path = await chooseWorkspace(focusedSession()); if (path) await openFolder(path).catch(reportOpenError); } },
      { label: "新建工作区…", click: async () => { const path = await createWorkspaceFolder(focusedSession()); if (path) await openFolder(path).catch(reportOpenError); } },
      ...recentFileMenu(session),
      { type: "separator" },
      { label: "新建窗口", accelerator: "CmdOrCtrl+Shift+N", click: () => { void newWindow().catch(reportOpenError); } },
      { label: "隐藏到托盘", click: () => { const session = focusedSession(); if (session?.window) hideForTray(session.window); } },
      { type: "separator" }, { role: "quit", label: "退出" },
    ] },
    { label: "编辑", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
    ...(process.platform !== "darwin" ? [{ label: "帮助", submenu: [
      aboutItem,
    ] }] : []),
    { label: "视图", submenu: [{ label: "检查更新…", click: () => { void offerUpdate({ interactive: true }); } }, { type: "separator" }, { label: '显示桌宠', click: createPet }, { label: "停止电脑操控", click: () => { void stopComputerControl(); } }, { label: '打开主界面', click: showMain }, { role: "reload", label: "重新加载" }, { role: "togglefullscreen", label: "全屏" }] },
  ]);
}
app.whenReady().then(async () => {
  app.setName(appTitle);
  recent = require("./recent.cjs").createRecent(join(app.getPath("userData"), "recent.json"));
  // Create the tray before the workspace opens so an unopenable project still
  // has a visible way out (退出 luban) instead of an invisible process.
  createTray();
  protocol.handle(MEDIA_SCHEME, request => {
    try {
      const session = mediaSession(request);
      if (!session?.workspaceService) return new Response("工作区尚未就绪", { status: 503 });
      return mediaResponse(session.workspaceService, request);
    }
    catch (error) { return new Response(error instanceof Error ? error.message : String(error), { status: 500 }); }
  });
  Menu.setApplicationMenu(buildDesktopMenu());
  startGlowServer();
  await openWorkspaceWindow(folderFromArgs(process.argv) || savedWorkspace() || homedir());
  // Startup detection belongs to the window: the status-bar update dock asks
  // `/api/update` as soon as it mounts and opens itself once per version, so a
  // native dialog here would be the second prompt for the same release. The
  // menu item keeps the interactive path (`offerUpdate({ interactive: true })`).
  if (liveSessions().some(session => session.backendAccess)) { startBot(); if (petPreference()) createPet(); }
}).catch(error => { dialog.showErrorBox("luban", String(error)); app.quit(); });
// before-quit may be canceled by a dirty window; keep its backend alive.
app.on('before-quit', event => {
  quitting = true;
  if (!botChild || botQuitting) return;
  // Let the worker abort its turn and release worker.lock before the app exits,
  // otherwise the next start sees a stale lock left by us.
  event.preventDefault();
  botQuitting = true;
  const child = botChild;
  const finish = () => { botChild = undefined; app.quit(); };
  const timer = setTimeout(finish, 4000);
  // SIGTERM lets the worker abort its turn; SIGKILL is the backstop when it is
  // wedged, so quitting never waits on a process that ignores the signal.
  const force = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 3000);
  child.once('exit', () => { clearTimeout(timer); clearTimeout(force); finish(); });
  child.kill('SIGTERM');
});
app.on("activate", showMain);
// A GPU process that dies takes the compositor with it: every window keeps
// painting its background colour and reloads do not repair the surface. Rebuild
// the windows once; the second GPU crash restarts the app without acceleration.
app.on("child-process-gone", (_event, details) => {
  if (quitting || details?.type !== "GPU") return;
  const action = recovery.gpuGone();
  logDesktop(`gpu process gone — ${details.reason ?? "unknown"} (exit ${details.exitCode ?? "?"}) → ${action}`);
  if (action === "relaunch-without-gpu") { relaunchApp({ withoutGpu: true }); return; }
  for (const session of sessions.values()) {
    if (!session.window || session.window.isDestroyed()) continue;
    setTimeout(() => { void rebuildWindow(session, "gpu process gone"); }, 200);
  }
});
app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  if (glowServer) { glowServer.close(); glowServer = undefined; }
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = undefined;
  stopBot();
  for (const session of sessions.values()) { stopWorkspace(session); stopBackend(session); }
  sessions.clear();
});
// The tray keeps luban (and the bot worker) alive with no window; a close
// without a usable tray still quits, since nothing could reopen the app.
app.on("window-all-closed", () => { if (!tray || tray.isDestroyed()) app.quit(); });
