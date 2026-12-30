#!/usr/bin/env node
/**
 * Terminal pane probe: grid fitting, live theme, zoom and composer references.
 *
 * A real Electron window against a real backend, because the failure mode is
 * layout: xterm paints an exact cols×rows grid, and a grid measured before the
 * panel was visible is wider than the column and bleeds over the agent panel.
 *
 * Usage: npm run build && node scripts/desktop-terminal-probe.cjs
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const electronPath = require("electron");

const repo = path.join(__dirname, "..");
// This probe deliberately opens a throwaway workspace: allow the one temp
// registration it needs instead of leaving a `luban-term-*` entry behind.
process.env.LUBAN_ALLOW_TEMP_WORKSPACES = "1";
const fail = message => { console.error("PROBE FAIL:", message); process.exitCode = 1; throw new Error(message); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  if (!fs.existsSync(path.join(repo, "dist/cli.js"))) fail("run npm run build first");
  // Changing themes writes preferences. Neither those nor the shell history
  // and workspace registration should ever touch the developer's profile.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "luban-term-"));
  const folder = path.join(root, "desktop-workbench");
  const profile = path.join(root, "profile");
  const home = path.join(root, "home");
  fs.mkdirSync(folder);
  fs.mkdirSync(path.join(home, "bot", "worker.lock"), { recursive: true });
  fs.writeFileSync(path.join(home, "bot", "worker.lock", "pid"), String(process.pid));
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ updates: { check: false } }));
  fs.writeFileSync(path.join(folder, "welcome.ts"), 'export function welcome(name: string) {\n  return `你好，${name}！`;\n}\n');
  fs.writeFileSync(path.join(folder, "README.md"), "# Desktop\n");
  const child = spawn(electronPath, ["apps/desktop", "--workbench", folder, `--user-data-dir=${profile}`, "--remote-debugging-port=0"], {
    cwd: repo, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: root, LUBAN_HOME: home, LUBAN_NO_DAEMON: "1",
      LUBAN_CLI: path.join(repo, "dist/cli.js"), ELECTRON_ENABLE_LOGGING: "" },
  });
  process.once("exit", () => { if (child.exitCode === null) child.kill("SIGTERM"); });
  let logs = "";
  child.stdout.on("data", chunk => { logs += chunk; });
  child.stderr.on("data", chunk => { logs += chunk; });

  const target = await (async () => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await wait(500);
      if (child.exitCode !== null) break;
      try {
        const port = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        const page = list.find(item => item.type === "page" && item.url.includes("desktop=1"));
        if (page) return page;
      } catch { /* Electron is still starting. */ }
    }
    return fail(`no devtools target. logs:\n${logs.slice(-2000)}`);
  })();

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.text + " " + JSON.stringify(exceptionDetails.exception?.description ?? ""));
    return result.value;
  };

  const geometry = `(() => {
    const box = selector => {
      const node = document.querySelector(selector);
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return { left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width), height: Math.round(rect.height) };
    };
    return {
      window: { w: window.innerWidth, h: window.innerHeight },
      page: { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth },
      editor: box(".desktop-editor"), console: box(".desktop-console"),
      panel: box(".desktop-terminal-panel"), terminal: box(".desktop-terminal"),
      xterm: box(".xterm"), screen: box(".xterm-screen"), agent: box(".desktop-agent"),
      size: document.querySelector(".desktop-terminal-size")?.textContent ?? null,
      theme: document.documentElement.dataset.theme,
    };
  })()`;

  try {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await wait(500);
      if (await evaluate(`document.querySelectorAll(".desktop-file").length`)) break;
    }
    const before = await evaluate(geometry);
    console.log("before 终端:", JSON.stringify(before));

    await evaluate(`[...document.querySelectorAll(".desktop-console-tabs button")].find(button => button.textContent.trim() === "终端").click()`);
    // xterm loads lazily and the pty has to answer before the grid settles.
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await wait(500);
      if (await evaluate(`Boolean(document.querySelector(".xterm-screen"))`)) break;
    }
    await wait(1500);
    const after = await evaluate(geometry);
    console.log("after  终端:", JSON.stringify(after));

    if (after.page.scrollWidth > after.page.clientWidth) fail(`页面横向溢出：${after.page.scrollWidth} > ${after.page.clientWidth}`);
    if (after.console && after.editor && after.console.right > after.editor.right + 1) {
      fail(`控制台右边缘 ${after.console.right} 超出代码列 ${after.editor.right}`);
    }
    if (after.console && after.agent && after.console.right > after.agent.left + 1) {
      fail(`终端覆盖了右侧 Agent 栏：console.right=${after.console.right} agent.left=${after.agent.left}`);
    }
    if (after.terminal && after.console && after.terminal.right > after.console.right + 1) {
      fail(`终端 ${after.terminal.right} 超出控制台 ${after.console.right}`);
    }
    if (after.xterm && after.terminal && after.xterm.right > after.terminal.right + 1) {
      fail(`xterm ${after.xterm.right} 超出面板 ${after.terminal.right}`);
    }
    // Narrow windows are where a fixed grid hurts: the same xterm must shrink,
    // not sit at its birth size and paint over the conversation panel.
    let narrow;
    for (const width of [900, 1180]) {
      await send("Emulation.setDeviceMetricsOverride", { width, height: 700, deviceScaleFactor: 1, mobile: false });
      await wait(900);
      const small = await evaluate(geometry);
      narrow = small;
      console.log(`after  终端 @${width}:`, JSON.stringify(small));
      if (small.page.scrollWidth > small.page.clientWidth) fail(`@${width} 页面横向溢出：${small.page.scrollWidth} > ${small.page.clientWidth}`);
      if (small.terminal && small.terminal.right > small.console.right + 1) fail(`@${width} 终端 ${small.terminal.right} 超出控制台 ${small.console.right}`);
      if (small.xterm && small.terminal && small.xterm.right > small.terminal.right + 1) fail(`@${width} xterm ${small.xterm.right} 超出面板 ${small.terminal.right}`);
      if (small.console.right > small.agent.left + 1) fail(`@${width} 控制台覆盖 Agent 栏：${small.console.right} > ${small.agent.left}`);
      if (!small.size) fail(`@${width} 终端没有报出列×行`);
    }
    // Growing back must re-fit too: a terminal that only ever shrank would
    // leave the pty at 40 columns inside a 96-column panel.
    await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(1200);
    const grown = await evaluate(geometry);
    console.log("after  终端 @1500:", JSON.stringify(grown));
    if (grown.xterm && grown.terminal && grown.xterm.right > grown.terminal.right + 1) fail(`放回大窗口后 xterm ${grown.xterm.right} 超出面板 ${grown.terminal.right}`);
    const cols = entry => Number(String(entry?.size ?? "").split("×")[0]);
    if (!(cols(grown) > cols(narrow)) ) fail(`放回大窗口后列数没有长回来：${narrow.size} → ${grown.size}`);
    // A short folder name must still leave a generous, stable click target.
    // Click the right edge of an inactive tab, where × used to close the shell.
    await send("Emulation.setDeviceMetricsOverride", { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
    const tabs = await evaluate(`(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const add = document.querySelector('.desktop-terminal-tabs [aria-label="新建终端"]');
      add.click();
      await frame();
      const [first, second] = document.querySelectorAll('.desktop-terminal-tab');
      const label = second.querySelector('.desktop-terminal-label');
      const close = second.querySelector('.desktop-terminal-close');
      const bounds = first.getBoundingClientRect();
      const list = first.parentElement.getBoundingClientRect();
      const active = second.getBoundingClientRect();
      const name = label.querySelector('span');
      // Measure the name and optional session number together against the whole tab.
      const titleOffsets = () => {
        const tab = second.getBoundingClientRect();
        const offset = () => (name.getBoundingClientRect().left + label.lastElementChild.getBoundingClientRect().right - tab.left - tab.right) / 2;
        const original = name.textContent;
        const long = offset();
        name.textContent = 'src';
        const short = offset();
        name.textContent = original;
        return [long, short];
      };
      const result = {
        name: name.textContent,
        title: label.title,
        distinct: first.textContent !== label.textContent,
        tabWidth: active.width,
        labelWidth: label.getBoundingClientRect().width,
        offsets: titleOffsets(),
        truncated: name.scrollWidth > name.clientWidth && getComputedStyle(name).textOverflow === 'ellipsis',
        gap: close.getBoundingClientRect().left - label.getBoundingClientRect().right,
        visible: active.left >= list.left - 1 && active.right <= list.right + 1
          && add.getBoundingClientRect().right <= document.querySelector('.desktop-console').getBoundingClientRect().right,
      };
      document.elementFromPoint(bounds.right - 12, bounds.top + bounds.height / 2).click();
      await frame();
      result.offsets.push(...titleOffsets());
      result.switched = first.classList.contains('active') && !second.querySelector('.desktop-terminal-close')
        && document.querySelectorAll('.desktop-terminal-tab').length === 2;
      first.querySelector('.desktop-terminal-close')?.click();
      await frame();
      result.offsets.push(...titleOffsets());
      result.closed = document.querySelectorAll('.desktop-terminal-tab').length === 1 && second.classList.contains('active');
      return result;
    })()`);
    console.log("terminal tabs:", JSON.stringify(tabs));
    if (tabs.name !== path.basename(folder) || !tabs.title.endsWith(tabs.name) || !tabs.distinct) fail("终端标签未显示目录或同名会话无法区分");
    if (tabs.tabWidth !== 156 || !tabs.visible) fail("窄窗口下终端标签宽度或可见范围异常");
    if (!tabs.truncated || tabs.offsets.some(offset => Math.abs(offset) > 0.5)) fail("终端标签标题未居中或长标题未截断");
    if (tabs.labelWidth < 110 || tabs.gap < 4 || !tabs.switched || !tabs.closed) fail("终端切换和关闭区域未正确分隔");
    await send("Emulation.clearDeviceMetricsOverride");
    console.log("PROBE OK");
  } finally {
    ws.close();
    child.kill("SIGTERM");
    await Promise.race([new Promise(resolve => child.once("exit", resolve)), wait(3000)]);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  process.exit(process.exitCode ?? 0);
})().catch(error => {
  console.error(error.message);
  process.exit(1);
});
