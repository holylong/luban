/**
 * Creator — the standalone, always-resident creator app.
 *
 * It is deliberately *not* the workbench: no project, no editor, no browser
 * preview. It owns one thing — the durable task queue in ~/.luban/bot — and a
 * menu-bar entry that pops its window. The serial worker behind the queue is a
 * separate process (`luban bot run`), so this app can be closed, restarted or
 * crashed without losing a running task.
 *
 *   npm run build && npm run creator
 */
const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, shell } = require("electron");
const { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } = require("node:fs");
const { dirname, isAbsolute, join, resolve } = require("node:path");

const { randomUUID } = require("node:crypto");
const { pathToFileURL } = require("node:url");

const bot = require("./bot.cjs");
const { DriveBridge, rememberApproval } = require("./drive.cjs");
const { installVoice } = require("./voice-host.cjs");
const { installProgress } = require("./progress.cjs");

const soulApp = require("./package.json").name === "luban-soul";
const appTitle = soulApp ? "Soul" : "Creator";
process.env.LUBAN_UPDATE_KIND = soulApp ? "soul" : "creator";
if (process.platform === "win32") app.setAppUserModelId(`com.luban.${process.env.LUBAN_UPDATE_KIND}`);

const home = bot.homeDir();
const dataDirectory = join(home, "bot");
/** `--smoke <png>`: render one window, save a screenshot, exit. */
const smokeIndex = process.argv.indexOf("--smoke");
const smokePath = smokeIndex > 0 ? process.argv[smokeIndex + 1] : undefined;

let win;
let tray;
let quitting = false;
let drive;
let progress;
let closeVoice;
let voiceActive = false;
let identityName = () => "造物主";
/** Persisted 电脑操控 switch and standing 允许 list: the window may be closed and reopened mid-session. */
let settings = { computer: false, autoApprove: false, allowed: [], conversations: [] };
let driveIsTask = false;
/** Approval ids still on screen, so a 允许 can be remembered by tool name. */
const pendingApprovals = new Map();

function webUi() {
  return join(dirname(bot.cliPath()), "web-ui");
}

function snapshot() {
  return {
    home,
    name: identityName(),
    policy: bot.policyPath(home),
    data: dataDirectory,
    now: Date.now(),
    worker: bot.workerStatus(home),
    tasks: bot.listTasks(home),
    requests: bot.permissionRequests(home),
  };
}

function settingsPath() {
  return join(home, "creator.json");
}

function loadSettings() {
  try {
    const stored = JSON.parse(readFileSync(settingsPath(), "utf8"));
    settings = {
      computer: stored?.computer === true && !existsSync(join(home, "computer", "stop")),
      autoApprove: stored?.autoApprove === true,
      conversations: Array.isArray(stored?.conversations) ? stored.conversations.filter(row =>
        typeof row?.id === "string" && /^[0-9a-zA-Z-]{6,64}$/u.test(row.id) && typeof row.workspace === "string").slice(0, 50) : [],
      reasoningEfforts: stored?.reasoningEfforts && typeof stored.reasoningEfforts === "object" ? stored.reasoningEfforts : {},
      model: typeof stored?.model === "string" ? stored.model : undefined,
      allowed: Array.isArray(stored?.allowed) ? stored.allowed.filter(name => typeof name === "string" && name) : [],
    };
  } catch { settings = { computer: false, autoApprove: false, allowed: [], conversations: [] }; }
  return settings;
}

function saveSettings() {
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(settingsPath(), JSON.stringify(settings, null, 2), { mode: 0o600 });
    return true;
  } catch { return false; }
}

function setAutoApprove(enabled) {
  const previous = settings;
  settings = { ...settings, autoApprove: enabled === true };
  const saved = saveSettings();
  if (!saved && settings.autoApprove) {
    settings = previous;
    throw new Error("无法保存设置，未开启自动执行");
  }
  drive?.setAutoApprove(settings.autoApprove);
  send("creator:settings", settings);
  refreshTray();
  if (!saved) throw new Error("本次已关闭自动执行，无法保存设置，重启后请检查开关");
  return settings;
}

/**
 * Screenshots come back as paths; the renderer is sandboxed and cannot read
 * files, so the thumbnail is inlined here. 520px wide is enough to recognise a
 * window and small enough not to bloat every event.
 */
function thumbnail(path) {
  try {
    const image = nativeImage.createFromPath(path);
    if (image.isEmpty()) return undefined;
    const size = image.getSize();
    const width = Math.min(520, size.width || 520);
    const resized = width < size.width ? image.resize({ width }) : image;
    return `data:image/png;base64,${resized.toPNG().toString("base64")}`;
  } catch { return undefined; }
}

/** The child's stderr, kept beside the queue so a failed turn can be read later. */
function logPath() {
  return join(dataDirectory, "drive.log");
}

