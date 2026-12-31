/**
 * Linux, Node 22+ and util-linux `script` for a real interactive CLI:
 *   npm run build && xvfb-run -a node scripts/probe-desktop-session.cjs
 *
 * Hold the local mock reply until Electron renders the CLI question. Both
 * processes share only the throwaway workspace and home, not a job stream.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createServer } = require('node:http');
const { execFile, spawn } = require('node:child_process');
const { stripVTControlCharacters, promisify } = require('node:util');
const { setTimeout: wait } = require('node:timers/promises');
const assert = require('node:assert/strict');
const repo = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luban-session-bridge-'));
const folder = path.join(root, 'bridge');
const profile = path.join(root, 'profile');
const home = path.join(root, 'home');
const cli = path.join(repo, 'dist/cli.js');
const env = { HOME: root, USERPROFILE: root, PATH: process.env.PATH, LUBAN_HOME: home, LUBAN_CLI: cli,
  TERM: 'xterm-256color', LUBAN_ALLOW_TEMP_WORKSPACES: '1', LUBAN_NO_DAEMON: '1', LUBAN_UPDATES: 'off', LUBAN_USAGE_STATS: 'off' };
let child, socket, tui, evaluate, release;
const requests = [], errors = [];
const server = createServer(async (req, res) => {
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end();
  let raw = '';
  for await (const bytes of req.setEncoding('utf8')) raw += bytes;
  const { messages } = JSON.parse(raw);
  const rows = messages.filter(m => m.role !== 'system').map(m => m.content);
  const question = rows.at(-1);
  const regular = /^(DeskOne|TuiTwo|CliThree|DeskFour|CliOther|CliFive)$/.test(question);
  if (regular) requests.push(rows);
  const answer = regular ? `Reply${requests.length}` : 'Bridge conversation';
  if (question === 'TuiTwo') await new Promise(r => { release = r; });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
});
async function until(name, read, ms = 12000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (child && child.exitCode !== null) throw Error(`Electron exited ${child.exitCode}`);
    let value;
    try { value = await read(); } catch (err) { if (!/context|ENOENT|fetch failed/i.test(err.message)) throw err; }
    if (value) { console.log('ok', name, Date.now() - start, 'ms'); return value; }
    await wait(120);
  }
  throw Error(`Timed out: ${name}`);
}
async function run() {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  fs.mkdirSync(folder);
  fs.mkdirSync(path.join(home, 'bot/worker.lock'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bot/worker.lock/pid'), String(process.pid));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: { active: 'local/test' }, updates: { check: false },
    permission: { mode: 'edits', mode_reviewed: true }, providers: { local: { base_url: `http://127.0.0.1:${server.address().port}/v1`, models: ['test'] } } }));
  child = spawn(require('electron'), ['apps/desktop', '--workbench', folder, `--user-data-dir=${profile}`, '--remote-debugging-port=0'], {
    cwd: repo, env: { ...env, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY }, stdio: 'ignore' });
  const page = await until('Electron', async () => {
    const port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    return (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(p => p.type === 'page' && p.url.includes('desktop=1'));
  }, 30000);
  socket = new WebSocket(page.webSocketDebuggerUrl);
  const pending = new Map();
  let i = 0;
  socket.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text);
    pending.get(msg.id)?.(msg); pending.delete(msg.id);
  };
  await new Promise((yes, no) => { socket.onopen = yes; socket.onerror = no; });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++i;
    const timer = setTimeout(() => reject(Error('timeout ' + method)), 6000);
    pending.set(id, m => { clearTimeout(timer); if (m.error) reject(Error(m.error.message)); else resolve(m.result); });
    socket.send(JSON.stringify({ id, method, params }));
  });
  await send('Runtime.enable');
  evaluate = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const seen = (name, expression) => until(name, () => evaluate(expression));
  const mode = `document.querySelector('button[aria-label="权限模式"]')?.textContent`;
  const input = `document.querySelector('textarea[aria-label="消息"]')`;
  const type = text => evaluate(`(() => { const t = ${input}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,${JSON.stringify(text)}); t.dispatchEvent(new Event('input', {bubbles:true})); })()`);
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const trace = `document.querySelector('.thread,.ch-messages')?.innerText ?? ''`;
  const transcript = async (name, rows) => {
    const pattern = /DeskOne|TuiTwo|CliThree|DeskFour|CliOther|CliFive|Reply\d+/g;
    await until(name, async () => JSON.stringify((await evaluate(trace)).match(pattern)) === JSON.stringify(rows));
  };
  const headless = async args => (await promisify(execFile)(process.execPath, [cli, folder, '--no-mesh', ...args], { env, timeout: 20000 })).stdout.trim();
  await seen('default policy', `(${mode})?.includes('默认设置 · 自动编辑')`);
  await type('DeskOne');
  await seen('ready to send', `document.querySelector('.composer .send:enabled')` + ' != null');
  await click('.composer .send');
  await seen('Desktop answered', `(${trace}).includes('Reply1') && !document.querySelector('.runbar')`);
  const session = await seen('one saved job session', `fetch('/api/sessions').then(r=>r.json()).then(rows=>rows.length===1 && rows[0].messages===2 && !rows[0].running && rows[0].id)`);
  assert.match(session, /^[a-z0-9-]+$/i);
  await click('button[aria-label="权限模式"]');
  await evaluate(`[...document.querySelectorAll('[role=option]')].find(n=>n.textContent.includes('只读')).click()`);
  await type('keepDraftWB');
  let out = '';
  const quote = v => `'${v.replaceAll("'", "'\\''")}'`;
  tui = spawn('script', ['-qefc', `stty cols 137 rows 44; exec ${[process.execPath,cli,folder,'--no-mesh','--resume',session].map(quote).join(' ')}`, '/dev/null'], { env, stdio: 'pipe' });
  tui.stdout.setEncoding('utf8').on('data', chunk => { out = (out + chunk).slice(-200000); });
  tui.stderr.on('data', () => {});
  await until('interactive CLI resumed', () => stripVTControlCharacters(out).includes('Reply1'));
  tui.stdin.write('TuiTwo'); await wait(350); tui.stdin.write('\r');
  const rows = ['DeskOne', 'Reply1', 'TuiTwo'];
  await until('model waiting for TUI', () => release);
  assert.deepEqual(requests.at(-1), rows);
  await transcript('Workbench refreshed before model response with files open', rows);
  release(); rows.push('Reply2');
  await transcript('Workbench refreshed answer', rows);
  assert.equal(await evaluate(`${input}.value`), 'keepDraftWB');
  assert.match(await evaluate(mode), /只读/);
  assert.match(await evaluate(`document.querySelector('.desktop-turn-count').textContent`), /2 \/ 2/);
  tui.stdin.write('/exit'); await wait(350); tui.stdin.write('\r');
  await until('TUI exit', () => tui.exitCode === 0);
  await click('button[title="返回对话页"]');
  await seen('chat', `Boolean(document.querySelector('.ch-messages'))`);
  await transcript('chat reopens full session', rows);
  await type('keepDraftChat');
  assert.equal(await headless(['--resume', session, '-p', 'CliThree']), 'Reply3');
  rows.push('CliThree', 'Reply3');
  await transcript('chat follows CLI -p', rows);
  assert.equal(await evaluate(`${input}.value`), 'keepDraftChat');
  await send('Page.reload'); await wait(450);
  await transcript('reload without stale replay', rows);
  assert.equal(await evaluate(`${input}.value`), 'keepDraftChat');
  await type('DeskFour'); await wait(180); await click('.ch-send');
  rows.push('DeskFour', 'Reply4');
  await transcript('Desktop continues with CLI context', rows);
  assert.deepEqual(requests.at(-1), rows.slice(0, -1));
  assert.equal(await headless(['-p', 'CliOther']), 'Reply5');
  await seen('new thread in picker', `document.querySelectorAll('.ch-history button').length===2`);
  await transcript('no unexpected navigation', rows);
  await evaluate(`[...document.querySelectorAll('.ch-history button')].find(b=>b.textContent.includes('CliOther')).click()`);
  await transcript('saved-only CLI conversation', ['CliOther', 'Reply5']);
  // This session has never had a Desktop job. Repeating the same text is
  // still a new user turn, not a duplicate to merge into the previous one.
  assert.equal(await headless(['--resume', '-p', 'CliOther']), 'Reply6');
  const other = ['CliOther', 'Reply5', 'CliOther', 'Reply6'];
  await transcript('saved-only CLI updates in place', other);
  assert.equal(await headless(['--resume', session, '-p', 'CliFive']), 'Reply7');
  await seen('background change sorted', `document.querySelector('.ch-history button')?.getAttribute('aria-current')==='false'`);
  await transcript('other session unchanged', other);
  await click('.ch-history button'); rows.push('CliFive', 'Reply7');
  await transcript('switch back without duplicates', rows);
  assert.deepEqual(errors, []);
  console.log('PASS', rows.length / 2, 'rounds; separate idle session; no renderer exceptions');
}
run().catch(async error => {
  console.error(error.message);
  if (evaluate) console.error(await evaluate(`document.body.innerText.slice(-900)`).catch(() => 'no renderer'));
  console.error('mock model requests', requests.map(r => r.at(-1)), errors);
  process.exitCode = 1;
}).finally(async () => {
  release?.(); socket?.close();
  if (tui?.exitCode === null) tui.kill('SIGTERM');
  if (child?.exitCode === null) { child.kill('SIGTERM'); await Promise.race([new Promise(r => child.once('exit', r)), wait(2500)]); }
  server.close(); server.closeAllConnections();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});
