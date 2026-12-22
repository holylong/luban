// The 造物主 window's control session: one `luban drive` child per window.
//
// The window never runs a model in-process — it spawns the CLI exactly like the
// queue worker does, then pipes JSON lines each way. Two consequences worth
// stating: the model's tool calls happen in a process that can be killed with one
// signal (停止), and a crash or a reload of the renderer cannot take the session
// down with it, because the child outlives neither quietly nor mysteriously: it
// is killed on window close and on toggle off.
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { dirname, join } = require("node:path");
const bot = require("./bot.cjs");

const MAX_EVENTS = 400;

/**
 * Before the child checks the actual desktop we can detect the bundled Windows
 * helper and the session type on Linux. The child's ready event is authoritative.
 */
function computerSupportedHere(env = process.env) {
  if (process.platform === "darwin") return true;
  if (process.platform === "win32") return existsSync(join(dirname(bot.cliPath()), "creator-computer.exe"));
  if (process.platform !== "linux") return false;
  if (!String(env.DISPLAY || "").trim()) return false;
  return String(env.XDG_SESSION_TYPE || "").toLowerCase() !== "wayland" && !env.WAYLAND_DISPLAY;
}

function initialComputer(enabled = false) {
  const supported = computerSupportedHere();
  if (supported) return { supported, enabled };
  const note = process.platform === "win32"
    ? "找不到 Windows 操控组件，请重新安装 Creator 或重新构建项目。"
    : "当前桌面不支持电脑操控。Linux 需要 X11 会话。";
  return { supported, enabled: false, note };
}

/**
 * Fold one answered approval into the standing 允许 list. Only a tool name is
 * kept — never arguments — so the list stays a coarse "this window may do that"
 * and cannot replay one specific click. A later 拒绝 revokes the memory.
 */
function rememberApproval(list, tool, allow) {
  const name = typeof tool === "string" ? tool.trim() : "";
  if (!/^[a-z_][\w-]{0,63}$/i.test(name)) return Array.isArray(list) ? list.filter(item => typeof item === "string") : [];
  const current = Array.isArray(list) ? list.filter(item => typeof item === "string" && item !== name) : [];
  return allow === true ? [...current, name].slice(-64) : current;
}

class DriveBridge {
  /**
   * @param {object} options
   * @param {(event: object) => void} options.onEvent forwarded to the renderer
   * @param {(text: string) => void} [options.onLog] stderr lines, for the log file
   */
  constructor(options) {
    this.options = options;
    this.child = undefined;
    this.buffer = "";
    this.ready = false;
    this.computer = initialComputer();
    this.events = [];
    this.lastError = "";
  }

  get running() {
    return Boolean(this.child);
  }

  snapshot() {
    return {
      running: this.running,
      ready: this.ready,
      computer: this.computer,
      events: this.events.slice(-MAX_EVENTS),
      error: this.lastError,
      /** The transcript this child continues, so the window knows what it reopened. */
      resume: this.resume,
    };
  }

  /**
   * Start the child. `computer` is the window's switch: it becomes LUBAN_COMPUTER.
   * `resume` continues an existing transcript instead of opening an empty one.
   */
  start(workspace, options = {}) {
    if (this.child) return this.snapshot();
    this.workspace = workspace;
    this.resume = typeof options.resume === "string" && options.resume ? options.resume : undefined;
    // The drive child schedules reminders into the same queue this window lists,
    // so it must be given the same home the app resolved.
    const allow = Array.isArray(options.allow) ? options.allow.filter(name => typeof name === "string" && name) : [];
    const env = bot.nodeEnv({
      LUBAN_HOME: (options.home || bot.homeDir()),
      LUBAN_COMPUTER: options.computer === true ? "1" : "0",
      ...(allow.length ? { LUBAN_DRIVE_ALLOW: allow.join(",") } : {}),
    });
    delete env.LUBAN_GLOW_URL;
    if (!allow.length) delete env.LUBAN_DRIVE_ALLOW;
    // The switch the human set is the switch the window shows, even before the
    // child has reported ready — otherwise a restart looks like 操控 was lost.
    this.computer = initialComputer(options.computer === true);
    const args = [bot.cliPath(), "drive", workspace, "--creator"];
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--reasoning-effort", options.effort);
    if (this.resume) args.push("--resume", this.resume);
    const child = spawn(bot.nodeBinary(), args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    this.ready = false;
    this.awaitingGrant = false;
    this.lastError = "";
    child.stdout.setEncoding("utf8");
    this.buffer = "";
    this.echoPending = undefined;
    child.stdout.on("data", chunk => { if (child === this.child) this.onStdout(chunk); });
    child.stdin.on("error", () => { if (child === this.child) this.stop(); });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { this.options.onLog?.(String(chunk).trimEnd()); });
    child.on("error", error => {
      this.lastError = String(error.message || error);
      this.push({ type: "error", text: `操控进程启动失败：${this.lastError}` });
    });
    child.on("exit", (code, signal) => {
      if (child !== this.child) return;
      this.child = undefined;
      this.ready = false;
      this.resume = undefined;
      this.push({ type: "exit", code, signal: signal ?? undefined });
    });
    if (options.autoApprove === true) this.setAutoApprove(true);
    return this.snapshot();
  }