function appendLog(line) {
  try {
    mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    const path = logPath();
    const size = existsSync(path) ? require("node:fs").statSync(path).size : 0;
    if (size > 2 * 1024 * 1024) writeFileSync(path, "", { mode: 0o600 });
    require("node:fs").appendFileSync(path, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch { /* logging must never take the turn down */ }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function ensureDrive() {
  if (drive) return drive;
  drive = new DriveBridge({
    onEvent: event => {
      // A failed grant must not silently become permission on the next launch.
      if (event.type === "ready" && settings.computer && !event.computer?.enabled) {
        settings = { ...settings, computer: false };
        saveSettings();
      }
      // The session reports paths relative to its workspace; the window's own
      // cwd is elsewhere, and a relative path there is simply a missing file.
      const shotPath = event.screenshot
        ? (isAbsolute(event.screenshot) ? event.screenshot : resolve(drive.workspace || home, event.screenshot))
        : "";
      const forwarded = event.type === "tool-result" && shotPath
        ? { ...event, image: thumbnail(shotPath) }
        : event;
      // A 允许 answers this prompt and every later one for the same tool: the
      // window records the tool name, and the next session starts with it.
      if (event.type === "approval" && event.id && !event.voice && !event.manualOnly) pendingApprovals.set(event.id, event.tool);
      if (event.type === "approval-settled" && event.id) {
        const tool = pendingApprovals.get(event.id);
        pendingApprovals.delete(event.id);
        if (tool && !event.automatic) {
          const next = rememberApproval(settings.allowed, tool, event.allow === true);
          if (next.join(",") !== settings.allowed.join(",")) {
            settings = { ...settings, allowed: next };
            saveSettings();
            send("creator:settings", settings);
          }
        }
      }
      if (event.type === "session" && !driveIsTask) {
        const row = { id: event.id, workspace: drive.workspace || home };
        settings = { ...settings, conversations: [row, ...settings.conversations.filter(item => item.id !== row.id)].slice(0, 50) };
        saveSettings();
      }
      if (event.type === "exit") pendingApprovals.clear();
      send("creator:drive-event", forwarded);
      progress?.onEvent(event);
    },
    onLog: line => { if (line) { appendLog(line); send("creator:drive-log", line); } },
  });
  return drive;
}

function createWindow() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return win;
  }
  const page = join(webUi(), "creator.html");
  win = new BrowserWindow({
    width: 980, height: 700, minWidth: 760, minHeight: 520,
    show: false, backgroundColor: "#ffffff", title: appTitle,
    icon: creatorIcon(36),
    // A popover, not a document window: the traffic lights sit in the header row.
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      preload: join(__dirname, "preload.cjs"),
    },
  });
  if (soulApp) win.on("page-title-updated", event => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", event => event.preventDefault());
  win.webContents.on("render-process-gone", () => closeVoice?.());
  win.webContents.on("did-start-loading", () => closeVoice?.());
  for (const event of ["focus", "blur", "hide", "minimize"]) win.on(event, () => progress?.sync());
  win.on("closed", () => closeVoice?.());
  // Closing the window hides the app: the tray is the resident surface.
  win.on("close", event => {
    if (quitting || !tray || tray.isDestroyed()) return;
    event.preventDefault();
    win.hide();
  });
  if (!existsSync(page)) {
    void dialog.showMessageBox({ message: "缺少界面文件", detail: `${page}\n\n先执行 npm run build`, buttons: ["好"] });
  }
  void win.loadFile(page);
  win.once("ready-to-show", () => { if (!smokePath) win.show(); });
  return win;
}

function toggleWindow() {
  if (win && !win.isDestroyed() && win.isVisible()) win.hide();
  else createWindow();
}

function creatorIcon(size) {
  const assets = join(__dirname, "assets");
  const file = join(assets, size === 18 ? "tray.png" : "tray@2x.png");
  // Linux's StatusNotifier needs real pixels at the panel size. Load the
  // larger artwork as a 1x bitmap rather than as an 18pt Retina representation.
  let image = size === 18 ? nativeImage.createFromPath(file)
    : existsSync(file) ? nativeImage.createFromBuffer(readFileSync(file), { scaleFactor: 1 })
    : nativeImage.createEmpty();
  if (image.isEmpty()) {
    const fallback = join(assets, size === 18 ? "tray@2x.png" : "tray.png");
    if (existsSync(fallback)) image = nativeImage.createFromBuffer(readFileSync(fallback));
  }
  if (image.isEmpty()) return undefined;
  const { width, height } = image.getSize();
  return width === size && height === size ? image : image.resize({ width: size, height: size });
}

function createTray() {
  const icon = creatorIcon(process.platform === "darwin" ? 18 : process.platform === "win32" ? 32 : 22);
  if (!icon) { console.warn("Creator tray icon missing or invalid"); return; }
  try { tray = new Tray(icon); }
  catch (error) { console.warn("Could not create Creator tray:", error); return; }
  tray.on("click", toggleWindow);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `打开 ${appTitle}`, click: () => createWindow() },
    { label: "关闭语音唤醒", click: () => send("creator:voice-event", { type: "stop" }) },
    { label: "关闭自动执行", click: () => {
      try { setAutoApprove(false); }
      catch (error) { void dialog.showMessageBox({ message: error.message }); }
    } },
    { label: "立即开始执行任务", click: () => { bot.ensureWorker(home); refreshTray(); } },
    { type: "separator" },
    { label: "打开任务数据目录", click: () => { void shell.openPath(dataDirectory); } },
    { label: "允许的工具（permissions.json）", click: () => { void openPolicyFile(); } },
    { type: "separator" },
    { label: `退出 ${appTitle}（任务继续按时执行）`, click: () => { quitting = true; app.quit(); } },
  ]));
  refreshTray();
}

