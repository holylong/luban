import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keyChord, linuxRequest, linuxSession } from "./computer-linux.js";
import { ComputerControl, resetComputerControlForTests } from "./computer.js";

// Fake xdotool/import: they record argv and answer like the real tools. Nothing
// here touches the developer's pointer or clipboard.
const XDOTOOL = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.XDO_LOG) fs.appendFileSync(process.env.XDO_LOG, JSON.stringify(args) + "\\n");
const first = args[0];
if (first === "getdisplaygeometry") console.log("1920 1080");
else if (first === "getmouselocation") console.log("X=120\\nY=340\\nSCREEN=0\\nWINDOW=42");
else if (first === "getactivewindow") console.log("42");
else if (first === "getwindowname") console.log(args[1] === "42" ? "luban — 窗口 1" : "文件管理器");
else if (first === "getwindowgeometry") console.log("WINDOW=" + args[2] + "\\nX=10\\nY=20\\nWIDTH=300\\nHEIGHT=200\\nSCREEN=0");
else if (first === "search") console.log("42\\n43");
`;

const IMPORT = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.XDO_LOG) fs.appendFileSync(process.env.XDO_LOG, JSON.stringify(["import", ...args]) + "\\n");
const target = args[args.length - 1].replace(/^png:/, "");
const crop = args.find(arg => /^\\d+x\\d+\\+\\d+\\+\\d+$/.test(arg));
const size = crop ? /^(\\d+)x(\\d+)\\+/u.exec(crop) : undefined;
const width = size ? Number(size[1]) : 1920;
const height = size ? Number(size[2]) : 1080;
const header = Buffer.alloc(33);
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
header.writeUInt32BE(13, 8);
header.write("IHDR", 12, "ascii");
header.writeUInt32BE(width, 16);
header.writeUInt32BE(height, 20);
header[24] = 8;
header[25] = 2;
fs.writeFileSync(target, header);
`;

let bin: string;
let log: string;
let env: NodeJS.ProcessEnv;
const savedEnv = { PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, SESSION: process.env.XDG_SESSION_TYPE, WAYLAND: process.env.WAYLAND_DISPLAY, HELPER: process.env.LUBAN_COMPUTER_HELPER };

beforeEach(async () => {
  bin = await mkdtemp(join(tmpdir(), "luban-x11-"));
  log = join(bin, "calls.log");
  await writeFile(join(bin, "xdotool"), XDOTOOL, { mode: 0o755 });
  await writeFile(join(bin, "import"), IMPORT, { mode: 0o755 });
  env = { PATH: bin, DISPLAY: ":0", XDO_LOG: log };
});

