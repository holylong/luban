import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * Linux computer control: X11 only, built from the tools every desktop already
 * has or installs in one apt command. X11 has no permission system like macOS,
 * so the gate is the session type plus the tools being present.
 *
 * `xdotool` speaks XTest, which is the same synthetic-input path a real keyboard
 * and mouse use; screenshots come from ImageMagick's `import`, with scrot and
 * gnome-screenshot as fallbacks. There is deliberately no shell interpolation:
 * every argument is passed to spawn() as a list.
 *
 * Wayland refuses on purpose. GNOME/KDE do not let a client inject input into
 * other surfaces, so "pretend it works" would only break mid-task; the error
 * tells the human to pick the Xorg session.
 */

export const LINUX_HELPER = "linux-x11";

export interface LinuxReply {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface LinuxTooling {
  supported: boolean;
  reason?: string;
  display?: string;
  /** xdotool used for pointer/keyboard injection. */
  input?: string;
  /** The executable that captures the screen. */
  shot?: string;
}

const SHOOTERS = ["import", "scrot", "gnome-screenshot", "maim"] as const;
const INSTALL = "需要 X11 会话，并安装 xdotool 与 ImageMagick：sudo apt install xdotool imagemagick";

export function findTool(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here; keep walking PATH.
    }
  }
  return undefined;
}

/** Which screenshot backend this machine has, in preference order. */
export function shotTool(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return SHOOTERS.map(name => findTool(name, env)).find(Boolean) ?? undefined;
}

/**
 * Can this machine be driven? A graphical X11 session plus xdotool, which is the
 * tool that carries XTest. Missing tools are reported as "not supported" with a
 * sentence the UI can show, rather than failing inside the first click.
 */
export function linuxSession(env: NodeJS.ProcessEnv = process.env): LinuxTooling {
  const display = (env.DISPLAY ?? "").trim();
  const wayland = (env.XDG_SESSION_TYPE ?? "").toLowerCase() === "wayland" || Boolean(env.WAYLAND_DISPLAY);
  if (wayland) {
    return {
      supported: false,
      reason: "Wayland 会话不允许客户端向其他窗口注入输入；请注销后在登录界面选择「Ubuntu on Xorg」再试",
    };
  }
  if (!display) return { supported: false, reason: "没有图形会话（DISPLAY 未设置），请在桌面里运行 luban" };
  const input = env.LUBAN_COMPUTER_XDOTOOL || findTool("xdotool", env);
  const shot = env.LUBAN_COMPUTER_SHOOT || shotTool(env);
  if (!input) return { supported: false, reason: `找不到 xdotool。${INSTALL}`, display, ...(shot ? { shot } : {}) };
  return { supported: true, display, input, ...(shot ? { shot } : {}) };
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(command: string, args: string[], options: { input?: string; timeout?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: options.env ?? process.env });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      if (!settled) {
        settled = true;
        fail(new Error(`${command} 在 ${options.timeout ?? 20_000}ms 内没有返回`));
      }
    }, options.timeout ?? 20_000);
    child.stdout.on("data", chunk => { stdout += String(chunk); });
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    child.on("error", cause => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fail(cause);
    });
    child.on("close", code => finish(code));
    options.signal?.addEventListener("abort", () => { child.kill("SIGKILL"); finish(null); }, { once: true });
    child.stdin.end(options.input ?? "");
  });
}