function installApplicationMenu() {
  const mac = process.platform === "darwin";
  const quit = { label: `退出 ${appTitle}`, accelerator: "CmdOrCtrl+Q", click: () => { quitting = true; app.quit(); } };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ label: appTitle, submenu: [{ role: "about", label: `关于 ${appTitle}` }, { type: "separator" }, quit] }] : []),
    { label: "任务", submenu: [
      { label: "立即开始执行任务", click: () => { bot.ensureWorker(home); refreshTray(); } },
      { label: "打开任务数据目录", click: () => { void shell.openPath(dataDirectory); } },
      { label: "权限策略…", click: () => { void openPolicyFile(); } },
      ...(!mac ? [{ type: "separator" }, quit] : []),
    ] },
    { label: "编辑", submenu: [
      { role: "undo", label: "撤销" }, { role: "redo", label: "重做" }, { type: "separator" },
      { role: "cut", label: "剪切" }, { role: "copy", label: "复制" },
      { role: "paste", label: "粘贴" }, { role: "selectAll", label: "全选" },
    ] },
    { label: "窗口", submenu: [
      { label: `显示 ${appTitle}`, click: () => createWindow() },
      { role: "minimize", label: "最小化" }, { role: "close", label: "关闭窗口" },
    ] },
  ]));
}

function refreshTray() {
  if (!tray || tray.isDestroyed()) return;
  const status = bot.workerStatus(home);
  const label = status.running ? (status.task ? "忙" : "待命") : "未启动";
  if (process.platform === "darwin") tray.setTitle(label);
  tray.setToolTip(`${appTitle} · ${label}${voiceActive ? " · 语音唤醒已开启" : ""}${settings.autoApprove ? " · 自动执行已开启" : ""}`);
}

function readPolicyFile() {
  const path = bot.policyPath(home);
  if (!existsSync(path)) bot.ensurePolicy(home);
  return { path, text: readFileSync(path, "utf8") };
}

function openPolicyFile() {
  const window = createWindow();
  if (window.webContents.isLoading()) {
    window.webContents.once("did-finish-load", () => send("creator:showPolicy"));
  } else {
    send("creator:showPolicy");
  }
}

async function creatorModels(workspace) {
  const file = join(dirname(bot.cliPath()), "core", "config.js");
  const { loadConfig } = await import(pathToFileURL(file).href);
  const config = loadConfig({ workspace: typeof workspace === "string" && workspace ? workspace : home });
  const controls = join(dirname(file), "model-controls.js");
  const { supportedReasoningEfforts } = await import(pathToFileURL(controls).href);
  const catalog = config.models.some(model => model.id === config.model.id) ? config.models : [config.model, ...config.models];
  const models = catalog.map(model => {
    const efforts = supportedReasoningEfforts(model);
    const saved = settings.reasoningEfforts?.[model.id];
    return { id: model.id, name: model.name, vision: model.capabilities.vision, efforts, effort: efforts.includes(saved) ? saved : null,
      defaultEffort: efforts.includes(model.reasoningEffort) ? model.reasoningEffort : null };
  });
  return { models, active: models.some(model => model.id === settings.model) ? settings.model : config.model.id };
}

ipcMain.handle("creator:models", (_event, workspace) => creatorModels(workspace));
ipcMain.handle("creator:setModel", async (_event, input) => {
  const catalog = await creatorModels(input?.workspace);
  const model = catalog.models.find(model => model.id === input?.model);
  if (!model) throw new Error("模型不在当前工作区的列表中");
  const effort = input.effort === undefined ? model.effort : input.effort;
  if (effort !== null && !model.efforts.includes(effort)) throw new Error("当前模型不支持该推理强度");
  settings = { ...settings, model: model.id, reasoningEfforts: { ...settings.reasoningEfforts, [model.id]: effort } };
  saveSettings();
  return { active: model.id, models: catalog.models.map(item => item.id === model.id ? { ...item, effort } : item) };
});

ipcMain.handle("creator:conversations", () => settings.conversations.flatMap(row => {
  const saved = bot.sessionTranscript(home, row.id);
  const first = saved.messages.find(message => message.role === "user");
  return first ? [{ ...row, title: saved.title || first.text.slice(0, 80) }] : [];
}));
ipcMain.handle("creator:conversation", (_event, id) => {
  const row = settings.conversations.find(item => item.id === id);
  if (!row) throw new Error("找不到对话记录");
  return { ...row, ...bot.sessionTranscript(home, id) };
});

ipcMain.handle("creator:settings", () => settings);

