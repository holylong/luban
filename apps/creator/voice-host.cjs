const { fork } = require("node:child_process");
const { existsSync, writeFileSync, rmSync } = require("node:fs");
const { join, delimiter, dirname } = require("node:path");
const bot = require("./bot.cjs");
const { voiceKey } = require("./voice-key.cjs");

function installVoice({ app, ipcMain, safeStorage, window, autoStart, changed }) {
  let child;
  let frames = 0;
  let initial = true;
  const store = voiceKey(app.getPath("userData"), safeStorage);
  const startupFile = join(app.getPath("userData"), "voice-on-startup");
  function trusted(event) {
    const page = window()?.webContents;
    return page && !page.isDestroyed() && event.sender === page && event.senderFrame === page.mainFrame;
  }
  function send(message) {
    if (child?.connected) child.send(message, () => {});
  }
  function close() {
    const previous = child;
    child = undefined;
    previous?.kill();
    changed(false);
  }
  ipcMain.handle("creator:voice-config", (event, key, startup) => {
    if (!trusted(event)) throw new Error("无效的语音窗口");
    if (key !== undefined) store.save(key);
    if (startup === true) writeFileSync(startupFile, "enabled", { mode: 0o600 });
    if (startup === false) rmSync(startupFile, { force: true });
    const enabled = existsSync(startupFile);
    const config = { configured: store.configured(), startup: enabled, autoStart: initial && autoStart !== null && (autoStart || enabled) };
    initial = false;
    return config;
  });
  ipcMain.handle("creator:voice-start", event => {
    if (!trusted(event)) throw new Error("无效的语音窗口");
    close();
    const key = store.read();
    if (!key) throw new Error("请先配置豆包语音密钥");
    const page = event.sender;
    const env = bot.nodeEnv();
    const platform = process.platform === "win32" ? "win" : process.platform;
    const lib = join(dirname(require.resolve("sherpa-onnx-node")), "..", "sherpa-onnx-" + platform + "-" + process.arch);
    const variable = platform === "darwin" ? "DYLD_LIBRARY_PATH" : platform === "win" ? "PATH" : "LD_LIBRARY_PATH";
    env[variable] = [lib, env[variable]].filter(Boolean).join(delimiter);
    const worker = child = fork(join(__dirname, "voice-worker.cjs"), [], {
      env, execPath: bot.nodeBinary(), execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "advanced", windowsHide: true,
    });
    frames = 0;
    const failed = () => {
      if (worker !== child) return;
      close();
      if (!page.isDestroyed()) page.send("creator:voice-event", { type: "failed", message: "本地唤醒进程退出，请检查 sherpa-onnx 和中文模型" });
    };
    worker.on("error", failed);
    worker.on("exit", failed);
    worker.on("message", message => {
      if (worker !== child || page.isDestroyed()) return;
      if (message.type === "ready") changed(true);
      page.send("creator:voice-event", message);
    });
    send({ type: "init", key });
  });
  ipcMain.on("creator:voice-control", (event, command) => {
    if (!trusted(event) || !child) return;
    if (command?.type === "stop") close();
    if (command?.type === "arm") send({ type: "arm", listen: command.listen === true });
    if (command?.type === "speak" && Number.isSafeInteger(command.id) && typeof command.text === "string" && command.text.length <= 600) {
      send({ type: "speak", id: command.id, text: command.text });
    }
  });
  ipcMain.on("creator:voice-frame", (event, pcm) => {
    if (!trusted(event) || !child?.connected || !(pcm instanceof Uint8Array) || pcm.byteLength !== 2560 || frames >= 12) return;
    const worker = child;
    frames++;
    worker.send(Buffer.from(pcm), () => { if (worker === child) frames--; });
  });
  app.on("before-quit", close);
  return close;
}

module.exports = { installVoice };