/** Say what the human has to fix instead of echoing an Xlib error. */
function explain(stderr: string, fallback: string): string {
  const text = stderr.trim();
  if (/can't open display|cannot open display/iu.test(text)) return "无法连接 X11 显示（DISPLAY）：请在当前桌面会话里运行 luban，或改用 Xorg 会话";
  if (/not found|no such file/iu.test(text)) return INSTALL;
  return text || fallback;
}

async function xdotool(tool: string, args: string[], options: { env: NodeJS.ProcessEnv; input?: string; signal?: AbortSignal }): Promise<string> {
  const result = await run(tool, args, options);
  if (result.code !== 0) throw new Error(explain(result.stderr, `xdotool ${args[0] ?? ""} 失败（exit ${result.code}）`));
  return result.stdout.trim();
}

const BUTTONS: Record<string, string> = { left: "1", middle: "2", right: "3" };
const KEYS: Record<string, string> = {
  return: "Return", enter: "Return", tab: "Tab", escape: "Escape", esc: "Escape",
  space: "space", backspace: "BackSpace", delete: "Delete", del: "Delete", insert: "Insert",
  up: "Up", down: "Down", left: "Left", right: "Right",
  home: "Home", end: "End", pageup: "Prior", pagedown: "Next",
};
const MODIFIERS: Record<string, string> = {
  cmd: "super", command: "super", meta: "super", win: "super", super: "super",
  ctrl: "ctrl", control: "ctrl", alt: "alt", option: "alt", opt: "alt", shift: "shift",
};

/** `ctrl+shift+t` out of the tool's macOS-flavoured vocabulary. */
export function keyChord(key: string, modifiers: string[] = []): string {
  const base = KEYS[key.toLowerCase()] ?? (/^f\d{1,2}$/iu.test(key) ? key.toUpperCase() : key);
  const held = modifiers.map(name => MODIFIERS[name.toLowerCase()] ?? name.toLowerCase()).filter(Boolean);
  return [...new Set(held), base].join("+");
}

function number(value: unknown, name: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`缺少坐标 ${name}（屏幕像素）`);
  return Math.round(parsed);
}

/** Screen size in pixels, from xdotool or xrandr; undefined when neither answers. */
export async function displaySize(env: NodeJS.ProcessEnv = process.env): Promise<{ width: number; height: number } | undefined> {
  const input = env.LUBAN_COMPUTER_XDOTOOL || findTool("xdotool", env);
  if (input) {
    const result = await run(input, ["getdisplaygeometry"], { env, timeout: 5_000 });
    const match = /^(\d+)\s+(\d+)/u.exec(result.stdout.trim());
    if (result.code === 0 && match) return { width: Number(match[1]), height: Number(match[2]) };
  }
  const xrandr = findTool("xrandr", env);
  if (xrandr) {
    const result = await run(xrandr, ["--current"], { env, timeout: 5_000 });
    const match = /current\s+(\d+)\s*x\s*(\d+)/u.exec(result.stdout);
    if (match) return { width: Number(match[1]), height: Number(match[2]) };
  }
  return undefined;
}

/** PNG IHDR width/height, so a crop reports its own pixel size. */
export function pngSize(path: string): { width: number; height: number } | undefined {
  try {
    const header = readFileSync(path);
    if (header.length < 24 || header.toString("ascii", 1, 4) !== "PNG") return undefined;
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
  } catch {
    return undefined;
  }
}

async function capture(env: NodeJS.ProcessEnv, path: string, region?: { x: number; y: number; width: number; height: number }): Promise<string> {
  const shot = env.LUBAN_COMPUTER_SHOOT || shotTool(env);
  if (!shot) throw new Error(`找不到截图工具（import / scrot / gnome-screenshot）。${INSTALL}`);
  const name = shot.split(/[\\/]/u).pop() ?? shot;
  const area = region ? `${region.width}x${region.height}+${region.x}+${region.y}` : "";
  const args = name === "import"
    ? ["-silent", "-window", "root", ...(region ? ["-crop", area, "+repage"] : []), `png:${path}`]
    : name === "scrot"
      ? [...(region ? ["-a", `${region.x},${region.y},${region.width},${region.height}`] : []), "-o", path]
      : name === "maim"
        ? [...(region ? ["-g", area] : []), path]
        : ["-f", path]; // gnome-screenshot captures only the whole screen.
  const result = await run(shot, args, { env, timeout: 20_000 });
  if (result.code !== 0) throw new Error(explain(result.stderr, `截屏失败（${name} exit ${result.code}）`));
  return name;
}

