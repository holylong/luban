#!/usr/bin/env node
/**
 * Repro probe: does the desktop workbench go blank as soon as a job starts?
 *
 * Launches a real Electron window against a real backend and a mock model that
 * replays the tool sequence of a real run (`PROBE_PLAN`), then watches the
 * renderer: uncaught exceptions, console errors and whether `#root .desktop-app`
 * is still mounted. A React render/lifecycle error unmounts the whole tree, and
 * the window is left with nothing but the Electron menu.
 *
 * Usage:
 *   npm run build && node scripts/probe-desktop-blank.cjs
 *   PROBE_WORKSPACE=/path/to/workspace node scripts/probe-desktop-blank.cjs
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const electronPath = require("electron");

const repo = path.join(__dirname, "..");
const port = 9341;
const mockPort = 8907;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Tool calls the mock answers with before it writes the final answer, grouped
 * per round trip the way a real agent batches them. This is the shape of the
 * run that blanked the window: two calls, then read_file, then three bash
 * calls over a 46 GB tree, with reasoning streamed in front of each round.
 */
const DEFAULT_PLAN = [
  [{ name: "list_dir", args: { path: "." } },
   { name: "bash", args: { command: "ls -la; echo \"---GIT---\"; git log --oneline -5 2>/dev/null; echo \"---BRANCH---\"; git branch -a 2>/dev/null | head -20" } }],
  [{ name: "read_file", args: { path: "README.md" } }],
  [{ name: "bash", args: { command: "du -sh --exclude=.git . 2>/dev/null; echo \"---TOP DIRS SIZE---\"; du -sh */ 2>/dev/null | sort -hr | head -40" } },
   { name: "bash", args: { command: "find docs -maxdepth 2 -type d | head -40; echo; find docs -name \"*.md\" | head -60; echo; find docs -type f | wc -l" } },
   { name: "bash", args: { command: "for d in */; do d=${d%/}; [ -d \"$d\" ] || continue; echo \"$d\"; done | head -40" } }],
];
const REASONING = [
  "先看目录结构，才知道这个仓库由哪些子项目组成。",
  "再读顶层 README 和 git 信息，确认分支与最近提交。",
  "接下来统计每个目录的体积，判断哪几个是大头。",
];
const PLAN = process.env.PROBE_PLAN ? JSON.parse(process.env.PROBE_PLAN) : DEFAULT_PLAN;

const fragment = (delta, finish = null) => ({
  id: "chatcmpl-probe", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000),
  model: "mock-model", choices: [{ index: 0, delta, finish_reason: finish }],
});