ipcMain.handle("creator:drive", () => {
  const bridge = ensureDrive();
  return { ...bridge.snapshot(), settings, log: logPath() };
});

ipcMain.handle("creator:drive-start", async (_event, input) => {
  const bridge = ensureDrive();
  const workspace = String(input?.workspace || "").trim() || home;
  const catalog = await creatorModels(workspace);
  const selected = catalog.models.find(model => model.id === (input?.model || catalog.active));
  const resume = typeof input?.resume === "string" && input.resume ? input.resume : undefined;
  // A different transcript is a different child: reusing the running one would
  // answer the new sentence with the other conversation's context.
  if (bridge.running && (bridge.resume || undefined) !== resume) bridge.stop();
  // Only creator:computer may grant access. A late drive-start must not
  // resurrect a switch that was turned off while the catalog was loading.
  driveIsTask = input?.task === true;
  bridge.start(workspace, { computer: settings.computer === true, autoApprove: settings.autoApprove, allow: settings.allowed, model: selected?.id, effort: selected?.effort, home, resume });
  return bridge.snapshot();
});

ipcMain.handle("creator:drive-stop", () => ensureDrive().stop());

ipcMain.handle("creator:drive-say", (_event, text, input) => {
  const bridge = ensureDrive();
  const sent = bridge.say(text, input);
  return { sent, snapshot: bridge.snapshot() };
});

ipcMain.handle("creator:drive-approve", (_event, id, allow) => ensureDrive().approve(id, allow));

ipcMain.handle("creator:auto-approve", (event, enabled) => {
  const page = win?.webContents;
  if (!page || event.sender !== page || event.senderFrame !== page.mainFrame || typeof enabled !== "boolean") {
    throw new Error("无效的自动执行设置");
  }
  return setAutoApprove(enabled);
});

ipcMain.handle("creator:computer", (event, on) => {
  const page = win?.webContents;
  if (!page || event.sender !== page || event.senderFrame !== page.mainFrame || typeof on !== "boolean") {
    throw new Error("无效的电脑操控设置");
  }
  const bridge = ensureDrive();
  const previous = settings;
  settings = { ...settings, computer: on };
  if (!on) bridge.setComputer(false);
  if (!saveSettings()) {
    if (on) settings = previous;
    throw new Error(on ? "无法保存设置，未开启电脑操控" : "本次已关闭电脑操控，无法保存设置，重启后请检查开关");
  }
  if (on) {
    try {
      // A fresh, explicit click may clear a stop. Restoring a setting never does.
      if (!bridge.running) rmSync(join(home, "computer", "stop"), { force: true });
      bridge.setComputer(true);
    } catch (error) {
      settings = previous;
      saveSettings();
      throw error;
    }
  }
  return settings;
});

/** 忘掉已记住的授权: the next session asks again for every tool. */
ipcMain.handle("creator:forget", () => {
  settings = { ...settings, allowed: [] };
  saveSettings();
  // An open session already holds this list, so restart it to make the reset real.
  ensureDrive().stop();
  return settings;
});

ipcMain.handle("creator:memory", () => bot.memoryList(home));
ipcMain.handle("creator:memory-clear", (_event, workspace) => bot.clearMemory(home, workspace));

ipcMain.handle("creator:snapshot", () => snapshot());
ipcMain.handle("creator:add", (_event, input) => {
  const result = bot.addTask(home, input || {});
  // Submitting from the window is a clear signal that work should start now.
  // A screenshot run is the exception: it must never start a worker that spends
  // tokens on the seeded queue it is photographing.
  if (!smokePath) bot.ensureWorker(home);
  refreshTray();
  return { ...result, snapshot: snapshot() };
});
ipcMain.handle("creator:cancel", (_event, id) => {
  bot.cancelTask(home, id);
  refreshTray();
  return snapshot();
});
ipcMain.handle("creator:runs", (_event, id, limit) => bot.taskRuns(home, id, Number(limit) > 0 ? Number(limit) : 30));

/** 改任务内容：走 CLI，界面只收集字段，格式仍只有一个写者。 */
ipcMain.handle("creator:edit", (_event, id, patch) => {
  const result = bot.editTask(home, id, patch || {});
  // Same rule as adding: the CLI is the writer, the worker only starts in a live
  // app, never during a screenshot run.
  if (!smokePath) bot.ensureWorker(home);
  refreshTray();
  return { ...result, snapshot: snapshot() };
});

/**
 * 打开任务时要知道它上一次跑在哪个会话里，以及那段对话说过什么。
 * 没有 transcript 也照样返回：界面会退化成「从任务原文接着聊」。
 */