/** One request in, one reply out — the same vocabulary the Swift helper speaks. */
export async function linuxRequest(
  request: Record<string, unknown>,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<LinuxReply> {
  const env = options.env ?? process.env;
  const action = String(request.action ?? "");
  const session = linuxSession(env);

  if (action === "check") {
    return {
      ok: true,
      accessibility: Boolean(session.input),
      postEvent: Boolean(session.input),
      screenRecording: Boolean(session.shot),
      displayScale: 1,
      backend: "x11",
      ...(session.supported ? {} : { hint: session.reason ?? INSTALL }),
    };
  }

  const tool = session.input;
  if (!tool) throw new Error(session.reason ?? INSTALL);
  const base = { env, signal: options.signal };

  switch (action) {
    case "cursor": {
      const out = await xdotool(tool, ["getmouselocation", "--shell"], base);
      const x = /^X=(-?\d+)/mu.exec(out)?.[1];
      const y = /^Y=(-?\d+)/mu.exec(out)?.[1];
      if (x === undefined || y === undefined) throw new Error("读取指针位置失败");
      return { ok: true, x: Number(x), y: Number(y) };
    }
    case "move": {
      return { ok: true, moved: await xdotool(tool, ["mousemove", String(number(request.x, "x")), String(number(request.y, "y"))], base) };
    }
    case "click":
    case "doubleclick":
    case "rightclick": {
      const args: string[] = [];
      if (request.x !== undefined || request.y !== undefined) args.push("mousemove", String(number(request.x, "x")), String(number(request.y, "y")));
      const button = BUTTONS[String(request.button ?? (action === "rightclick" ? "right" : "left"))] ?? "1";
      const count = action === "doubleclick" ? 2 : Math.min(3, Math.max(1, Math.round(Number(request.count ?? 1)) || 1));
      args.push("click", "--delay", "80", "--repeat", String(count), button);
      await xdotool(tool, args, base);
      return { ok: true };
    }
    case "drag": {
      const from = (request.from ?? {}) as { x?: unknown; y?: unknown };
      const to = (request.to ?? {}) as { x?: unknown; y?: unknown };
      const start = [number(from.x, "from.x"), number(from.y, "from.y")];
      const end = [number(to.x, "to.x"), number(to.y, "to.y")];
      const steps: string[] = ["mousemove", String(start[0]), String(start[1]), "mousedown", "1"];
      for (let step = 1; step <= 4; step += 1) {
        steps.push("mousemove", String(Math.round(start[0]! + ((end[0]! - start[0]!) * step) / 4)), String(Math.round(start[1]! + ((end[1]! - start[1]!) * step) / 4)));
      }
      steps.push("mouseup", "1");
      await xdotool(tool, steps, base);
      return { ok: true };
    }
    case "scroll": {
      const dy = Number(request.dy ?? 0);
      const dx = Number(request.dx ?? 0);
      // 100 px is roughly one wheel notch on a default X11 desktop.
      const notch = (value: number): number => Math.min(12, Math.max(1, Math.round(Math.abs(value) / 100)));
      const presses: string[] = [];
      if (Number.isFinite(dy) && dy !== 0) presses.push(...Array<string>(notch(dy)).fill(dy > 0 ? "5" : "4"));
      if (Number.isFinite(dx) && dx !== 0) presses.push(...Array<string>(notch(dx)).fill(dx > 0 ? "7" : "6"));
      if (!presses.length) return { ok: true };
      await xdotool(tool, presses.flatMap(button => ["click", button]), base);
      return { ok: true };
    }
    case "type": {
      const text = String(request.text ?? "");
      if (!text) throw new Error("type 需要 text");
      if (!/[^\x09\x0A\x0D\x20-\x7E]/u.test(text)) {
        await xdotool(tool, ["type", "--clearmodifiers", "--delay", "12", ...(text.startsWith("-") ? ["--"] : []), text], base);
        return { ok: true, method: "keys" };
      }
      // xdotool has no reliable Unicode keysym path; the clipboard is: paste it.
      const clip = findTool("xclip", env) ?? findTool("xsel", env);
      if (!clip) throw new Error("输入中文等非 ASCII 文本需要 xclip 或 xsel：sudo apt install xclip");
      const clipName = clip.split(/[\\/]/u).pop();
      const copied = clipName === "xclip"
        ? await run(clip, ["-selection", "clipboard", "-i"], { env, input: text, signal: options.signal })
        : await run(clip, ["--clipboard", "--input"], { env, input: text, signal: options.signal });
      if (copied.code !== 0) throw new Error(explain(copied.stderr, "写入剪贴板失败"));
      await xdotool(tool, ["key", "--clearmodifiers", "ctrl+v"], base);
      return { ok: true, method: "paste" };
    }
    case "key": {
      const key = String(request.key ?? "").trim();
      if (!key) throw new Error("key 需要键名，例如 return / tab / t");
      const modifiers = Array.isArray(request.modifiers) ? request.modifiers.filter((item): item is string => typeof item === "string") : [];
      await xdotool(tool, ["key", "--clearmodifiers", keyChord(key, modifiers)], base);
      return { ok: true, chord: keyChord(key, modifiers) };
    }
    case "app": {
      const name = String(request.name ?? "").trim();
      if (!name) throw new Error("app 需要 name");
      const ids = (await run(tool, ["search", "--onlyvisible", "--name", name], base)).stdout.split("\n").map(part => part.trim()).filter(Boolean);
      if (ids.length) {
        await run(tool, ["windowactivate", ids.at(-1)!], base);
        return { ok: true, raised: name };
      }
      const direct = findTool(name, env);
      if (direct) {
        const child = spawn(direct, [], { detached: true, stdio: "ignore", env });
        child.unref();
        return { ok: true, launched: direct };
      }
      const gtk = findTool("gtk-launch", env);
      if (gtk) {
        const result = await run(gtk, [name], { env, signal: options.signal });
        if (result.code === 0) return { ok: true, launched: `gtk-launch ${name}` };
      }
      throw new Error(`找不到应用 ${name}：先用 windows 查看它是否已打开，或给出可执行文件名（如 gnome-calculator）`);
    }
    case "windows": {
      const frontId = (await run(tool, ["getactivewindow"], base)).stdout.trim();
      const size = await displaySize(env);
      const ids = (await run(tool, ["search", "--onlyvisible", "--name", ".*"], base)).stdout
        .split("\n").map(part => part.trim()).filter(Boolean).slice(0, 60);
      const rows: Array<Record<string, unknown>> = [];
      const parallel = 6;
      for (let index = 0; index < ids.length; index += parallel) {
        const batch = ids.slice(index, index + parallel);
        const results = await Promise.all(batch.map(async id => {
          const [name, geometry] = await Promise.all([
            run(tool, ["getwindowname", id], { env, timeout: 5_000 }),
            run(tool, ["getwindowgeometry", "--shell", id], { env, timeout: 5_000 }),
          ]);
          const title = name.stdout.trim();
          const field = (key: string): number => Number(new RegExp(`^${key}=(-?\\d+)`, "mu").exec(geometry.stdout)?.[1] ?? 0);
          return { id, title, x: field("X"), y: field("Y"), width: field("WIDTH"), height: field("HEIGHT") };
        }));
        rows.push(...results);
      }
      const windows = rows
        .filter(row => typeof row.title === "string" && row.title && Number(row.width) > 0 && Number(row.height) > 0)
        .map(row => ({ app: String(row.title), title: String(row.title), x: row.x, y: row.y, width: row.width, height: row.height }));
      let front: { name?: string; pid?: number } | undefined;
      if (frontId) {
        const name = (await run(tool, ["getwindowname", frontId], { env, timeout: 5_000 })).stdout.trim();
        front = { name };
      }
      return { ok: true, front, windows, ...(size ? { screen: { ...size, scale: 1 } } : {}) };
    }
    case "screenshot": {
      const path = String(request.path ?? "");
      if (!path) throw new Error("screenshot 需要 path");
      const region = request.region as { x: number; y: number; width: number; height: number } | undefined;
      const tool_name = await capture(env, path, region);
      const pixels = pngSize(path);
      const bytes = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
      if (!bytes) throw new Error(`截屏没有生成文件：${path}`);
      const screen = await displaySize(env);
      return { ok: true, path, bytes, ...(pixels ? { pixels } : {}), ...(screen ? { screen: { ...screen, scale: 1 } } : {}), tool: tool_name };
    }
    default:
      throw new Error(`Linux 后端不认识动作 ${action}`);
  }
}