afterEach(() => {
  for (const [key, value] of [["PATH", savedEnv.PATH], ["DISPLAY", savedEnv.DISPLAY], ["XDG_SESSION_TYPE", savedEnv.SESSION], ["WAYLAND_DISPLAY", savedEnv.WAYLAND], ["LUBAN_COMPUTER_HELPER", savedEnv.HELPER]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const calls = async (): Promise<unknown[][]> => {
  const text = await readFile(log, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map(line => JSON.parse(line) as unknown[]);
};

describe("linux X11 session", () => {
  it("names the missing pieces instead of claiming support", () => {
    expect(linuxSession({ PATH: bin, DISPLAY: ":0" })).toMatchObject({ supported: true, display: ":0", input: join(bin, "xdotool"), shot: join(bin, "import") });
    expect(linuxSession({ PATH: bin })).toMatchObject({ supported: false });
    expect(linuxSession({ PATH: bin, DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }).reason).toMatch(/Wayland/u);
    expect(linuxSession({ PATH: bin, DISPLAY: ":0", XDG_SESSION_TYPE: "wayland" }).supported).toBe(false);
    expect(linuxSession({ PATH: join(bin, "empty"), DISPLAY: ":0" }).reason).toMatch(/xdotool/u);
  });

  it("speaks xdotool's chord vocabulary", () => {
    expect(keyChord("return")).toBe("Return");
    expect(keyChord("t", ["cmd", "shift"])).toBe("super+shift+t");
    expect(keyChord("Tab", ["ctrl"])).toBe("ctrl+Tab");
    expect(keyChord("f5")).toBe("F5");
  });

  it("checks the backend without failing when a tool is missing", async () => {
    expect(await linuxRequest({ action: "check" }, { env })).toMatchObject({
      ok: true, accessibility: true, postEvent: true, screenRecording: true, displayScale: 1, backend: "x11",
    });
    const bare = await linuxRequest({ action: "check" }, { env: { PATH: join(bin, "empty"), DISPLAY: ":0" } });
    expect(bare).toMatchObject({ ok: true, accessibility: false, screenRecording: false });
    expect(String(bare.hint)).toMatch(/xdotool/u);
  });
});

describe("linux X11 actions", () => {
  it("moves, clicks, double clicks and right clicks", async () => {
    await linuxRequest({ action: "click", x: 10, y: 20 }, { env });
    await linuxRequest({ action: "doubleclick", x: 30, y: 40 }, { env });
    await linuxRequest({ action: "rightclick", x: 5, y: 6 }, { env });
    await linuxRequest({ action: "click", x: 1, y: 2, button: "middle" }, { env });
    expect(await calls()).toEqual([
      ["mousemove", "10", "20", "click", "--delay", "80", "--repeat", "1", "1"],
      ["mousemove", "30", "40", "click", "--delay", "80", "--repeat", "2", "1"],
      ["mousemove", "5", "6", "click", "--delay", "80", "--repeat", "1", "3"],
      ["mousemove", "1", "2", "click", "--delay", "80", "--repeat", "1", "2"],
    ]);
  });

  it("drags through intermediate points and scrolls in both directions", async () => {
    await linuxRequest({ action: "drag", from: { x: 0, y: 0 }, to: { x: 40, y: 80 } }, { env });
    await linuxRequest({ action: "scroll", dy: 200, dx: -150 }, { env });
    const [drag, scroll] = await calls();
    expect(drag?.slice(0, 6)).toEqual(["mousemove", "0", "0", "mousedown", "1", "mousemove"]);
    expect(drag?.slice(-4)).toEqual(["40", "80", "mouseup", "1"]);
    expect(scroll).toEqual(["click", "5", "click", "5", "click", "6", "click", "6"]);
  });

  it("types ASCII directly and pastes anything else", async () => {
    await linuxRequest({ action: "type", text: "hello world" }, { env });
    expect((await calls()).at(-1)).toEqual(["type", "--clearmodifiers", "--delay", "12", "hello world"]);
    await expect(linuxRequest({ action: "type", text: "你好" }, { env })).rejects.toThrow(/xclip|剪贴板|非 ASCII/u);
  });

  it("sends shortcuts and reads back the pointer", async () => {
    expect(await linuxRequest({ action: "key", key: "t", modifiers: ["ctrl"] }, { env })).toMatchObject({ ok: true, chord: "ctrl+t" });
    expect(await linuxRequest({ action: "cursor" }, { env })).toMatchObject({ ok: true, x: 120, y: 340 });
    expect((await calls())[0]).toEqual(["key", "--clearmodifiers", "ctrl+t"]);
  });

  it("lists windows and raises an app by name", async () => {
    const list = await linuxRequest({ action: "windows" }, { env });
    expect(list.front).toEqual({ name: "luban — 窗口 1" });
    expect(list.windows).toEqual([
      { app: "luban — 窗口 1", title: "luban — 窗口 1", x: 10, y: 20, width: 300, height: 200 },
      { app: "文件管理器", title: "文件管理器", x: 10, y: 20, width: 300, height: 200 },
    ]);
    expect(list.screen).toEqual({ width: 1920, height: 1080, scale: 1 });
    expect(await linuxRequest({ action: "app", name: "文件管理器" }, { env })).toMatchObject({ ok: true, raised: "文件管理器" });
    expect((await calls()).at(-1)).toEqual(["windowactivate", "43"]);
  });

  it("captures the whole screen and a region with ImageMagick", async () => {
    const full = join(bin, "full.png");
    const shot = await linuxRequest({ action: "screenshot", path: full }, { env });
    expect(shot).toMatchObject({ ok: true, pixels: { width: 1920, height: 1080 }, screen: { width: 1920, height: 1080, scale: 1 } });
    expect(Number(shot.bytes)).toBeGreaterThan(0);

    const crop = join(bin, "crop.png");
    const region = await linuxRequest({ action: "screenshot", path: crop, region: { x: 100, y: 50, width: 400, height: 300 } }, { env });
    expect(region).toMatchObject({ pixels: { width: 400, height: 300 } });
    expect(await calls()).toContainEqual(["import", "-silent", "-window", "root", "-crop", "400x300+100+50", "+repage", `png:${crop}`]);
  });

  it("refuses a Wayland session before spawning anything", async () => {
    await expect(linuxRequest({ action: "click", x: 1, y: 2 }, { env: { PATH: bin, DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" } })).rejects.toThrow(/Wayland/u);
    expect(await calls()).toEqual([]);
  });
});

describe("linux session through the public control path", () => {
  it("opens a session and drives xdotool", async () => {
    process.env.PATH = bin;
    process.env.DISPLAY = ":0";
    process.env.XDO_LOG = log;
    process.env.XDG_SESSION_TYPE = "x11";
    delete process.env.WAYLAND_DISPLAY;
    delete process.env.LUBAN_COMPUTER_HELPER;
    const home = await mkdtemp(join(tmpdir(), "luban-x11-home-"));
    resetComputerControlForTests();
    try {
      const control = new ComputerControl({ home, workspace: home });
      await expect(control.act("click", { x: 1, y: 2 })).rejects.toThrow("电脑操控未开启");
      await control.begin();
      await control.act("type", { text: "hi" });
      expect((await calls()).at(-1)).toEqual(["type", "--clearmodifiers", "--delay", "12", "hi"]);
      await control.end();
    } finally {
      resetComputerControlForTests();
    }
  });
});