  stop() {
    this.computer = initialComputer();
    if (!this.child) return this.snapshot();
    const child = this.child;
    this.send({ type: "stop" });
    // A model round trip can ignore SIGTERM long enough to be in the way; the
    // session's own stop() aborts the turn, so a short grace period is enough.
    const timer = setTimeout(() => { if (this.child === child) child.kill("SIGKILL"); }, 3000);
    timer.unref?.();
    child.kill("SIGTERM");
    this.child = undefined;
    this.ready = false;
    this.push({ type: "exit", code: null, signal: "SIGTERM" });
    return this.snapshot();
  }

  send(command) {
    if (!this.child?.stdin?.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(command)}\n`);
      return true;
    } catch (error) {
      this.lastError = String(error.message || error);
      return false;
    }
  }

  say(text, input = {}) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return false;
    const voice = input?.voice === true;
    const camera = input?.camera;
    if (camera !== undefined && (!voice || typeof camera !== "string" || camera.length > 2_000_000 ||
      !/^\/9j\/[a-zA-Z0-9+/]*={0,2}$/u.test(camera))) return false;
    if (!this.send({ type: "say", text: trimmed, ...(voice ? { voice, camera } : {}) })) return false;
    // The window shows the user's line immediately; the child echoes the same
    // turn-start a moment later, and drawing both reads as a double send.
    this.echoPending = trimmed;
    this.push({ type: "turn-start", id: `local-${Date.now()}`, text: trimmed, ...(voice ? { voice, camera: Boolean(camera) } : {}) });
    return true;
  }

  approve(id, allow) {
    return this.send({ type: "approve", id, allow: allow === true });
  }

  setComputer(enabled) {
    if (!enabled) return this.stop();
    const next = initialComputer(true);
    if (!next.supported) throw new Error(next.note);
    if (this.child && !this.send({ type: "enable-computer" })) {
      throw new Error("无法联系当前对话进程，请停止会话后重试。");
    }
    this.awaitingGrant = Boolean(this.child && !this.ready);
    this.computer = next;
    return this.snapshot();
  }

  setAutoApprove(enabled) {
    if (!this.child) return;
    if (!this.send({ type: "auto-approve", enabled: enabled === true })) {
      // A detached runner must not keep the old permission after revocation.
      this.stop();
    }
  }

  /** Line framing: one event per line, buffered until the newline arrives. */
  onStdout(chunk) {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
    // A runaway writer must not grow this buffer without bound.
    if (this.buffer.length > 4 * 1024 * 1024) this.buffer = "";
  }

  onLine(line) {
    let event;
    try { event = JSON.parse(line); }
    catch { this.options.onLog?.(`[drive] 非 JSON 输出：${line.slice(0, 200)}`); return; }
    if (!event || typeof event !== "object") return;
    if (event.type === "ready") {
      // The switch was clicked during startup. The first ready describes the
      // old setting, the queued enable-computer command sends the current one.
      if (this.awaitingGrant) { this.awaitingGrant = false; return; }
      this.ready = true;
      this.computer = event.computer || { supported: false, enabled: false };
    }
    if (event.type === "error") this.lastError = String(event.text || "");
    if (event.type === "turn-start" && this.echoPending !== undefined) {
      const pending = this.echoPending;
      this.echoPending = undefined;
      if (pending === String(event.text || "")) return;
    }
    this.push(event);
  }

  push(event) {
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events = this.events.slice(-MAX_EVENTS);
    this.options.onEvent?.(event);
  }
}

module.exports = { DriveBridge, MAX_EVENTS, rememberApproval };
