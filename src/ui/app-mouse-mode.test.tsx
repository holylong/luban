import React from "react";
import { PassThrough } from "node:stream";
import { mkdtemp, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { expect, it } from "vitest";
import { loadConfig } from "../core/config.js";
import { App } from "./app.js";

// Mouse reporting is the whole difference between the two modes: `app` (the
// default) asks for it, so luban paints the selection in the palette's own
// high-contrast fill and copies on release; `native` never asks, so the terminal
// keeps drag-select, its own copy shortcut and the wheel's scrollback.
const ENABLE = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";
const DISABLE = "\x1b[?1000l\x1b[?1002l\x1b[?1006l";

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

it("takes the mouse by default and hands it back only with /mouse native", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-mouse-ui-"));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const saved = process.env.LUBAN_HOME;
  process.env.LUBAN_HOME = home;
  const config = loadConfig({ workspace });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 40, isTTY: true });
  let raw = "";
  let frame = "";
  stdout.on("data", (data) => { raw += String(data); frame = stripVTControlCharacters(String(data)); });
  const app = render(<App config={config} />, {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const type = async (text: string): Promise<void> => {
    stdin.write(text);
    await wait(80);
    stdin.write("\r");
  };
  try {
    // A fresh install is app mode, and the first frame already asks for reports.
    expect(config.mouse).toBe("app");
    await expect.poll(() => raw, { timeout: 5000 }).toContain(ENABLE);

    await type("/mouse native");
    await expect.poll(() => raw, { timeout: 5000 }).toContain(DISABLE);
    await expect.poll(() => frame, { timeout: 5000 }).toContain("鼠标交回终端");
    // Native owns the right button too. A stray terminal report must not
    // bring the in-app menu back or leak coordinates into the next command.
    stdin.write("\x1b[<2;12;8M\x1b[<2;12;8m");
    await wait(80);
    expect(frame).not.toMatch(/复制当前行|粘贴到输入框|\[<2;/u);
    // The choice is remembered for the next start.
    await expect.poll(async () => JSON.parse(await readFile(join(home, "config.json"), "utf8")).mouse, { timeout: 5000 }).toBe("native");

    await type("/mouse app");
    await expect.poll(() => raw.split(ENABLE).length - 1, { timeout: 5000 }).toBeGreaterThan(1);
    await expect.poll(() => frame, { timeout: 5000 }).toContain("鼠标归 luban（默认）");
    await expect.poll(async () => JSON.parse(await readFile(join(home, "config.json"), "utf8")).mouse, { timeout: 5000 }).toBe("app");

    // A bare /mouse toggles back to the terminal, and an unknown argument
    // teaches instead of guessing.
    await type("/mouse");
    await expect.poll(() => raw.split(DISABLE).length - 1, { timeout: 5000 }).toBeGreaterThan(0);
    await type("/mouse sideways");
    await expect.poll(() => frame, { timeout: 5000 }).toContain("用法：/mouse [native|app]");
  } finally {
    app.unmount(); app.cleanup();
    if (saved === undefined) delete process.env.LUBAN_HOME;
    else process.env.LUBAN_HOME = saved;
  }
}, 20000);
