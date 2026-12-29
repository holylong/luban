#!/usr/bin/env node
/**
 * Ctrl+F probe: does the find box start from the operator's selection?
 *
 * The editor's Ctrl+F handler sits behind `event.target === textarea` plus a
 * React state update, so the static-markup tests cannot see whether the
 * selection actually reaches the query. This drives a real Electron window:
 * select a word, press Ctrl+F, read the box back.
 *
 * Usage: node --version must be >= 20 (the backend CLI needs it), then
 *   npm run build && node scripts/probe-desktop-find.cjs
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const electronPath = require("electron");

const repo = path.join(__dirname, "..");
process.env.LUBAN_ALLOW_TEMP_WORKSPACES = "1";
// A fixed port meant a leftover window from an earlier run could keep answering
// /json, so the probe drove a stale page and measured the wrong bundle.
const port = 9300 + Math.floor(Math.random() * 600);
// Node 21+ has a global WebSocket; older releases need the dev tree's copy.
const WebSocketClient = globalThis.WebSocket ?? (() => { try { return require("ws"); } catch { return undefined; } })();
const fail = message => { console.error("PROBE FAIL:", message); process.exitCode = 1; throw new Error(message); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  if (!fs.existsSync(path.join(repo, "dist/cli.js"))) fail("run npm run build first");
  if (Number(process.versions.node.split(".")[0]) < 20) fail(`桌面后端需要 node >= 20，当前是 ${process.version}；用较新的 node 运行这个探针`);
  if (!WebSocketClient) fail(`当前 node（${process.version}）没有 WebSocket，也没有可用的 ws 依赖；用 node >= 21 运行这个探针`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "luban-find-home-"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "luban-find-ws-"));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "luban-find-profile-"));
  fs.writeFileSync(path.join(folder, "alpha.txt"), "alpha beta alpha\nsecond alpha line\n");
  // Automatic update checks would add a panel to the window; the bot worker
  // would spin on an empty temp home. Turn off the first, claim the lock of the
  // second.
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ updates: { check: false } }, null, 2));
  fs.mkdirSync(path.join(home, "bot", "worker.lock"), { recursive: true });
  fs.writeFileSync(path.join(home, "bot", "worker.lock", "pid"), String(process.pid));

  // A shell started from the installed desktop app exports LUBAN_CLI /
  // LUBAN_NODE_BIN, and the window would then talk to /opt/luban-desktop's
  // bundle instead of this checkout — the probe would be measuring the installed
  // release. Point both at this checkout.
  // The phone daemon is unref'd and deliberately outlives the window; a probe
  // must not leave `luban daemon` behind on a temp home.
  const childEnv = { ...process.env, LUBAN_HOME: home, LUBAN_NO_DAEMON: "1", ELECTRON_ENABLE_LOGGING: "", LUBAN_NODE_BIN: process.execPath };
  delete childEnv.LUBAN_CLI;
  const child = spawn(electronPath, ["apps/desktop", "--workbench", folder, `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv,
    // Its own process group: Electron's gpu/utility/backend children outlive a
    // plain kill of the main process and keep the temp workspace busy.
    detached: process.platform !== "win32",
  });
  let logs = "";
  child.stdout.on("data", chunk => { logs += chunk; });
  child.stderr.on("data", chunk => { logs += chunk; });

  const target = await (async () => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await wait(500);
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        const page = list.find(item => item.type === "page" && item.url.includes("desktop=1"));
        if (page) return page;
      } catch { /* Electron is still starting. */ }
    }
    return fail(`no devtools target. logs:\n${logs.slice(-2000)}`);
  })();

  const ws = new WebSocketClient(target.webSocketDebuggerUrl);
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
  const until = async (expression, what) => {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await evaluate(expression)) return;
      await wait(250);
    }
    const text = await evaluate(`document.body?.innerText?.slice(0, 400) ?? ""`);
    return fail(`${what} — page reads: ${JSON.stringify(text)}`);
  };
  const clickFile = name => evaluate(`(() => {
    const label = [...document.querySelectorAll(".desktop-file-name")].find(node => node.textContent.trim() === ${JSON.stringify(name)});
    if (!label) return false;
    label.closest("button").click();
    return true;
  })()`);
  /** Select [start, end) in the code textarea and press Ctrl+F on it. */
  const selectAndFind = (start, end) => evaluate(`(() => {
    const area = document.querySelector(".desktop-code-editor textarea");
    if (!area) return "no textarea";
    area.focus();
    area.setSelectionRange(${start}, ${end});
    const area_ = area;
    const event = new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true });
    const dispatched = area_.dispatchEvent(event);
    // A handler that ran called preventDefault, which makes dispatchEvent false.
    return { handled: dispatched === false, value: area_.value.slice(0, 12) };
  })()`);
  const box = () => evaluate(`(() => {
    const input = document.querySelector('input[aria-label="查找文字"]');
    return input ? {
      value: input.value,
      focused: document.activeElement === input,
      selected: [input.selectionStart, input.selectionEnd],
      count: input.closest(".desktop-find-bar").querySelector('[role="status"]')?.textContent ?? "",
    } : null;
  })()`);

  try {
    await until(`document.querySelectorAll(".desktop-file").length >= 1`, "文件树没有列出 alpha.txt");
    if (!(await clickFile("alpha.txt"))) fail("点不到 alpha.txt");
    await until(`Boolean(document.querySelector(".desktop-code-editor textarea"))`, "打开 alpha.txt 后没有编辑器");

    // 1. Select a word and press Ctrl+F: the word lands in the box, focused and
    //    selected so typing replaces it, and every hit in the buffer is counted.
    const first = await selectAndFind(0, 5);
    if (!first.handled) fail("Ctrl+F 没有被编辑器接住");
    await until(`Boolean(document.querySelector('input[aria-label="查找文字"]'))`, "Ctrl+F 没有打开查找框");
    await until(`document.querySelector('input[aria-label="查找文字"]').value === "alpha"`, "查找框没有带入选中词");
    let state = await box();
    console.log("seed   :", JSON.stringify(state));
    if (!state.focused) fail("查找框没有拿到焦点");
    if (state.selected[0] !== 0 || state.selected[1] !== 5) fail(`查找框里的词没有被选中：${JSON.stringify(state.selected)}`);
    if (state.count !== "0 / 3 处") fail(`匹配计数不对：${JSON.stringify(state.count)}`);

    // 2. Enter walks to the first hit, which is the very selection that seeded it.
    await evaluate(`document.querySelector('input[aria-label="查找文字"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`);
    await until(`document.querySelector(".desktop-code-editor textarea").selectionStart === 0 && document.querySelector(".desktop-code-editor textarea").selectionEnd === 5`, "回车没有跳到第一处匹配");
    console.log("next   :", await evaluate(`document.querySelector(".desktop-code-editor textarea").value.slice(0, 5)`));

    // 3. A second Ctrl+F over a different word replaces the query even though the
    //    box is already open (autoFocus alone would leave the caret behind).
    const second = await selectAndFind(5, 11);
    if (!second.handled) fail("第二次 Ctrl+F 没有被编辑器接住");
    await until(`document.querySelector('input[aria-label="查找文字"]').value === "beta"`, "已在打开的查找框没有被新选中词替换");
    state = await box();
    console.log("replace:", JSON.stringify(state));
    if (!state.focused) fail("第二次 Ctrl+F 后焦点没有回到查找框");
    if (state.count !== "0 / 1 处") fail(`替换后的计数不对：${JSON.stringify(state.count)}`);

    // 4. Ctrl+F with no selection keeps the query instead of clearing it.
    const empty = await selectAndFind(3, 3);
    if (!empty.handled) fail("空选区下 Ctrl+F 没有被编辑器接住");
    await wait(300);
    state = await box();
    console.log("keep   :", JSON.stringify(state));
    if (state.value !== "beta") fail(`空选区清掉了查找词：${JSON.stringify(state.value)}`);
    console.log("PROBE OK");
  } finally {
    ws.close();
    // SIGKILL, never SIGTERM: Electron can take its time on SIGTERM and a window
    // still holding its devtools port poisons the next run.
    try {
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else process.kill(-child.pid, "SIGKILL");
    } catch { child.kill("SIGKILL"); }
  }
  process.exit(process.exitCode ?? 0);
})().catch(error => {
  console.error(error.message);
  process.exit(1);
});