ipcMain.handle("creator:session", (_event, id) => {
  const session = bot.taskSession(home, id);
  const transcript = session ? bot.sessionTranscript(home, session) : { id: "", messages: [] };
  return { session: session || "", transcript };
});
ipcMain.handle("creator:startWorker", () => {
  const result = bot.ensureWorker(home);
  refreshTray();
  return { ...result, snapshot: snapshot() };
});
ipcMain.handle("creator:pickWorkspace", async () => {
  const picked = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"], title: `选择 ${appTitle} 的工作区` });
  return picked.canceled ? undefined : picked.filePaths[0];
});
ipcMain.handle("creator:openPolicy", () => readPolicyFile());
ipcMain.handle("creator:savePolicy", async (_event, original, text) => {
  const file = join(dirname(bot.cliPath()), "core", "bot-permissions.js");
  const { parseBotPolicy } = await import(pathToFileURL(file).href);
  parseBotPolicy(JSON.parse(text));
  const current = readPolicyFile();
  if (current.text !== original) throw new Error("文件已在别处修改，请关闭后重新打开。");
  const temporary = `${current.path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    renameSync(temporary, current.path);
  } finally {
    rmSync(temporary, { force: true });
  }
});
ipcMain.handle("creator:openData", async () => { await shell.openPath(dataDirectory); return { ok: true }; });
ipcMain.handle("creator:hide", () => { win?.hide(); return { ok: true }; });
ipcMain.on("creator:show", event => {
  if (event.sender === win?.webContents && event.senderFrame === event.sender.mainFrame) createWindow();
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", (_event, argv) => {
    createWindow();
    if (soulApp || argv.includes("--soul")) send("creator:voice-event", { type: "start" });
  });
  app.whenReady().then(async () => {
    installApplicationMenu();
    if (process.platform === "darwin" && app.dock) app.dock.hide();
    loadSettings();
    closeVoice = installVoice({
      app, ipcMain, safeStorage: require("electron").safeStorage, window: () => win,
      autoStart: smokePath ? null : soulApp || process.argv.includes("--soul"),
      changed: active => {
        voiceActive = active;
        if (win && !win.isDestroyed()) win.webContents.setBackgroundThrottling(!active);
        refreshTray();
      },
    });
    const identity = join(dirname(bot.cliPath()), "core", "creator-identity.js");
    if (existsSync(identity)) {
      const { readCreatorIdentity } = await import(pathToFileURL(identity).href);
      identityName = () => {
        try { return readCreatorIdentity(home).name; }
        catch { return "Creator"; }
      };
    }
    ensureDrive();
    const { TurnProgress } = await import(pathToFileURL(join(dirname(bot.cliPath()), "core", "drive-progress.js")).href);
    progress = installProgress({
      TurnProgress, main: () => win, page: join(webUi(), "creator.html"),
      publish: event => send("creator:drive-event", event), open: createWindow,
      stop: () => ensureDrive().stop(), floating: !smokePath,
    });
    createTray();
    const window = createWindow();
    // The resident promise: opening the app means the queue is being drained.
    // A screenshot run must never start a worker that spends tokens.
    if (!smokePath) bot.ensureWorker(home);
    if (smokePath) {
      window.webContents.once("did-finish-load", () => {
        setTimeout(async () => {
          const image = await window.webContents.capturePage();
          require("node:fs").writeFileSync(smokePath, image.toPNG());
          // Text beside the pixels: a screenshot proves it painted, not what it said.
          const text = await window.webContents.executeJavaScript("document.body.innerText");
          require("node:fs").writeFileSync(smokePath.replace(/\.png$/u, ".txt"), String(text));
          // Geometry beside the text: layout regressions are invisible in a sentence.
          const rects = await window.webContents.executeJavaScript(`(() => {
            const box = (selector) => { const el = document.querySelector(selector); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
            const main = document.querySelector(".main");
            return {
              viewport: { w: innerWidth, h: innerHeight },
              main: main ? { scrollH: main.scrollHeight, clientH: main.clientHeight } : null,
              side: box(".side"), pane: box(".pane"), hero: box(".hero h1"), segmented: box(".segmented"),
              quick: box(".quick"), composer: box(".composer"), meta: box(".composer-meta"),
              suggest: box(".suggest"), disclaimer: box(".disclaimer"),
              pills: [...document.querySelectorAll(".suggest button")].map(el => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; }),
              queue: box(".queue"), tasks: [...document.querySelectorAll(".task")].map(el => Math.round(el.getBoundingClientRect().height)),
            };
          })()`);
          require("node:fs").writeFileSync(smokePath.replace(/\.png$/u, ".rects.json"), JSON.stringify(rects, null, 2));
          // The 交互记录 drawer is the "did it get booked" surface; smoke it on request so
          // its schedule rows and run history are proven to render, not just to exist.
          if (process.env.CREATOR_SMOKE_PLANS === "1") {
            const plansPath = smokePath.replace(/\.png$/u, "-plans.png");
            await window.webContents.executeJavaScript(`(() => {
              const button = [...document.querySelectorAll(".side-nav button")].find(node => node.textContent.includes("交互记录"));
              if (button) button.click();
            })()`);
            await new Promise(resolve => setTimeout(resolve, 400));
            // Expand the finished job: that is the one with run history to show.
            await window.webContents.executeJavaScript(`(() => {
              const head = document.querySelector(".plan.completed .plan-head") || document.querySelector(".plan-head");
              if (head) head.click();
            })()`);
            await new Promise(resolve => setTimeout(resolve, 700));
            require("node:fs").writeFileSync(plansPath, (await window.webContents.capturePage()).toPNG());
            const plans = await window.webContents.executeJavaScript(`(() => {
              const box = (selector) => { const el = document.querySelector(selector); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
              return {
                title: document.querySelector(".drawer h2")?.textContent ?? "",
                drawer: box(".drawer"),
                sections: [...document.querySelectorAll(".drawer-section")].map(el => el.textContent),
                plans: [...document.querySelectorAll(".plan")].map(el => Math.round(el.getBoundingClientRect().height)),
                rows: [...document.querySelectorAll(".plan-prompt")].map(el => el.textContent),
                metas: [...document.querySelectorAll(".plan-meta")].map(el => el.textContent),
                runs: [...document.querySelectorAll(".runs li")].map(el => el.textContent.slice(0, 120)),
                scrollH: document.querySelector(".drawer-body")?.scrollHeight,
              };
            })()`);
            require("node:fs").writeFileSync(plansPath.replace(/\.png$/u, ".rects.json"), JSON.stringify(plans, null, 2));
          }
          // 记忆 is where a project's cross-run memory becomes visible: facts the
          // model kept plus the journal of finished runs, with one click to clear.
          if (process.env.CREATOR_SMOKE_MEMORY === "1") {
            const memoryPath = smokePath.replace(/\.png$/u, "-memory.png");
            await window.webContents.executeJavaScript(`(() => {
              const button = [...document.querySelectorAll(".side-nav button")].find(node => node.textContent.includes("记忆"));
              if (button) button.click();
            })()`);
            await new Promise(resolve => setTimeout(resolve, 700));
            const memory = await window.webContents.executeJavaScript(`(() => {
              const box = (selector) => { const el = document.querySelector(selector); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
              return {
                title: document.querySelector(".drawer h2")?.textContent ?? "",
                drawer: box(".drawer"),
                projects: [...document.querySelectorAll(".memory-project")].map(el => el.innerText.slice(0, 240)),
                rows: [...document.querySelectorAll(".memory-list li")].map(el => el.innerText.slice(0, 120)),
                clear: [...document.querySelectorAll(".memory-project .wide")].map(el => el.textContent),
                scrollH: document.querySelector(".drawer-body")?.scrollHeight,
              };
            })()`);
            require("node:fs").writeFileSync(memoryPath, (await window.webContents.capturePage()).toPNG());
            require("node:fs").writeFileSync(memoryPath.replace(/\.png$/u, ".json"), JSON.stringify(memory, null, 2));
            process.stdout.write(`memory ${JSON.stringify(memory)}\n`);
          }
          // 授权 is where a standing 允许 becomes visible and revocable. Prove the
          // page lists what creator.json remembered, or it is memory nobody sees.
          if (process.env.CREATOR_SMOKE_APPROVALS === "1") {
            const approvalsPath = smokePath.replace(/\.png$/u, "-approvals.png");
            await window.webContents.executeJavaScript(`(() => {
              // Selected by data-view: the visible label may be reworded, the hook may not break.
              document.querySelector('[data-view="queue"]')?.click();
            })()`);
            await new Promise(resolve => setTimeout(resolve, 300));
            await window.webContents.executeJavaScript(`(() => {
              const tab = [...document.querySelectorAll("button")].find(node => node.textContent.trim() === "授权");
              if (tab) tab.click();
            })()`);
            await new Promise(resolve => setTimeout(resolve, 400));
            const approvals = await window.webContents.executeJavaScript(`(() => ({
              remembered: document.querySelector('[aria-label="已记住的授权"]')?.innerText ?? "",
              forget: !!document.querySelector('[aria-label="已记住的授权"] button'),
              requests: [...document.querySelectorAll(".request")].map(el => el.innerText.slice(0, 80)),
            }))()`);
            require("node:fs").writeFileSync(approvalsPath, (await window.webContents.capturePage()).toPNG());
            require("node:fs").writeFileSync(approvalsPath.replace(/\.png$/u, ".json"), JSON.stringify(approvals, null, 2));
            process.stdout.write(`approvals ${JSON.stringify(approvals)}\n`);
            // Forgetting has to be one click, not a trip to a JSON file: click it
            // and read both the page and creator.json back.
            if (process.env.CREATOR_SMOKE_FORGET === "1") {
              await window.webContents.executeJavaScript(`(() => {
                const button = document.querySelector('[aria-label="已记住的授权"] button');
                if (button) button.click();
              })()`);
              await new Promise(resolve => setTimeout(resolve, 800));
              const left = await window.webContents.executeJavaScript("!!document.querySelector('[aria-label=\"已记住的授权\"]')");
              const stored = JSON.parse(require("node:fs").readFileSync(settingsPath(), "utf8"));
              require("node:fs").writeFileSync(approvalsPath.replace(/\.png$/u, "-forgot.json"), JSON.stringify({ page: left, stored }, null, 2));
              process.stdout.write(`forgot ${JSON.stringify({ page: left, stored })}\n`);
            }
          }
          // The 任务记录 tab is the queue's face: its composer is one sentence box.
          // It used to carry 现在/定时/每隔 controls, so a smoke proves the form is
          // gone and what is left is the textarea plus send.
          if (process.env.CREATOR_SMOKE_QUEUE === "1") {
            const queuePath = smokePath.replace(/\.png$/u, "-queue.png");
            await window.webContents.executeJavaScript(`(() => {
              document.querySelector('[data-view="queue"]')?.click();
            })()`);
            await new Promise(resolve => setTimeout(resolve, 400));
            const composer = await window.webContents.executeJavaScript(`(() => {
              const box = (selector) => { const el = document.querySelector(selector); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
              return {
                composer: box(".composer"),
                placeholder: document.querySelector(".composer textarea")?.placeholder ?? "",
                controls: [...document.querySelectorAll(".composer select, .composer input")].map(el => el.tagName + "." + el.className),
                parsed: document.querySelector(".composer-meta .parsed")?.textContent ?? "",
                send: box(".composer .send"),
              };
            })()`);
            require("node:fs").writeFileSync(queuePath, (await window.webContents.capturePage()).toPNG());
            require("node:fs").writeFileSync(queuePath.replace(/\.png$/u, ".json"), JSON.stringify(composer, null, 2));
            process.stdout.write(`queue composer ${JSON.stringify(composer)}\n`);
          }
          // 任务详情 is where "继续对话" used to be a dead end: open a finished task
          // for real, read back what the pane drew, which transcript the child was
          // told to resume, and then save a reworded task through the same form a
          // person would use. `CREATOR_SMOKE_TASK` is the prompt to open by.
          if (process.env.CREATOR_SMOKE_TASK) {
            const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
            const wanted = String(process.env.CREATOR_SMOKE_TASK);
            const detailPath = smokePath.replace(/\.png$/u, "-task.png");
            await window.webContents.executeJavaScript(`(() => {
              document.querySelector('[data-view="queue"]')?.click();
            })()`);
            await sleep(400);
            const opened = await window.webContents.executeJavaScript(`(() => {
              const row = [...document.querySelectorAll(".task")].find(el => el.innerText.includes(${JSON.stringify(wanted)}));
              const button = row ? row.querySelector("button.open") : null;
              if (button) { button.click(); return { via: "row" }; }
              // A finished task lives under the 已完成 tab, but the rail lists every
              // row: the rail is the fallback that always has it.
              const side = [...document.querySelectorAll(".side-task")].find(el => el.innerText.includes(${JSON.stringify(wanted)}));
              if (side) { side.click(); return { via: "rail" }; }
              return { error: "找不到这条任务" };
            })()`);
            // The pane loads the saved transcript over IPC before it can draw it.
            let detail = { title: "", prompt: "", note: "", rows: [], ready: "" };
            for (let i = 0; i < 40; i++) {
              await sleep(200);
              detail = await window.webContents.executeJavaScript(`(() => {
                const box = (selector) => { const el = document.querySelector(selector); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
                return {
                  title: document.querySelector(".taskview-title h1")?.textContent ?? "",
                  prompt: document.querySelector("#task-prompt")?.value ?? "",
                  note: document.querySelector(".chat-note")?.textContent ?? "",
                  rows: [...document.querySelectorAll(".chat-log .you, .chat-log .reply")].map(el => el.innerText.slice(0, 90)),
                  hint: document.querySelector(".chat-log .hint")?.textContent ?? "",
                  ready: document.querySelector(".drive-log") ? "waiting" : "ready",
                  edit: box(".edit-card"), chat: box(".chat"),
                  save: document.querySelector(".edit-actions .primary")?.textContent ?? "",
                  saveDisabled: document.querySelector(".edit-actions .primary")?.disabled === true,
                  sendDisabled: document.querySelector(".chat-composer .send")?.disabled === true,
                  saveButton: document.querySelector(".edit-actions .primary")?.disabled === true ? "disabled" : "enabled",
                };
              })()`);
              if (detail.title) break;
            }
            const resumed = ensureDrive().snapshot().resume || "";
            // Reword the task through the form: the button has to reach the CLI,
            // and the row underneath has to change without a relaunch.
            const edited = await window.webContents.executeJavaScript(`(async () => {
              const area = document.querySelector("#task-prompt");
              if (!area) return { error: "没有任务内容输入框" };
              const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
              setter.call(area, ${JSON.stringify(wanted)} + "，只列能复现的");
              area.dispatchEvent(new Event("input", { bubbles: true }));
              await new Promise(resolve => setTimeout(resolve, 200));
              const button = document.querySelector(".edit-actions .primary");
              if (!button || button.disabled) return { error: "保存按钮不可用", disabled: button ? button.disabled : null };
              button.click();
              await new Promise(resolve => setTimeout(resolve, 2500));
              return { clicked: true, title: document.querySelector(".taskview-title h1")?.textContent ?? "" };
            })()`);
            const after = snapshot().tasks.find(row => row.prompt.includes("只列能复现的"));
            require("node:fs").writeFileSync(detailPath, (await window.webContents.capturePage()).toPNG());
            const report = { opened, detail, resumed, edited, stored: after ? after.prompt : "" };
            require("node:fs").writeFileSync(detailPath.replace(/\.png$/u, ".json"), JSON.stringify(report, null, 2));
            process.stdout.write(`task ${JSON.stringify(report)}\n`);
          }
          // The control panel is the point of this window, and a panel that only
          // renders is not the same as one that drives the machine: run a real
          // turn through the same bridge the 输入框 uses, then capture it.
          // Types into the real composer like a person would: "does the window
          // answer me" is a question about the renderer, not about the bridge.
          if (process.env.CREATOR_SMOKE_UI) {
            const typed = String(process.env.CREATOR_SMOKE_UI);
            const uiShot = smokePath.replace(/\.png$/u, "-ui.png");
            const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
            const step = await window.webContents.executeJavaScript(`(async () => {
              const box = document.querySelector(".drive-composer textarea");
              if (!box) return { error: "窗口里没有输入框" };
              box.focus();
              const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
              setter.call(box, ${JSON.stringify(typed)});
              box.dispatchEvent(new Event("input", { bubbles: true }));
              await new Promise(resolve => setTimeout(resolve, 250));
              const button = [...document.querySelectorAll(".drive-composer button")].find(node => String(node.className).includes("send"));
              if (!button) return { error: "没有发送按钮", typed: box.value };
              button.click();
              return { typed: box.value, disabled: button.disabled === true };
            })()`);
            const readLog = () => window.webContents.executeJavaScript("document.querySelector('.drive-log') ? document.querySelector('.drive-log').innerText : ''");
            let logText = "";
            for (let i = 0; i < 90; i++) {
              await sleep(1000);
              logText = await readLog();
              if (/结束|没有正常结束/.test(logText)) break;
            }
            require("node:fs").writeFileSync(uiShot, (await window.webContents.capturePage()).toPNG());
            require("node:fs").writeFileSync(uiShot.replace(/\.png$/u, ".txt"), String(logText));
            require("node:fs").writeFileSync(uiShot.replace(/\.png$/u, ".json"), JSON.stringify({ step, logText }, null, 2));
          }
          if (process.env.CREATOR_SMOKE_DRIVE) {
            const prompt = process.env.CREATOR_SMOKE_DRIVE === "1"
              ? "在计算器里算 6*7，把屏幕上的结果显示给我"
              : String(process.env.CREATOR_SMOKE_DRIVE);
            const driveShot = smokePath.replace(/\.png$/u, "-drive.png");
            const bridge = ensureDrive();
            const approved = new Set();
            bridge.start(process.env.CREATOR_SMOKE_WORKSPACE || join(home, "workspace"), { computer: true });
            for (let i = 0; i < 40 && !bridge.snapshot().ready; i++) await new Promise(r => setTimeout(r, 300));
            bridge.say(prompt);
            const done = () => bridge.snapshot().events.some(event => event.type === "turn-end");
            for (let i = 0; i < 500 && !done(); i++) {
              for (const event of bridge.snapshot().events) {
                if (event.type !== "approval" || approved.has(event.id)) continue;
                approved.add(event.id);
                bridge.approve(event.id, true);
              }
              await new Promise(r => setTimeout(r, 400));
            }
            await new Promise(r => setTimeout(r, 500));
            require("node:fs").writeFileSync(driveShot, (await window.webContents.capturePage()).toPNG());
            const driveText = await window.webContents.executeJavaScript("document.body.innerText");
            require("node:fs").writeFileSync(driveShot.replace(/\.png$/u, ".txt"), String(driveText));
            const driveRects = await window.webContents.executeJavaScript(`(() => {
              const box = (selector) => { const el = document.querySelector(selector); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
              return {
                viewport: { w: innerWidth, h: innerHeight },
                log: box(".drive-log"),
                acts: [...document.querySelectorAll(".act")].map(el => ({ text: el.textContent.slice(0, 90), cls: el.className })),
                shots: [...document.querySelectorAll(".act-shot")].map(el => ({ w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height), src: String(el.getAttribute("src") || "").slice(0, 30) })),
                asks: [...document.querySelectorAll(".ask")].map(el => el.textContent.slice(0, 120)),
                scrollH: document.querySelector(".drive-log")?.scrollHeight,
              };
            })()`);
            const driveSnapshot = bridge.snapshot();
            require("node:fs").writeFileSync(driveShot.replace(/\.png$/u, ".rects.json"), JSON.stringify({
              ...driveRects,
              session: { running: driveSnapshot.running, ready: driveSnapshot.ready, error: driveSnapshot.error, events: driveSnapshot.events.length, types: driveSnapshot.events.slice(0, 12).map(event => event.type) },
            }, null, 2));
            bridge.stop();
          }
          quitting = true;
          app.quit();
        }, 1200);
      });
    }
    setInterval(refreshTray, 5000).unref?.();
  });
  // macOS keeps the process alive without windows; that is the point.
  app.on("window-all-closed", () => undefined);
  app.on("activate", () => createWindow());
  app.on("before-quit", () => { quitting = true; ensureDrive().stop(); });
}