function startMock() {
  let turn = 0;
  const server = http.createServer(async (req, res) => {
    if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const toolResults = (body.messages || []).filter(message => message.role === "tool").length;
    turn += 1;
    const step = PLAN[toolResults];
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    if (step) {
      const send = chunk => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      send(fragment({ role: "assistant", content: "" }));
      // A real provider streams its reasoning first, token by token.
      const reasoning = (REASONING[toolResults] ?? "").repeat(6);
      for (const piece of reasoning.match(/[\s\S]{1,10}/gu) ?? []) {
        send(fragment({ reasoning_content: piece }));
        await wait(8);
      }
      for (const [index, call] of step.entries()) {
        const callId = `call-${toolResults + 1}-${index}`;
        const args = JSON.stringify(call.args);
        send(fragment({ tool_calls: [{ index, id: callId, type: "function", function: { name: call.name, arguments: "" } }] }));
        // Stream the arguments the way a real provider does: the renderer sees
        // half a JSON document for a moment.
        for (let at = 0; at < args.length; at += 24) {
          send(fragment({ tool_calls: [{ index, function: { arguments: args.slice(at, at + 24) } }] }));
          await wait(20);
        }
      }
      send(fragment({}, "tool_calls"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    const answer = "## 结论\n\n已经看完这个目录：26 个子项目，46 GB，8329 个受 Git 跟踪的文件。\n\n```ts\nexport const answer = 43;\n```\n";
    const send = chunk => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    send(fragment({ role: "assistant", content: "" }));
    for (const piece of "到这里信息够了，可以写结论。".repeat(8).match(/[\s\S]{1,9}/gu) ?? []) {
      send(fragment({ reasoning_content: piece }));
      await wait(8);
    }
    for (const piece of answer.match(/[\s\S]{1,12}/gu) ?? []) {
      send(fragment({ content: piece }));
      await wait(15);
    }
    send(fragment({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });
  return new Promise(resolve => server.listen(mockPort, "127.0.0.1", () => resolve(server)));
}

(async () => {
  if (!fs.existsSync(path.join(repo, "dist/cli.js"))) throw new Error("run npm run build first");
  const mock = await startMock();
  const workspace = process.env.PROBE_WORKSPACE ? path.resolve(process.env.PROBE_WORKSPACE) : undefined;

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "luban-blank-home-"));
  // PROBE_COPY_HOME replays the operator's own home (sessions, projects, plugins,
  // prefs) so the probe sees the data their window actually renders.
  const copyFrom = process.env.PROBE_COPY_HOME;
  if (copyFrom && fs.existsSync(copyFrom)) {
    for (const entry of fs.readdirSync(copyFrom)) {
      if (["checkpoints-node", "workspaces", "daemon", "serve.log", "sessions"].includes(entry)) continue;
      fs.cpSync(path.join(copyFrom, entry), path.join(home, entry), { recursive: true, force: true });
    }
  }
  const base = fs.existsSync(path.join(home, "config.json")) ? JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")) : {};
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    ...base,
    model: { active: "mock/mock-model", max_tokens: 4096, temperature: 0, timeout: 60 },
    providers: {
      ...(base.providers ?? {}),
      mock: {
        base_url: `http://127.0.0.1:${mockPort}/v1`,
        api_key: "mock-key",
        models: { "mock-model": { name: "Mock" } },
      },
    },
  }, null, 2));
  const folder = workspace ?? fs.mkdtempSync(path.join(os.tmpdir(), "luban-blank-ws-"));
  if (!workspace) fs.writeFileSync(path.join(folder, "a.txt"), "hello\n");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "luban-blank-profile-"));

  const child = spawn(electronPath, ["apps/desktop", "--workbench", folder, `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`], {
    cwd: repo, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LUBAN_HOME: home, ELECTRON_ENABLE_LOGGING: "" },
  });
  let logs = "";
  child.stdout.on("data", chunk => { logs += chunk; });
  child.stderr.on("data", chunk => { logs += chunk; });

  let target;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await wait(500);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      target = list.find(item => item.type === "page" && item.url.includes("desktop=1"));
      if (target) break;
    } catch { /* still starting */ }
  }
  if (!target) throw new Error(`no devtools target. logs:\n${logs.slice(-3000)}`);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();
  const exceptions = [];
  const consoleLog = [];
  ws.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") {
      const details = message.params.exceptionDetails;
      exceptions.push(details.exception?.description ?? details.text);
      return;
    }
    if (message.method === "Runtime.consoleAPICalled") {
      consoleLog.push(`${message.params.type}: ${message.params.args.map(arg => arg.value ?? arg.description ?? arg.type).join(" ")}`.slice(0, 400));
      return;
    }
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
  await send("Runtime.enable");

  const state = () => evaluate(`JSON.stringify({
    app: !!document.querySelector('#root .desktop-app'),
    rootChildren: document.getElementById('root')?.children.length ?? -1,
    status: document.querySelector('.desktop-status')?.textContent ?? null,
    rows: document.querySelectorAll('.transcript .tool, .tool-row').length,
  })`);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await wait(500);
    if ((JSON.parse(await state()).status ?? "").includes("已连接")) break;
  }
  console.log("就绪:", await state());

  await evaluate(`(() => {
    const area = document.querySelector('.composer textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(area, '分析一下这个目录下的项目');
    area.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(300);
  await evaluate(`document.querySelector('.composer .send').click()`);

  for (let step = 0; step < 30; step += 1) {
    await wait(1000);
    const now = JSON.parse(await state());
    console.log(`t+${step + 1}s`, JSON.stringify(now));
    if (!now.app) { console.log(">>> 界面已空白"); break; }
  }
  console.log("最终:", await state());
  console.log("异常:", exceptions.length ? exceptions : "无");
  console.log("console:", consoleLog.slice(0, 15));
  console.log("主进程日志:", (logs.match(/.*(crash|gone|rebuild|unresponsive|Error).*/gu) ?? []).slice(0, 15));
  ws.close();
  child.kill("SIGKILL");
  mock.close();
  process.exitCode = exceptions.length ? 1 : 0;
})().catch(error => {
  console.error("PROBE FAIL:", error.message);
  process.exitCode = 1;
});
